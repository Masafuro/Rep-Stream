import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_RELAYS, type RelayRegion } from './config/relays';
import {
  DEFAULT_MATH_PARAMS,
  type FrontSummary,
  type RegionFilter,
  type StoredProfile,
  type TimeWindow,
} from './core/types';
import { FrontBoard } from './components/FrontBoard';
import { SearchHome } from './components/SearchHome';
import { SerpHeader } from './components/SerpHeader';
import { SettingsView } from './components/SettingsView';
import { ThreadReader } from './components/ThreadReader';
import { NostrIngestor, type IngestorState } from './nostr/ingestor';
import { clearAllData, db } from './storage/db';
import { downloadSnapshotFile, importSnapshotJson } from './storage/snapshot';
import { MathWorkerClient } from './worker/mathClient';

type Screen = 'home' | 'results' | 'thread' | 'settings';

export const App: React.FC = () => {
  const [screen, setScreen] = useState<Screen>('home');
  const [returnScreen, setReturnScreen] = useState<Screen>('home');
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    const saved = localStorage.getItem('repstream_theme');
    return saved === 'dark' ? 'dark' : 'light';
  });

  const [query, setQuery] = useState('');
  const [windowFilter, setWindowFilter] = useState<TimeWindow>('24h');
  const [regionFilter, setRegionFilter] = useState<RegionFilter>('all');

  const [fronts, setFronts] = useState<FrontSummary[]>([]);
  const [profiles, setProfiles] = useState<Map<string, StoredProfile>>(new Map());
  const [selectedFront, setSelectedFront] = useState<FrontSummary | null>(null);
  const [nip50Searching, setNip50Searching] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const [stats, setStats] = useState({
    totalEvents: 0,
    totalEdges: 0,
    totalAuthors: 0,
    earliestTs: null as number | null,
    latestTs: null as number | null,
    computeMs: 0,
  });

  const [ingestorState, setIngestorState] = useState<IngestorState>({
    running: false,
    backfilling: false,
    statusMessage: '',
    relays: DEFAULT_RELAYS.map((r) => ({
      ...r,
      state: 'idle',
      receivedCount: 0,
      lastError: null,
      lastMessageAt: null,
    })),
  });

  const ingestorRef = useRef<NostrIngestor | null>(null);
  const workerRef = useRef<MathWorkerClient | null>(null);
  const recomputeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestReqIdRef = useRef(0);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('repstream_theme', theme);
  }, [theme]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast((cur) => (cur === msg ? null : cur));
    }, 3200);
  }, []);

  const refreshProfilesFromDb = useCallback(async () => {
    const all = await db.profiles.toArray();
    const map = new Map<string, StoredProfile>();
    for (const p of all) map.set(p.pubkey, p);
    setProfiles(map);
  }, []);

  // Internal silent Model E scoring (auto-adjust sub_threshold for JP prose density)
  const effectiveParams = useMemo(
    () => ({
      ...DEFAULT_MATH_PARAMS,
      sub_threshold: regionFilter === 'jp' ? 18 : DEFAULT_MATH_PARAMS.sub_threshold,
    }),
    [regionFilter],
  );

  const runCompute = useCallback(
    async (reloadFromDb: boolean) => {
      const worker = workerRef.current;
      if (!worker) return;
      const myToken = ++latestReqIdRef.current;

      const res = await worker.compute({
        reloadFromDb,
        query,
        window: windowFilter,
        region: regionFilter,
        model: 'E',
        params: effectiveParams,
        limit: 50,
      });

      if (myToken !== latestReqIdRef.current) return;

      setFronts(res.fronts);
      // Only update selectedFront when new eventIds actually arrive (avoids needless re-renders)
      setSelectedFront((prev) => {
        if (!prev) return null;
        const prevSet = new Set(prev.eventIds);
        const updated = res.fronts.find(
          (f) => f.id === prev.id || f.eventIds.some((id) => prevSet.has(id)),
        );
        if (!updated) return prev;
        const hasNewEvent = updated.eventIds.some((id) => !prevSet.has(id));
        if (!hasNewEvent) return prev;
        const mergedIds = Array.from(new Set([...prev.eventIds, ...updated.eventIds]));
        const mergedAuthors = Array.from(
          new Set([...updated.authorPubkeys, ...prev.authorPubkeys]),
        );
        return {
          ...updated,
          eventIds: mergedIds,
          authorPubkeys: mergedAuthors,
        };
      });
      setStats({
        totalEvents: res.stats.totalEvents,
        totalEdges: res.stats.totalEdges,
        totalAuthors: res.stats.totalAuthors,
        earliestTs: res.stats.earliestTs,
        latestTs: res.stats.latestTs,
        computeMs: res.stats.computeMs,
      });

      const ingestor = ingestorRef.current;
      if (ingestor && res.fronts.length > 0) {
        const pubkeys = new Set<string>();
        for (const f of res.fronts.slice(0, 20)) {
          for (const pk of f.authorPubkeys.slice(0, 4)) pubkeys.add(pk);
        }
        void ingestor.backfillProfiles(Array.from(pubkeys)).then((count) => {
          if (count > 0) void refreshProfilesFromDb();
        });
      }
    },
    [query, windowFilter, regionFilter, effectiveParams, refreshProfilesFromDb],
  );

  const runComputeRef = useRef(runCompute);
  runComputeRef.current = runCompute;
  const screenRef = useRef(screen);
  screenRef.current = screen;

  useEffect(() => {
    const worker = new MathWorkerClient();
    workerRef.current = worker;

    const scheduleDbRecompute = () => {
      // Pause periodic full recompute while user is reading a thread
      if (screenRef.current === 'thread') return;
      if (recomputeTimerRef.current !== null) return;
      recomputeTimerRef.current = setTimeout(() => {
        recomputeTimerRef.current = null;
        if (screenRef.current !== 'thread') {
          void runComputeRef.current(true);
        }
      }, 2000);
    };

    const ingestor = new NostrIngestor(DEFAULT_RELAYS, {
      onStateChange: (st) => setIngestorState(st),
      onDataUpdated: () => scheduleDbRecompute(),
    });
    ingestorRef.current = ingestor;

    void refreshProfilesFromDb();
    void runComputeRef.current(true);
    void ingestor.start().then(() => {
      void runComputeRef.current(true);
    });

    return () => {
      if (recomputeTimerRef.current !== null) clearTimeout(recomputeTimerRef.current);
      ingestor.stop();
      worker.dispose();
    };
  }, [refreshProfilesFromDb]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void runCompute(false);
    }, 40);
    return () => clearTimeout(timer);
  }, [runCompute]);

  const handleSearch = (nextQuery: string) => {
    setQuery(nextQuery);
    setScreen('results');
  };

  const openSettings = () => {
    setReturnScreen(screen === 'settings' ? 'home' : screen);
    setScreen('settings');
  };

  const handleDig = async (region: 'all' | RelayRegion) => {
    const ing = ingestorRef.current;
    if (!ing) return;
    const count = await ing.digOlder(region);
    await runCompute(true);
    showToast(`${count.toLocaleString()} 件の過去ログを追加しました`);
  };

  const handleNip50Search = async () => {
    const ing = ingestorRef.current;
    if (!ing || !query.trim() || nip50Searching) return;
    setNip50Searching(true);
    try {
      const res = await ing.searchRelays(query);
      if (res.matched > 0 && windowFilter !== 'all') {
        setWindowFilter('all');
      }
      await runCompute(true);
      showToast(
        res.matched > 0
          ? `${res.matched} 件＋周辺 ${res.context} 件を追加取得しました`
          : '追加の一致イベントは見つかりませんでした',
      );
    } finally {
      setNip50Searching(false);
    }
  };

  const handleLoadThread = useCallback(
    async (eventIds: string[], reloadFromDb = false) => {
      const worker = workerRef.current;
      if (!worker) return { events: [], edges: [] };
      const res = await worker.getThread(eventIds, reloadFromDb);
      return { events: res.events, edges: res.edges };
    },
    [],
  );

  const handleBackfillFront = async (eventIds: string[], pubkeys: string[]) => {
    const ing = ingestorRef.current;
    if (!ing) return 0;
    const [foundEvents, foundProfiles] = await Promise.all([
      ing.backfillEvents(eventIds, true),
      ing.backfillProfiles(pubkeys),
    ]);
    if (foundProfiles > 0) await refreshProfilesFromDb();
    if (foundEvents > 0) await runCompute(true);
    return foundEvents;
  };

  const handleExportSnapshot = async () => {
    const count = await downloadSnapshotFile();
    showToast(`JSON を保存しました (${count.toLocaleString()} 件)`);
  };

  const handleImportSnapshot = async (file: File) => {
    try {
      const text = await file.text();
      const imported = await importSnapshotJson(text, false);
      await refreshProfilesFromDb();
      await runCompute(true);
      showToast(`${imported.events.toLocaleString()} 件を読み込みました`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '読み込みに失敗しました');
    }
  };

  const handleClearDb = async () => {
    await clearAllData();
    setProfiles(new Map());
    setSelectedFront(null);
    await runCompute(true);
    showToast('ローカル DB を初期化しました');
  };

  return (
    <div className="app-root">
      {screen === 'home' ? (
        <SearchHome
          initialQuery={query}
          totalEvents={stats.totalEvents}
          backfilling={ingestorState.backfilling}
          onSearch={handleSearch}
          onOpenSettings={openSettings}
        />
      ) : (
        <>
          <SerpHeader
            query={query}
            region={regionFilter}
            window={windowFilter}
            resultCount={fronts.length}
            computeMs={stats.computeMs}
            showFilterBar={screen === 'results'}
            onGoHome={() => setScreen('home')}
            onSubmitQuery={handleSearch}
            onRegionChange={setRegionFilter}
            onWindowChange={setWindowFilter}
          />

          <main className="page-body">
            {screen === 'results' && (
              <FrontBoard
                query={query}
                fronts={fronts}
                profiles={profiles}
                backfilling={ingestorState.backfilling}
                nip50Searching={nip50Searching}
                onSelectFront={(front) => {
                  setSelectedFront(front);
                  setScreen('thread');
                  if (front.breakdown.missing_parent_ids.length > 0) {
                    void handleBackfillFront(
                      front.breakdown.missing_parent_ids,
                      front.authorPubkeys,
                    );
                  }
                }}
                onNip50Search={() => void handleNip50Search()}
                onDigJp={() => void handleDig('jp')}
                onDigAll={() => void handleDig('all')}
                onOpenSettings={openSettings}
              />
            )}

            {screen === 'thread' && selectedFront && (
              <ThreadReader
                front={selectedFront}
                profiles={profiles}
                theme={theme}
                onLoadThread={handleLoadThread}
                onBack={() => setScreen('results')}
                onBackfillFront={handleBackfillFront}
              />
            )}

            {screen === 'settings' && (
              <SettingsView
                ingestorState={ingestorState}
                stats={stats}
                theme={theme}
                onBack={() => setScreen(returnScreen)}
                onToggleTheme={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
                onToggleIngest={() => {
                  const ing = ingestorRef.current;
                  if (!ing) return;
                  if (ingestorState.running) ing.stop();
                  else void ing.start();
                }}
                onToggleRelay={(url, enabled) =>
                  void ingestorRef.current?.toggleRelay(url, enabled)
                }
                onAddRelay={(url, region) => void ingestorRef.current?.addRelay(url, region)}
                onDigJp={() => void handleDig('jp')}
                onDigAll={() => void handleDig('all')}
                onExportSnapshot={() => void handleExportSnapshot()}
                onImportSnapshot={(file) => void handleImportSnapshot(file)}
                onClearDb={() => void handleClearDb()}
              />
            )}
          </main>
        </>
      )}

      {toast && <div className="minimal-toast">{toast}</div>}
    </div>
  );
};
