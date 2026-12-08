import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_RELAYS, type RelayRegion } from './config/relays';
import {
  DEFAULT_MATH_PARAMS,
  type AuthorMetrics,
  type FrontSummary,
  type MathParams,
  type ModelId,
  type RegionFilter,
  type StoredProfile,
  type TimeWindow,
  type TrendingTerm,
} from './core/types';
import { AuthorDiagnostics } from './components/AuthorDiagnostics';
import { FrontBoard } from './components/FrontBoard';
import { FrontInspector } from './components/FrontInspector';
import { SearchHome } from './components/SearchHome';
import { SerpHeader, type SerpTab } from './components/SerpHeader';
import { NostrIngestor, type IngestorState } from './nostr/ingestor';
import { clearAllData, db } from './storage/db';
import { downloadSnapshotFile, importSnapshotJson } from './storage/snapshot';
import { MathWorkerClient } from './worker/mathClient';

export const App: React.FC = () => {
  const [page, setPage] = useState<'home' | 'results'>('home');
  const [activeTab, setActiveTab] = useState<SerpTab>('fronts');
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    const saved = localStorage.getItem('repstream_theme');
    return saved === 'dark' ? 'dark' : 'light';
  });

  const [query, setQuery] = useState('');
  const [showTools, setShowTools] = useState(false);
  const [windowFilter, setWindowFilter] = useState<TimeWindow>('24h');
  const [regionFilter, setRegionFilter] = useState<RegionFilter>('all');
  const [modelId, setModelId] = useState<ModelId>('E');
  const [params, setParams] = useState<MathParams>({ ...DEFAULT_MATH_PARAMS });

  const [fronts, setFronts] = useState<FrontSummary[]>([]);
  const [trendingTerms, setTrendingTerms] = useState<TrendingTerm[]>([]);
  const [prevRanks, setPrevRanks] = useState<Map<string, number>>(new Map());
  const [authors, setAuthors] = useState<AuthorMetrics[]>([]);
  const [profiles, setProfiles] = useState<Map<string, StoredProfile>>(new Map());
  const [selectedFrontId, setSelectedFrontId] = useState<string | null>(null);
  const [isComputing, setIsComputing] = useState(false);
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
    statusMessage: '初期化中...',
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
  const frontsRef = useRef<FrontSummary[]>([]);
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
    }, 3500);
  }, []);

  const refreshProfilesFromDb = useCallback(async () => {
    const all = await db.profiles.toArray();
    const map = new Map<string, StoredProfile>();
    for (const p of all) map.set(p.pubkey, p);
    setProfiles(map);
  }, []);

  const runCompute = useCallback(
    async (reloadFromDb: boolean) => {
      const worker = workerRef.current;
      if (!worker) return;
      const myToken = ++latestReqIdRef.current;
      setIsComputing(true);

      const res = await worker.compute({
        reloadFromDb,
        query,
        window: windowFilter,
        region: regionFilter,
        model: modelId,
        params,
        limit: 50,
      });

      if (myToken !== latestReqIdRef.current) return;

      const nextPrevRanks = new Map<string, number>();
      frontsRef.current.forEach((f, idx) => nextPrevRanks.set(f.id, idx + 1));
      setPrevRanks(nextPrevRanks);

      frontsRef.current = res.fronts;
      setFronts(res.fronts);
      setTrendingTerms(res.trendingTerms);
      setAuthors(res.authors);
      setStats({
        totalEvents: res.stats.totalEvents,
        totalEdges: res.stats.totalEdges,
        totalAuthors: res.stats.totalAuthors,
        earliestTs: res.stats.earliestTs,
        latestTs: res.stats.latestTs,
        computeMs: res.stats.computeMs,
      });
      setIsComputing(false);

      // Lazily backfill kind:0 profiles for top visible fronts & authors
      const ingestor = ingestorRef.current;
      if (ingestor && res.fronts.length > 0) {
        const pubkeys = new Set<string>();
        for (const f of res.fronts.slice(0, 20)) {
          for (const pk of f.authorPubkeys.slice(0, 5)) pubkeys.add(pk);
        }
        for (const a of res.authors.slice(0, 30)) pubkeys.add(a.pubkey);
        void ingestor.backfillProfiles(Array.from(pubkeys)).then((count) => {
          if (count > 0) void refreshProfilesFromDb();
        });
      }
    },
    [query, windowFilter, regionFilter, modelId, params, refreshProfilesFromDb],
  );

  const runComputeRef = useRef(runCompute);
  runComputeRef.current = runCompute;

  useEffect(() => {
    const worker = new MathWorkerClient();
    workerRef.current = worker;

    const scheduleDbRecompute = () => {
      if (recomputeTimerRef.current !== null) return;
      recomputeTimerRef.current = setTimeout(() => {
        recomputeTimerRef.current = null;
        void runComputeRef.current(true);
      }, 1800);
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
      if (recomputeTimerRef.current !== null) {
        clearTimeout(recomputeTimerRef.current);
      }
      ingestor.stop();
      worker.dispose();
    };
  }, [refreshProfilesFromDb]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void runCompute(false);
    }, 45);
    return () => clearTimeout(timer);
  }, [runCompute]);

  const authorMetricsMap = useMemo(() => {
    const map = new Map<string, AuthorMetrics>();
    for (const a of authors) map.set(a.pubkey, a);
    return map;
  }, [authors]);

  const selectedFront = useMemo(
    () => fronts.find((f) => f.id === selectedFrontId) ?? null,
    [fronts, selectedFrontId],
  );

  const handleSearchNavigate = (nextQuery: string) => {
    setQuery(nextQuery);
    setPage('results');
    setActiveTab('fronts');
  };

  const handleToggleIngest = () => {
    const ing = ingestorRef.current;
    if (!ing) return;
    if (ingestorState.running) {
      ing.stop();
    } else {
      void ing.start();
    }
  };

  const handleDig = async (region: 'all' | RelayRegion) => {
    const ing = ingestorRef.current;
    if (!ing) return;
    const count = await ing.digOlder(region);
    await runCompute(true);
    showToast(
      region === 'jp'
        ? `JP リレーから ${count.toLocaleString()} 件を過去掘りしました`
        : `全リレーから ${count.toLocaleString()} 件を過去掘りしました`,
    );
  };

  const handleNip50Search = async () => {
    const ing = ingestorRef.current;
    if (!ing || !query.trim() || nip50Searching) return;
    setNip50Searching(true);
    try {
      const res = await ing.searchRelays(query);
      if (windowFilter !== 'all' && res.matched > 0) {
        setWindowFilter('all');
      }
      await runCompute(true);
      showToast(
        res.matched > 0
          ? `NIP-50 検索で ${res.matched} 件＋周辺スレッド ${res.context} 件を取り込みました`
          : 'NIP-50 検索リレーから追加の一致イベントは見つかりませんでした',
      );
    } finally {
      setNip50Searching(false);
    }
  };

  const handleExportSnapshot = async () => {
    const count = await downloadSnapshotFile();
    showToast(`スナップショットを保存しました (${count.toLocaleString()} イベント)`);
  };

  const handleImportSnapshot = async (file: File) => {
    try {
      const text = await file.text();
      const imported = await importSnapshotJson(text, false);
      await refreshProfilesFromDb();
      await runCompute(true);
      showToast(
        `スナップショットを読み込みました (${imported.events.toLocaleString()} ev / ${imported.edges.toLocaleString()} edges)`,
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'スナップショットの読み込みに失敗しました');
    }
  };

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

  const handleClearDb = async () => {
    await clearAllData();
    setProfiles(new Map());
    setSelectedFrontId(null);
    await runCompute(true);
    showToast('ローカル IndexedDB を初期化しました');
  };

  return (
    <div className="app-shell">
      {page === 'home' ? (
        <SearchHome
          initialQuery={query}
          trendingTerms={trendingTerms}
          ingestorState={ingestorState}
          stats={stats}
          theme={theme}
          onToggleTheme={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
          onSearch={handleSearchNavigate}
          onOpenDiagnostics={() => {
            setPage('results');
            setActiveTab('diagnostics');
          }}
          onOpenRelays={() => {
            setPage('results');
            setActiveTab('relays');
          }}
          onDigJp={() => void handleDig('jp')}
          onDigAll={() => void handleDig('all')}
          onExportSnapshot={() => void handleExportSnapshot()}
          onImportSnapshot={(file) => void handleImportSnapshot(file)}
        />
      ) : (
        <>
          <SerpHeader
            query={query}
            activeTab={activeTab}
            hasSelectedFront={Boolean(selectedFront)}
            showTools={showTools}
            theme={theme}
            ingestorState={ingestorState}
            onGoHome={() => setPage('home')}
            onSubmitQuery={(next) => setQuery(next)}
            onSelectTab={setActiveTab}
            onToggleTools={() => setShowTools((v) => !v)}
            onToggleTheme={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
            onToggleIngest={handleToggleIngest}
            onDigJp={() => void handleDig('jp')}
            onDigAll={() => void handleDig('all')}
            onExportSnapshot={() => void handleExportSnapshot()}
            onImportSnapshot={(file) => void handleImportSnapshot(file)}
          />

          <main className="serp-main">
            {activeTab === 'fronts' && (
              <FrontBoard
                query={query}
                fronts={fronts}
                trendingTerms={trendingTerms}
                prevRanks={prevRanks}
                profiles={profiles}
                authorMetrics={authorMetricsMap}
                window={windowFilter}
                region={regionFilter}
                model={modelId}
                params={params}
                showTools={showTools}
                isComputing={isComputing}
                backfilling={ingestorState.backfilling}
                nip50Searching={nip50Searching}
                statusMessage={ingestorState.statusMessage}
                stats={stats}
                onWindowChange={setWindowFilter}
                onRegionChange={setRegionFilter}
                onModelChange={setModelId}
                onParamsChange={setParams}
                onSelectFront={(front) => {
                  setSelectedFrontId(front.id);
                  setActiveTab('inspector');
                  if (front.breakdown.missing_parent_ids.length > 0) {
                    void handleBackfillFront(
                      front.breakdown.missing_parent_ids,
                      front.authorPubkeys,
                    );
                  }
                }}
                onQuickSearch={(term) => setQuery(term)}
                onNip50Search={() => void handleNip50Search()}
              />
            )}

            {activeTab === 'inspector' && selectedFront && (
              <FrontInspector
                front={selectedFront}
                profiles={profiles}
                authorMetrics={authorMetricsMap}
                theme={theme}
                onBack={() => setActiveTab('fronts')}
                onBackfillFront={handleBackfillFront}
              />
            )}

            {(activeTab === 'diagnostics' || activeTab === 'relays') && (
              <AuthorDiagnostics
                mode={activeTab === 'relays' ? 'relays' : 'authors'}
                authors={authors}
                profiles={profiles}
                ingestorState={ingestorState}
                onToggleRelay={(url, enabled) => void ingestorRef.current?.toggleRelay(url, enabled)}
                onAddRelay={(url, region) => void ingestorRef.current?.addRelay(url, region)}
                onClearDb={() => void handleClearDb()}
              />
            )}
          </main>
        </>
      )}

      {toast && <div className="toast-banner">{toast}</div>}
    </div>
  );
};
