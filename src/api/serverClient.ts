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
import type { RelayConnectionState } from '../nostr/relayClient';

export interface ServerRelayStatus {
  url: string;
  label: string;
  region: RelayRegion;
  enabled: boolean;
  state: RelayConnectionState;
  receivedCount: number;
  lastError: string | null;
  lastMessageAt: number | null;
}

export interface ServerStatusResponse {
  service: string;
  phase: string;
  nowTs: number;
  uptimeSec: number;
  policy: {
    retentionDays: number;
    isolatedStrategy: string;
    humanSpamGate: string;
  };
  storage: {
    totalEvents: number;
    totalEdges: number;
    totalAuthors: number;
    totalProfiles: number;
    earliestTs: number | null;
    latestTs: number | null;
    dbSizeMb: number;
  };
  scorer?: {
    computedAt: number | null;
    lastComputeMs: number;
    cachedEvents: number;
    cachedEdges: number;
    cachedAuthors: number;
    cachedFronts: number;
  };
  ingest: {
    running: boolean;
    bootstrapping: boolean;
    isolatedBufferCount: number;
    isolatedBufferCapacity: number;
    promotedFromIsolatedCount: number;
    lastFlushAt: number | null;
    lastPruneAt: number | null;
    recent1h: {
      totalReceived: number;
      machineDropped: number;
      isolatedCount: number;
      replyCount: number;
      quoteCount: number;
      machineDropRatePct: number;
      isolatedRatePct: number;
    };
    recent24h: {
      totalReceived: number;
      machineDropped: number;
      isolatedCount: number;
      replyCount: number;
      quoteCount: number;
      machineDropRatePct: number;
      isolatedRatePct: number;
    };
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

export async function probeServerStatus(): Promise<ServerStatusResponse | null> {
  try {
    const res = await fetch('/api/status', {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('application/json')) return null;
    const data = (await res.json()) as Partial<ServerStatusResponse>;
    if (data.service !== 'repstream' || !data.storage || !Array.isArray(data.relays)) {
      return null;
    }
    return data as ServerStatusResponse;
  } catch {
    return null;
  }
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
): Promise<{ status: 'ok'; data: ServerBackfillResponse } | { status: 'cooldown'; message: string }> {
  const res = await fetch(`/api/fronts/${encodeURIComponent(frontId)}/backfill`, {
    method: 'POST',
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  });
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
