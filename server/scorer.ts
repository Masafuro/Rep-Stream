import { extractFronts } from '../src/core/fronts';
import { computeAuthorMetricsFromAggregates } from '../src/core/pagerank';
import { parseSearchTerms } from '../src/core/search';
import {
  DEFAULT_MATH_PARAMS,
  WINDOW_SECONDS,
  type AuthorMetrics,
  type FrontSummary,
  type MathParams,
  type ModelId,
  type RegionFilter,
  type StoredEdge,
  type StoredEvent,
  type StoredProfile,
  type TimeWindow,
  type TrendingTerm,
} from '../src/core/types';
import {
  computeScorerSnapshot,
  PRESET_LIMIT,
  resolveDefaultParams,
  type ComputedSnapshot,
} from './scorerCompute';
import type { AuthorSortKey, MemoryStore } from './store/memoryStore';

export { resolveDefaultParams };

const QUERY_CACHE_TTL_MS = 15_000;
const QUERY_CACHE_MAX_ENTRIES = 100;
const DEFAULT_TICK_INTERVAL_MS = 120_000; // 2 minutes serial tick
const DEFAULT_FULL_MIN_INTERVAL_MS = 600_000; // 10 minutes between full PageRank recomputes

export interface FrontQueryOptions {
  window: TimeWindow;
  region: RegionFilter;
  model: ModelId;
  query: string;
  limit: number;
  params: MathParams;
}

export interface FrontQueryResponse {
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

export interface FrontDetailResponse {
  front: FrontSummary | null;
  events: StoredEvent[];
  edges: StoredEdge[];
  profiles: Record<string, StoredProfile>;
  authorMetrics: Record<string, AuthorMetrics>;
  missingParentIds: string[];
}

export interface ScorerStatus {
  computedAt: number | null;
  lastComputeMs: number;
  lastScope: 'short' | 'full' | null;
  cachedEvents: number;
  cachedEdges: number;
  graphAuthors: number;
  cachedFronts: number;
  skippedIdleTicks: number;
}

interface CachedQueryEntry {
  expiresAt: number;
  value: FrontQueryResponse;
}

/**
 * Single-threaded, dirty-driven in-memory Scorer for RepStream v3.
 * Because `MemoryStore` is strictly bounded (<=15k hot events, <=80k daily pairs),
 * full PageRank + front extraction completes in <50ms directly in memory with zero worker threads.
 */
export class ServerScorer {
  private readonly store: MemoryStore;
  private readonly tickIntervalMs: number;
  private readonly fullMinIntervalMs: number;

  private totalEvents = 0;
  private totalEdges = 0;
  private earliestTs: number | null = null;
  private latestTs: number | null = null;
  private computedAt: number | null = null;
  private lastComputeMs = 0;
  private lastScope: 'short' | 'full' | null = null;
  private skippedIdleTicks = 0;
  private lastComputedSeq: number | null = null;
  private lastFullAtMs = 0;

  private presetCache = new Map<string, FrontSummary[]>();
  private frontById = new Map<string, FrontSummary>();
  private eventIdToFrontId = new Map<string, string>();
  private queryCache = new Map<string, CachedQueryEntry>();

  private loopTimer: ReturnType<typeof setTimeout> | null = null;
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(options: {
    store: MemoryStore;
    tickIntervalMs?: number;
    fullMinIntervalMs?: number;
  }) {
    this.store = options.store;
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
    this.fullMinIntervalMs = options.fullMinIntervalMs ?? DEFAULT_FULL_MIN_INTERVAL_MS;
  }

  start(): void {
    if (this.loopTimer !== null || this.initialTimer !== null) return;
    this.stopped = false;

    // Warm once after initial relay bootstrap, then enter dirty-driven serial loop
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      if (this.stopped) return;
      this.runScheduledTick(true);
      this.scheduleNextTick();
    }, 6_000);
  }

  stop(): void {
    this.stopped = true;
    if (this.initialTimer !== null) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.loopTimer !== null) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
  }

  getStatus(): ScorerStatus {
    return {
      computedAt: this.computedAt,
      lastComputeMs: this.lastComputeMs,
      lastScope: this.lastScope,
      cachedEvents: this.totalEvents,
      cachedEdges: this.totalEdges,
      graphAuthors: this.store.getAuthorMetricsMap().size,
      cachedFronts: this.frontById.size,
      skippedIdleTicks: this.skippedIdleTicks,
    };
  }

  /**
   * Single serial scheduler tick: skips completely (0 CPU) when MemoryStore changeSeq has not advanced.
   */
  runScheduledTick(forceFull = false): boolean {
    if (this.stopped) return false;
    const currentSeq = this.store.getChangeSeq();
    if (!forceFull && this.lastComputedSeq !== null && currentSeq === this.lastComputedSeq) {
      this.skippedIdleTicks += 1;
      return false;
    }

    const nowMs = Date.now();
    const shouldRunFull =
      forceFull ||
      this.lastFullAtMs === 0 ||
      nowMs - this.lastFullAtMs >= this.fullMinIntervalMs;

    this.recompute(shouldRunFull ? 'full' : 'short');
    return true;
  }

  private scheduleNextTick(): void {
    if (this.stopped || this.loopTimer !== null) return;
    this.loopTimer = setTimeout(() => {
      this.loopTimer = null;
      if (this.stopped) return;
      this.runScheduledTick(false);
      this.scheduleNextTick();
    }, this.tickIntervalMs);
  }

  recompute(scope: 'short' | 'full' = 'full'): void {
    const seqBefore = this.store.getChangeSeq();
    const snap = computeScorerSnapshot(this.store, { scope });
    this.applySnapshot(snap, seqBefore);
  }

  private applySnapshot(snap: ComputedSnapshot, seqAtStart: number): void {
    for (const [key, list] of Object.entries(snap.presets)) {
      this.presetCache.set(key, list);
    }

    const nextFrontById = new Map<string, FrontSummary>();
    const nextEventToFront = new Map<string, string>();
    const orderedKeys = Array.from(this.presetCache.keys()).sort((a, b) => {
      const weight = (k: string) => (k.endsWith(':all') || k.endsWith(':14d') ? 1 : 0);
      return weight(a) - weight(b);
    });
    for (const key of orderedKeys) {
      const fronts = this.presetCache.get(key) ?? [];
      for (const f of fronts) {
        nextFrontById.set(f.id, f);
        for (const eid of f.eventIds) {
          nextEventToFront.set(eid, f.id);
        }
      }
    }

    this.frontById = nextFrontById;
    this.eventIdToFrontId = nextEventToFront;
    this.totalEvents = snap.totalEvents;
    this.totalEdges = snap.totalEdges;
    this.earliestTs = snap.earliestTs;
    this.latestTs = snap.latestTs;
    this.computedAt = snap.computedAt;
    this.lastComputeMs = snap.computeMs;
    this.lastScope = snap.scope;
    if (snap.scope === 'full') {
      this.lastFullAtMs = Date.now();
    }
    this.lastComputedSeq = seqAtStart;
    this.queryCache.clear();
  }

  refreshProfiles(): void {
    this.queryCache.clear();
  }

  queryFronts(options: FrontQueryOptions): FrontQueryResponse {
    const t0 = performance.now();
    const nowSec = Math.floor(Date.now() / 1000);
    const trimmedQuery = options.query.trim();
    const safeLimit = Math.max(1, Math.min(100, options.limit));
    const defaultParams = resolveDefaultParams(options.region);
    const isDefaultParams =
      options.params.beta === defaultParams.beta &&
      options.params.alpha_k === defaultParams.alpha_k &&
      options.params.gamma_b === defaultParams.gamma_b &&
      options.params.gamma_h === defaultParams.gamma_h &&
      options.params.gamma_q === defaultParams.gamma_q &&
      options.params.sub_threshold === defaultParams.sub_threshold &&
      options.params.alpha_s === defaultParams.alpha_s &&
      options.params.bot_damp === defaultParams.bot_damp &&
      options.params.quote_merge === defaultParams.quote_merge;

    const presetKey = `${options.region}:${options.window}`;
    const graphAuthors = this.store.getAuthorMetricsMap().size;

    // Fast path: O(1) preset cache hit
    if (
      trimmedQuery.length === 0 &&
      options.model === 'E' &&
      isDefaultParams &&
      safeLimit <= PRESET_LIMIT &&
      this.presetCache.has(presetKey)
    ) {
      const fronts = (this.presetCache.get(presetKey) ?? []).slice(0, safeLimit);
      return {
        fronts,
        profiles: this.collectProfilesForFronts(fronts),
        trendingTerms: [],
        stats: {
          totalEvents: this.totalEvents,
          totalEdges: this.totalEdges,
          totalAuthors: graphAuthors,
          graphAuthors,
          earliestTs: this.earliestTs,
          latestTs: this.latestTs,
          computeMs: Math.round(performance.now() - t0),
          computedAt: this.computedAt ?? nowSec,
        },
      };
    }

    const cacheKey = JSON.stringify({
      w: options.window,
      r: options.region,
      m: options.model,
      q: trimmedQuery.toLowerCase(),
      l: safeLimit,
      p: options.params,
    });
    const nowMs = Date.now();
    const cached = this.queryCache.get(cacheKey);
    if (cached && cached.expiresAt > nowMs) {
      return cached.value;
    }

    const referenceTs = nowSec;
    const windowSec = WINDOW_SECONDS[options.window];
    const minTs = windowSec !== null ? Math.max(0, referenceTs - windowSec) : 0;

    let metricsMap = this.store.getAuthorMetricsMap();
    if (
      options.params.beta !== DEFAULT_MATH_PARAMS.beta ||
      options.params.bot_damp !== DEFAULT_MATH_PARAMS.bot_damp
    ) {
      const agg = this.store.getAuthorGraphAggregates();
      const windowDays =
        agg.earliestTs !== null && agg.latestTs !== null
          ? Math.max(1, Math.min(14, Math.ceil((agg.latestTs - agg.earliestTs) / 86400)))
          : 1;
      metricsMap = computeAuthorMetricsFromAggregates(
        {
          pairs: agg.pairs,
          postCountByAuthor: agg.postCountByAuthor,
          replyDelaysByAuthor: agg.replyDelaysByAuthor,
        },
        options.params,
        nowSec,
        windowDays,
      );
    }

    let fronts: FrontSummary[];

    if (trimmedQuery.length > 0) {
      const terms = parseSearchTerms(trimmedQuery);
      const seedIds = this.store.searchEventIdsByTerms(terms, minTs, 600);
      if (seedIds.length === 0) {
        fronts = [];
      } else {
        const hop1Edges = this.store.getEdgesTouchingEventIds(seedIds);
        const idSet = new Set<string>(seedIds);
        for (const e of hop1Edges) {
          idSet.add(e.src_event_id);
          idSet.add(e.dst_event_id);
        }
        const hop2Edges = this.store.getEdgesTouchingEventIds(Array.from(idSet));
        for (const e of hop2Edges) {
          idSet.add(e.src_event_id);
          idSet.add(e.dst_event_id);
        }

        const idsArr = Array.from(idSet);
        const subEvents = this.store.getEventsByIds(idsArr);
        const hashtagsByEvent = this.store.getHashtagsMapForEventIds(idsArr);

        const authorPks = Array.from(new Set(subEvents.map((e) => e.pubkey)));
        const profMap = new Map<string, StoredProfile>();
        for (const p of this.store.getProfilesByPubkeys(authorPks)) {
          profMap.set(p.pubkey, p);
        }

        fronts = extractFronts(subEvents, hop2Edges, metricsMap, {
          window: options.window,
          region: options.region,
          model: options.model,
          params: options.params,
          limit: safeLimit,
          query: trimmedQuery,
          hashtagsByEvent,
          profiles: profMap,
          referenceTs,
        });
      }
    } else {
      const hotEvents = this.store.getAllHotEvents();
      const hotEdges = this.store.getAllHotEdges();
      fronts = extractFronts(hotEvents, hotEdges, metricsMap, {
        window: options.window,
        region: options.region,
        model: options.model,
        params: options.params,
        limit: safeLimit,
        referenceTs,
      });
    }

    const response: FrontQueryResponse = {
      fronts,
      profiles: this.collectProfilesForFronts(fronts),
      trendingTerms: [],
      stats: {
        totalEvents: this.totalEvents,
        totalEdges: this.totalEdges,
        totalAuthors: metricsMap.size,
        graphAuthors: metricsMap.size,
        earliestTs: this.earliestTs,
        latestTs: this.latestTs,
        computeMs: Math.round(performance.now() - t0),
        computedAt: this.computedAt ?? nowSec,
      },
    };

    this.queryCache.set(cacheKey, {
      expiresAt: nowMs + QUERY_CACHE_TTL_MS,
      value: response,
    });
    if (this.queryCache.size > QUERY_CACHE_MAX_ENTRIES) {
      const oldestKey = this.queryCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.queryCache.delete(oldestKey);
      }
    }

    return response;
  }

  getFrontDetail(rootOrEventId: string): FrontDetailResponse | null {
    const normalizedId = rootOrEventId.toLowerCase();
    const mappedFrontId = this.frontById.has(normalizedId)
      ? normalizedId
      : this.eventIdToFrontId.get(normalizedId);
    const front = mappedFrontId ? (this.frontById.get(mappedFrontId) ?? null) : null;

    const seedIds = front ? [...front.eventIds] : [normalizedId];

    const matchedEdges = this.store.getEdgesTouchingEventIds(seedIds);
    const idSet = new Set<string>(seedIds);
    for (const e of matchedEdges) {
      idSet.add(e.src_event_id);
      idSet.add(e.dst_event_id);
    }

    const events = this.store.getEventsByIds(Array.from(idSet));
    if (events.length === 0 && matchedEdges.length === 0 && !front) {
      return null;
    }
    events.sort((a, b) => a.created_at - b.created_at);

    const presentIds = new Set(events.map((e) => e.id));
    const missingSet = new Set<string>();
    const pubkeySet = new Set<string>();
    for (const ev of events) pubkeySet.add(ev.pubkey);
    for (const edge of matchedEdges) {
      pubkeySet.add(edge.src_pubkey);
      if (edge.dst_pubkey) pubkeySet.add(edge.dst_pubkey);
      if (!presentIds.has(edge.dst_event_id)) {
        missingSet.add(edge.dst_event_id);
      }
    }
    if (front) {
      for (const pk of front.authorPubkeys) pubkeySet.add(pk);
    }

    const pubkeys = Array.from(pubkeySet);
    const profiles: Record<string, StoredProfile> = {};
    for (const p of this.store.getProfilesByPubkeys(pubkeys)) {
      profiles[p.pubkey] = p;
    }

    const authorMetrics: Record<string, AuthorMetrics> = {};
    const metricsMap = this.store.getAuthorMetricsMap();
    for (const pk of pubkeys) {
      const m = metricsMap.get(pk);
      if (m) authorMetrics[pk] = m;
    }

    return {
      front,
      events,
      edges: matchedEdges,
      profiles,
      authorMetrics,
      missingParentIds: Array.from(missingSet),
    };
  }

  getTopAuthors(sort: AuthorSortKey, limit: number): AuthorMetrics[] {
    return this.store.getTopAuthors(sort, limit);
  }

  getTopBackfillCandidates(): { missingEventIds: string[]; pubkeys: string[] } {
    const missing = new Set<string>();
    const pubkeys = new Set<string>();

    const targetKeys = ['all:24h', 'jp:72h', 'jp:14d', 'global:24h'];
    for (const key of targetKeys) {
      const fronts = this.presetCache.get(key) ?? [];
      for (const f of fronts.slice(0, 30)) {
        for (const mid of f.breakdown.missing_parent_ids) {
          missing.add(mid);
        }
        for (const pk of f.authorPubkeys.slice(0, 6)) {
          pubkeys.add(pk);
        }
      }
    }

    return {
      missingEventIds: Array.from(missing),
      pubkeys: Array.from(pubkeys),
    };
  }

  private collectProfilesForFronts(fronts: FrontSummary[]): Record<string, StoredProfile> {
    const pubkeys = new Set<string>();
    for (const f of fronts) {
      for (const pk of f.authorPubkeys.slice(0, 6)) {
        pubkeys.add(pk);
      }
    }
    const out: Record<string, StoredProfile> = {};
    for (const p of this.store.getProfilesByPubkeys(Array.from(pubkeys))) {
      out[p.pubkey] = p;
    }
    return out;
  }
}
