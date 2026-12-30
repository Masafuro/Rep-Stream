import type {
  AuthorMetrics,
  FrontSummary,
  ModelId,
  RegionFilter,
  StoredEdge,
  StoredEvent,
  StoredProfile,
  TimeWindow,
  TrendingTerm,
} from '../core/types';
import type { RelayRegion } from '../config/relays';

export type ServerRelayState = 'idle' | 'connecting' | 'open' | 'backoff' | 'closed';
export type RelayEcologyState = 'active' | 'probation' | 'quarantined';
export type ServiceHealth = 'healthy' | 'degraded' | 'down';

export interface ServerRelayStatus {
  url: string;
  label: string;
  region: RelayRegion;
  enabled: boolean;
  state: ServerRelayState;
  receivedCount: number;
  lastError: string | null;
  lastMessageAt: number | null;
  lastConnectedAt: number | null;
  stateChangedAt: number;
  nextReconnectAt: number | null;
  consecutiveErrors: number;
  reconnectCount: number;
  ecologyState: RelayEcologyState;
  rawSamples: number;
  noiseSamples: number;
  signalSamples: number;
  noiseRatePct: number;
  signalRatePct: number;
  quarantineCount: number;
  quarantineUntil: number | null;
}

export interface ServerStatWindow {
  totalReceived: number;
  machineDropped: number;
  isolatedCount: number;
  unlinkedHeld: number;
  promotedCount: number;
  replyCount: number;
  quoteCount: number;
  duplicateSkipped: number;
  oversizedDropped: number;
  machineDropRatePct: number;
  isolatedRatePct: number;
}

export interface ServerStatusResponse {
  service: string;
  phase: string;
  storageMode: string;
  health: ServiceHealth;
  nowTs: number;
  uptimeSec: number;
  memory: {
    rssMb: number;
    heapUsedMb: number;
  };
  policy: {
    retentionDays: number;
    isolatedStrategy: string;
    humanSpamGate: string;
  };
  storage: {
    hotEvents: number;
    totalEvents: number;
    streamEvents: number;
    backfillEvents: number;
    pinnedEvents: number;
    hotEventsCap: number;
    totalEdges: number;
    dailyPairCount: number;
    streamAuthors: number;
    graphAuthors: number;
    totalAuthors: number;
    totalProfiles: number;
    streamEarliestTs: number | null;
    streamLatestTs: number | null;
    earliestTs: number | null;
    latestTs: number | null;
  };
  scorer: {
    computedAt: number | null;
    lastComputeMs: number;
    lastScope: 'short' | 'full' | null;
    cachedEvents: number;
    cachedEdges: number;
    graphAuthors: number;
    cachedFronts: number;
    skippedIdleTicks: number;
  };
  ingest: {
    running: boolean;
    bootstrapping: boolean;
    isolatedBufferCount: number;
    isolatedBufferCapacity: number;
    unlinkedBufferCount: number;
    unlinkedBufferCapacity: number;
    promotedFromIsolatedCount: number;
    promotedFromUnlinkedCount: number;
    lastPruneAt: number | null;
    recent1h: ServerStatWindow;
    recent24h: ServerStatWindow;
  };
  relays: ServerRelayStatus[];
}

export interface ServerFrontsResponse {
  fronts: FrontSummary[];
  profiles: Record<string, StoredProfile>;
  trendingTerms: TrendingTerm[];
  stats: {
    totalEvents: number;
    totalEdges: number;
    totalAuthors: number;
    graphAuthors: number;
    earliestTs: number | null;
    latestTs: number | null;
    computeMs: number;
    computedAt: number;
  };
}

export interface ServerFrontDetailResponse {
  front: FrontSummary | null;
  events: StoredEvent[];
  edges: StoredEdge[];
  profiles: Record<string, StoredProfile>;
  authorMetrics: Record<string, AuthorMetrics>;
  missingParentIds: string[];
}

export interface ServerBackfillResponse extends ServerFrontDetailResponse {
  foundEvents: number;
  foundProfiles: number;
}

export async function fetchServerStatus(): Promise<ServerStatusResponse> {
  const res = await fetch('/api/status', {
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error(`Status API error (${res.status})`);
  }
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('application/json')) {
    throw new Error('Invalid response from status API');
  }
  return (await res.json()) as ServerStatusResponse;
}

export async function fetchServerFronts(params: {
  window: TimeWindow;
  region: RegionFilter;
  query: string;
  model?: ModelId;
  limit?: number;
}): Promise<ServerFrontsResponse> {
  const sp = new URLSearchParams();
  sp.set('window', params.window);
  sp.set('region', params.region);
  sp.set('model', params.model ?? 'E');
  sp.set('limit', String(params.limit ?? 50));
  if (params.query.trim()) {
    sp.set('q', params.query.trim());
  }

  const res = await fetch(`/api/fronts?${sp.toString()}`, {
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error(`API error (${res.status})`);
  }
  return (await res.json()) as ServerFrontsResponse;
}

export async function fetchServerFrontDetail(frontId: string): Promise<ServerFrontDetailResponse> {
  const res = await fetch(`/api/fronts/${encodeURIComponent(frontId)}`, {
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error(`Thread fetch failed (${res.status})`);
  }
  return (await res.json()) as ServerFrontDetailResponse;
}

export async function triggerServerBackfill(
  frontId: string,
): Promise<
  | { status: 'ok'; data: ServerBackfillResponse }
  | { status: 'cooldown'; message: string }
  | { status: 'unavailable'; message: string }
> {
  const res = await fetch(`/api/fronts/${encodeURIComponent(frontId)}/backfill`, {
    method: 'POST',
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  });
  if (res.status === 503) {
    return {
      status: 'unavailable',
      message: '現在サーバーのリレー接続が切断中のため補完できません。復旧後に再試行してください。',
    };
  }
  if (res.status === 429) {
    const body = (await res.json().catch(() => ({}))) as {
      retryAfterSec?: number;
      error?: string;
    };
    return {
      status: 'cooldown',
      message: body.retryAfterSec
        ? `直前に補完済みです（約 ${body.retryAfterSec} 秒後に再試行できます）`
        : '補完リクエストのレート制限中です。少し待ってからお試しください。',
    };
  }
  if (!res.ok) {
    throw new Error(`Backfill failed (${res.status})`);
  }
  return { status: 'ok', data: (await res.json()) as ServerBackfillResponse };
}

export interface ServerAuthorInfoResponse {
  pubkey: string;
  metrics: AuthorMetrics | null;
  profile: StoredProfile | null;
}

export async function fetchServerAuthorInfo(
  pubkey: string,
): Promise<ServerAuthorInfoResponse | null> {
  try {
    const res = await fetch(`/api/authors/${encodeURIComponent(pubkey)}`, {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('application/json')) return null;
    return (await res.json()) as ServerAuthorInfoResponse;
  } catch {
    return null;
  }
}
