import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  fetchServerFrontDetail,
  fetchServerFronts,
  fetchServerStatus,
  triggerServerBackfill,
  type ServerStatusResponse,
} from './api/serverClient';
import { useAuth } from './auth/AuthContext';
import { FrontBoard } from './components/FrontBoard';
import { LoginView } from './components/LoginView';
import { PostDock } from './components/PostDock';
import { SearchHome } from './components/SearchHome';
import { SerpHeader } from './components/SerpHeader';
import { SettingsView } from './components/SettingsView';
import { ThreadReader } from './components/ThreadReader';
import type {
  FrontSummary,
  RegionFilter,
  StoredEdge,
  StoredEvent,
  StoredProfile,
  TimeWindow,
} from './core/types';
import type { ComposeTarget, PublishReport } from './nostr/publisher';

type Screen = 'home' | 'results' | 'thread' | 'settings' | 'login';

export const App: React.FC = () => {
  const { session, profile: authProfile } = useAuth();
  const [serverStatus, setServerStatus] = useState<ServerStatusResponse | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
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
  const [toast, setToast] = useState<string | null>(null);
  const [computeMs, setComputeMs] = useState(0);

  const latestReqIdRef = useRef(0);
  const selectedFrontRef = useRef<FrontSummary | null>(null);
  selectedFrontRef.current = selectedFront;
  const screenRef = useRef(screen);
  screenRef.current = screen;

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

  const refreshServerStatus = useCallback(async () => {
    try {
      const status = await fetchServerStatus();
      setServerStatus(status);
      setServerError(null);
    } catch (err) {
      setServerError(err instanceof Error ? err.message : 'サーバーに接続できません');
    }
  }, []);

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
      setComputeMs(res.stats.computeMs);
      setServerError(null);
    } catch (err) {
      if (myToken === latestReqIdRef.current) {
        const msg = err instanceof Error ? err.message : 'サーバーからの取得に失敗しました';
        setServerError(msg);
        showToast(msg);
      }
    }
  }, [windowFilter, regionFilter, query, mergeProfiles, showToast]);

  // Initial & periodic server status polling
  useEffect(() => {
    void refreshServerStatus();
    const timer = setInterval(() => {
      if (screenRef.current === 'thread') return;
      void refreshServerStatus();
    }, 60_000);
    return () => clearInterval(timer);
  }, [refreshServerStatus]);

  // Trigger fronts query whenever filters change
  useEffect(() => {
    const timer = setTimeout(() => {
      void runServerFetch();
    }, 40);
    return () => clearTimeout(timer);
  }, [runServerFetch]);

  // Clear reply/quote target automatically when navigating away from thread screen (anti-mispost)
  useEffect(() => {
    if (screen !== 'thread') {
      setComposeTarget(null);
    }
  }, [screen]);

  const handleSearch = (nextQuery: string) => {
    setQuery(nextQuery);
    setScreen('results');
  };

  const openSettings = () => {
    setReturnScreen(screen === 'settings' || screen === 'login' ? 'home' : screen);
    setScreen('settings');
    void refreshServerStatus();
  };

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

  const handleLoadThread = useCallback(
    async (eventIds: string[]) => {
      const targetId = selectedFrontRef.current?.id || eventIds[0];
      if (!targetId) return { events: [], edges: [] };
      const detail = await fetchServerFrontDetail(targetId);
      mergeProfiles(detail.profiles);
      return { events: detail.events, edges: detail.edges };
    },
    [mergeProfiles],
  );

  const handleBackfillFront = async (eventIds: string[]) => {
    const targetId = selectedFrontRef.current?.id || eventIds[0];
    if (!targetId) return 0;
    const result = await triggerServerBackfill(targetId);
    if (result.status === 'cooldown' || result.status === 'unavailable') {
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
  };

  const showDownBanner =
    screen !== 'login' &&
    screen !== 'settings' &&
    (serverStatus?.health === 'down' || serverError !== null);

  return (
    <div className={`app-root ${screen !== 'login' ? 'has-post-dock' : ''}`}>
      {showDownBanner && (
        <div className="health-banner" role="status">
          <span>
            {serverError
              ? `サーバー通信エラー: ${serverError}`
              : '現在リレー接続が途絶えているため、最新投稿の取得が一時停止しています。'}
          </span>
          <button className="inline-action-link" onClick={openSettings}>
            状況を確認
          </button>
        </div>
      )}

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
          totalEvents={serverStatus?.storage.streamEvents ?? serverStatus?.storage.totalEvents ?? 0}
          backfilling={serverStatus?.ingest.bootstrapping ?? false}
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
            computeMs={computeMs}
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
                backfilling={serverStatus?.ingest.bootstrapping ?? false}
                onSelectFront={(front) => {
                  setSelectedFront(front);
                  setScreen('thread');
                }}
                onRefresh={() => void runServerFetch()}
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
                serverStatus={serverStatus}
                theme={theme}
                onBack={() => setScreen(returnScreen)}
                onRefreshStatus={() => void refreshServerStatus()}
                onToggleTheme={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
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
