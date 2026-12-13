import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  fetchServerFrontDetail,
  fetchServerFronts,
  probeServerStatus,
  triggerServerBackfill,
  type ServerStatusResponse,
} from './api/serverClient';
import { useAuth } from './auth/AuthContext';
import { DEFAULT_RELAYS, type RelayRegion } from './config/relays';
import {
  DEFAULT_MATH_PARAMS,
  type FrontSummary,
  type RegionFilter,
  type StoredEdge,
  type StoredEvent,
  type StoredProfile,
  type TimeWindow,
} from './core/types';
import { FrontBoard } from './components/FrontBoard';
import { LoginView } from './components/LoginView';
import { PostDock } from './components/PostDock';
import { SearchHome } from './components/SearchHome';
import { SerpHeader } from './components/SerpHeader';
import { SettingsView } from './components/SettingsView';
import { ThreadReader } from './components/ThreadReader';
import { NostrIngestor, type IngestorState } from './nostr/ingestor';
import type { ComposeTarget, PublishReport } from './nostr/publisher';
import { clearAllData, db } from './storage/db';
import { downloadSnapshotFile, importSnapshotJson } from './storage/snapshot';
import { MathWorkerClient } from './worker/mathClient';

type Screen = 'home' | 'results' | 'thread' | 'settings' | 'login';
type DataMode = 'detecting' | 'server' | 'local';

export const App: React.FC = () => {
  const { session, profile: authProfile } = useAuth();
  const [dataMode, setDataMode] = useState<DataMode>('detecting');
  const [serverStatus, setServerStatus] = useState<ServerStatusResponse | null>(null);
  const [screen, setScreen] = useState<Screen>('home');
  const [returnScreen, setReturnScreen] = useState<Screen>('home');
  const [composeTarget, setComposeTarget] = useState<ComposeTarget | null>(null);
  const [optimisticUpdates, setOptimisticUpdates] = useState<
    Array<{ event: StoredEvent; edges: StoredEdge[] }>
  >([]);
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
  const selectedFrontRef = useRef<FrontSummary | null>(null);
  selectedFrontRef.current = selectedFront;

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

  const mergeProfiles = useCallback((incoming: Record<string, StoredProfile>) => {
    const entries = Object.values(incoming);
    if (entries.length === 0) return;
    setProfiles((prev) => {
      const next = new Map(prev);
      for (const p of entries) next.set(p.pubkey, p);
      return next;
    });
  }, []);

  const refreshProfilesFromDb = useCallback(async () => {
    const all = await db.profiles.toArray();
    const map = new Map<string, StoredProfile>();
    for (const p of all) map.set(p.pubkey, p);
    setProfiles(map);
  }, []);

  const applyServerStatus = useCallback((status: ServerStatusResponse) => {
    setServerStatus(status);
    setStats((prev) => ({
      ...prev,
      totalEvents: status.storage.totalEvents,
      totalEdges: status.storage.totalEdges,
      totalAuthors: status.storage.totalAuthors,
      earliestTs: status.storage.earliestTs,
      latestTs: status.storage.latestTs,
    }));
    setIngestorState({
      running: status.ingest.running,
      backfilling: status.ingest.bootstrapping,
      statusMessage: status.ingest.running ? 'サーバー常駐収集中' : '待機中',
      relays: status.relays.map((r) => ({
        ...r,
        initialPages: 0,
        digPages: 0,
      })),
    });
  }, []);

  // Internal silent Model E scoring (auto-adjust sub_threshold for JP prose density)
  const effectiveParams = useMemo(
    () => ({
      ...DEFAULT_MATH_PARAMS,
      sub_threshold: regionFilter === 'jp' ? 18 : DEFAULT_MATH_PARAMS.sub_threshold,
    }),
    [regionFilter],
  );

  const runServerFetch = useCallback(async () => {
    const myToken = ++latestReqIdRef.current;
    try {
      const res = await fetchServerFronts({
        window: windowFilter,
        region: regionFilter,
        query,
        model: 'E',
        limit: 50,
      });
      if (myToken !== latestReqIdRef.current) return;

      setFronts(res.fronts);
      mergeProfiles(res.profiles);
      setStats({
        totalEvents: res.stats.totalEvents,
        totalEdges: res.stats.totalEdges,
        totalAuthors: res.stats.totalAuthors,
        earliestTs: res.stats.earliestTs,
        latestTs: res.stats.latestTs,
        computeMs: res.stats.computeMs,
      });
    } catch (err) {
      if (myToken === latestReqIdRef.current) {
        showToast(err instanceof Error ? err.message : 'サーバーからの取得に失敗しました');
      }
    }
  }, [windowFilter, regionFilter, query, mergeProfiles, showToast]);

  const runLocalCompute = useCallback(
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

  const runLocalComputeRef = useRef(runLocalCompute);
  runLocalComputeRef.current = runLocalCompute;
  const screenRef = useRef(screen);
  screenRef.current = screen;

  // Detect whether backend API is available (server mode) or fall back to browser-only PWA mode
  useEffect(() => {
    let cancelled = false;
    void probeServerStatus().then((status) => {
      if (cancelled) return;
      if (status) {
        applyServerStatus(status);
        setDataMode('server');
      } else {
        setDataMode('local');
      }
    });
    return () => {
      cancelled = true;
    };
  }, [applyServerStatus]);

  // Periodic quiet status refresh in server mode
  useEffect(() => {
    if (dataMode !== 'server') return;
    const timer = setInterval(() => {
      if (screenRef.current === 'thread') return;
      void probeServerStatus().then((status) => {
        if (status) applyServerStatus(status);
      });
    }, 60_000);
    return () => clearInterval(timer);
  }, [dataMode, applyServerStatus]);

  // Browser-only ingestor + Web Worker lifecycle (active only when no backend API exists)
  useEffect(() => {
    if (dataMode !== 'local') return;

    const worker = new MathWorkerClient();
    workerRef.current = worker;

    const scheduleDbRecompute = () => {
      if (screenRef.current === 'thread') return;
      if (recomputeTimerRef.current !== null) return;
      recomputeTimerRef.current = setTimeout(() => {
        recomputeTimerRef.current = null;
        if (screenRef.current !== 'thread') {
          void runLocalComputeRef.current(true);
        }
      }, 2000);
    };

    const ingestor = new NostrIngestor(DEFAULT_RELAYS, {
      onStateChange: (st) => setIngestorState(st),
      onDataUpdated: () => scheduleDbRecompute(),
    });
    ingestorRef.current = ingestor;

    void refreshProfilesFromDb();
    void runLocalComputeRef.current(true);
    void ingestor.start().then(() => {
      void runLocalComputeRef.current(true);
    });

    return () => {
      if (recomputeTimerRef.current !== null) clearTimeout(recomputeTimerRef.current);
      ingestor.stop();
      worker.dispose();
      ingestorRef.current = null;
      workerRef.current = null;
    };
  }, [dataMode, refreshProfilesFromDb]);

  // Trigger query whenever filters change
  useEffect(() => {
    if (dataMode === 'detecting') return;
    const timer = setTimeout(() => {
      if (dataMode === 'server') {
        void runServerFetch();
      } else {
        void runLocalCompute(false);
      }
    }, 40);
    return () => clearTimeout(timer);
  }, [dataMode, runServerFetch, runLocalCompute]);

  const handleSearch = (nextQuery: string) => {
    setQuery(nextQuery);
    setScreen('results');
  };

  const openSettings = () => {
    setReturnScreen(screen === 'settings' || screen === 'login' ? 'home' : screen);
    setScreen('settings');
    if (dataMode === 'server') {
      void probeServerStatus().then((status) => {
        if (status) applyServerStatus(status);
      });
    }
  };

  // Clear reply/quote target automatically when navigating away from thread screen (anti-mispost)
  useEffect(() => {
    if (screen !== 'thread') {
      setComposeTarget(null);
    }
  }, [screen]);

  const openLogin = () => {
    setReturnScreen(screen === 'login' ? 'home' : screen);
    setScreen('login');
  };

  const handleComposeTarget = (target: ComposeTarget) => {
    if (!session) {
      showToast('返信・引用するにはログインしてください');
      openLogin();
      return;
    }
    setComposeTarget(target);
  };

  const handlePublished = (report: PublishReport, publishedTarget: ComposeTarget | null) => {
    if (authProfile) {
      mergeProfiles({ [authProfile.pubkey]: authProfile });
    }
    setOptimisticUpdates((prev) => [
      ...prev.slice(-30),
      { event: report.storedEvent, edges: report.storedEdges },
    ]);
    const label =
      publishedTarget?.mode === 'reply'
        ? '返信を送信しました'
        : publishedTarget?.mode === 'quote'
          ? '引用投稿を送信しました'
          : '投稿を送信しました';
    showToast(`${label}（${report.acceptedRelays.length}リレー受理）`);
  };

  const handleDig = async (region: 'all' | RelayRegion) => {
    const ing = ingestorRef.current;
    if (!ing) return;
    const count = await ing.digOlder(region);
    await runLocalCompute(true);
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
      await runLocalCompute(true);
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
      if (dataMode === 'server') {
        const targetId = selectedFrontRef.current?.id || eventIds[0];
        if (!targetId) return { events: [], edges: [] };
        const detail = await fetchServerFrontDetail(targetId);
        mergeProfiles(detail.profiles);
        return { events: detail.events, edges: detail.edges };
      }

      const worker = workerRef.current;
      if (!worker) return { events: [], edges: [] };
      const res = await worker.getThread(eventIds, reloadFromDb);
      return { events: res.events, edges: res.edges };
    },
    [dataMode, mergeProfiles],
  );

  const handleBackfillFront = async (eventIds: string[], pubkeys: string[]) => {
    if (dataMode === 'server') {
      const targetId = selectedFrontRef.current?.id || eventIds[0];
      if (!targetId) return 0;
      const result = await triggerServerBackfill(targetId);
      if (result.status === 'cooldown') {
        showToast(result.message);
        return 0;
      }
      mergeProfiles(result.data.profiles);
      if (result.data.foundEvents > 0) {
        showToast(`${result.data.foundEvents} 件の欠損親ポストを補完しました`);
      } else {
        showToast('追加の欠損親ポストは見つかりませんでした');
      }
      return result.data.foundEvents;
    }

    const ing = ingestorRef.current;
    if (!ing) return 0;
    const [foundEvents, foundProfiles] = await Promise.all([
      ing.backfillEvents(eventIds, true),
      ing.backfillProfiles(pubkeys),
    ]);
    if (foundProfiles > 0) await refreshProfilesFromDb();
    if (foundEvents > 0) await runLocalCompute(true);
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
      await runLocalCompute(true);
      showToast(`${imported.events.toLocaleString()} 件を読み込みました`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '読み込みに失敗しました');
    }
  };

  const handleClearDb = async () => {
    await clearAllData();
    setProfiles(new Map());
    setSelectedFront(null);
    await runLocalCompute(true);
    showToast('ローカル DB を初期化しました');
  };

  const isServerMode = dataMode === 'server';

  return (
    <div className={`app-root ${screen !== 'login' ? 'has-post-dock' : ''}`}>
      {screen === 'login' ? (
        <LoginView
          onSuccess={(label) => {
            setScreen(returnScreen);
            showToast(`ログインしました (${label})`);
          }}
          onCancel={() => setScreen(returnScreen)}
        />
      ) : screen === 'home' ? (
        <SearchHome
          initialQuery={query}
          totalEvents={stats.totalEvents}
          backfilling={ingestorState.backfilling}
          onSearch={handleSearch}
          onOpenSettings={openSettings}
          onOpenLogin={openLogin}
          onLoggedOut={() => showToast('ログアウトしました')}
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
            onOpenLogin={openLogin}
            onLoggedOut={() => showToast('ログアウトしました')}
          />

          <main className="page-body">
            {screen === 'results' && (
              <FrontBoard
                query={query}
                fronts={fronts}
                profiles={profiles}
                serverMode={isServerMode}
                backfilling={ingestorState.backfilling}
                nip50Searching={nip50Searching}
                onSelectFront={(front) => {
                  setSelectedFront(front);
                  setScreen('thread');
                  if (!isServerMode && front.breakdown.missing_parent_ids.length > 0) {
                    void handleBackfillFront(
                      front.breakdown.missing_parent_ids,
                      front.authorPubkeys,
                    );
                  }
                }}
                onRefresh={() => void runServerFetch()}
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
                optimisticUpdates={optimisticUpdates}
                onLoadThread={handleLoadThread}
                onBack={() => setScreen('results')}
                onBackfillFront={handleBackfillFront}
                onComposeTarget={handleComposeTarget}
              />
            )}

            {screen === 'settings' && (
              <SettingsView
                serverMode={isServerMode}
                serverStatus={serverStatus}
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

      {screen !== 'login' && (
        <PostDock
          target={composeTarget}
          profiles={profiles}
          onClearTarget={() => setComposeTarget(null)}
          onOpenLogin={openLogin}
          onPublished={handlePublished}
        />
      )}

      {toast && <div className="minimal-toast">{toast}</div>}
    </div>
  );
};
