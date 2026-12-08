import { extractFronts } from '../src/core/fronts';
import { computeAuthorMetrics } from '../src/core/pagerank';
import { extractTrendingTerms } from '../src/core/search';
import {
  DEFAULT_MATH_PARAMS,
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
import type { AuthorSortKey, EventRepository } from './db/repository';

const PRESET_WINDOWS: TimeWindow[] = ['24h', '72h', '7d', '14d', 'all'];
const PRESET_REGIONS: RegionFilter[] = ['all', 'jp', 'global'];
const PRESET_LIMIT = 50;
const QUERY_CACHE_TTL_MS = 15_000;
const QUERY_CACHE_MAX_ENTRIES = 100;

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
  cachedEvents: number;
  cachedEdges: number;
  cachedAuthors: number;
  cachedFronts: number;
}

interface CachedQueryEntry {
  expiresAt: number;
  value: FrontQueryResponse;
}

export function resolveDefaultParams(region: RegionFilter): MathParams {
  return {
    ...DEFAULT_MATH_PARAMS,
    sub_threshold: region === 'jp' ? 18 : DEFAULT_MATH_PARAMS.sub_threshold,
  };
}

export class ServerScorer {
  private readonly repo: EventRepository;
  private readonly recomputeIntervalMs: number;

  private events: StoredEvent[] = [];
  private edges: StoredEdge[] = [];
  private hashtagsByEvent = new Map<string, string[]>();
  private profilesByPubkey = new Map<string, StoredProfile>();
  private authorMetrics = new Map<string, AuthorMetrics>();

  private earliestTs: number | null = null;
  private latestTs: number | null = null;
  private computedAt: number | null = null;
  private lastComputeMs = 0;

  private presetCache = new Map<string, FrontSummary[]>();
  private presetTrending = new Map<string, TrendingTerm[]>();
  private frontById = new Map<string, FrontSummary>();
  private eventIdToFrontId = new Map<string, string>();
  private queryCache = new Map<string, CachedQueryEntry>();

  private timer: ReturnType<typeof setInterval> | null = null;
  private initialTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: { repo: EventRepository; recomputeIntervalMs?: number }) {
    this.repo = options.repo;
    this.recomputeIntervalMs = options.recomputeIntervalMs ?? 120_000;
  }

  start(): void {
    if (this.timer !== null) return;
    // Run an initial pass immediately for already-persisted SQLite data, then again shortly after bootstrap
    this.recompute();
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      this.recompute();
    }, 6_000);
    this.timer = setInterval(() => {
      this.recompute();
    }, this.recomputeIntervalMs);
  }

  stop(): void {
    if (this.initialTimer !== null) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getStatus(): ScorerStatus {
    return {
      computedAt: this.computedAt,
      lastComputeMs: this.lastComputeMs,
      cachedEvents: this.events.length,
      cachedEdges: this.edges.length,
      cachedAuthors: this.authorMetrics.size,
      cachedFronts: this.frontById.size,
    };
  }

  /**
   * Reload events/edges/hashtags/profiles from SQLite, recompute 14-day Author PageRank,
   * persist author_metrics, and warm preset Model E front rankings.
   */
  recompute(): void {
    const t0 = performance.now();
    const nowSec = Math.floor(Date.now() / 1000);

    const events = this.repo.getAllEvents();
    const edges = this.repo.getAllEdges();
    const hashtags = this.repo.getAllHashtags();
    const profiles = this.repo.getAllProfiles();

    const eventById = new Map<string, StoredEvent>();
    let minTs = Number.POSITIVE_INFINITY;
    let maxTs = 0;
    for (const ev of events) {
      eventById.set(ev.id, ev);
      if (ev.created_at < minTs) minTs = ev.created_at;
      if (ev.created_at > maxTs) maxTs = ev.created_at;
    }
    const earliestTs = Number.isFinite(minTs) ? minTs : null;
    const latestTs = maxTs > 0 ? maxTs : null;

    const hashtagsByEvent = new Map<string, string[]>();
    for (const h of hashtags) {
      let arr = hashtagsByEvent.get(h.event_id);
      if (!arr) {
        arr = [];
        hashtagsByEvent.set(h.event_id, arr);
      }
      arr.push(h.tag);
    }

    const profilesByPubkey = new Map<string, StoredProfile>();
    for (const p of profiles) {
      profilesByPubkey.set(p.pubkey, p);
    }

    const windowDays =
      earliestTs !== null && latestTs !== null
        ? Math.max(1, Math.min(14, Math.ceil((latestTs - earliestTs) / 86400)))
        : 1;

    const authorMetrics = computeAuthorMetrics(
      events,
      edges,
      DEFAULT_MATH_PARAMS,
      nowSec,
      windowDays,
    );

    // Persist computed author_metrics to SQLite for /api/authors diagnostics
    try {
      this.repo.replaceAuthorMetrics(Array.from(authorMetrics.values()));
    } catch (err) {
      console.error('[scorer] Failed to persist author_metrics:', err);
    }

    const nextPresetCache = new Map<string, FrontSummary[]>();
    const nextPresetTrending = new Map<string, TrendingTerm[]>();
    const nextFrontById = new Map<string, FrontSummary>();
    const nextEventToFront = new Map<string, string>();

    const referenceTs = latestTs ?? nowSec;

    for (const region of PRESET_REGIONS) {
      const params = resolveDefaultParams(region);
      for (const win of PRESET_WINDOWS) {
        const fronts = extractFronts(events, edges, authorMetrics, {
          window: win,
          region,
          model: 'E',
          params,
          limit: PRESET_LIMIT,
          hashtagsByEvent,
          profiles: profilesByPubkey,
          referenceTs,
        });
        const key = `${region}:${win}`;
        nextPresetCache.set(key, fronts);

        if (win === '24h' || win === '72h' || win === '14d') {
          const frontEventLists = fronts.slice(0, 40).map((f) =>
            f.eventIds
              .map((id) => eventById.get(id))
              .filter((e): e is StoredEvent => Boolean(e)),
          );
          nextPresetTrending.set(key, extractTrendingTerms(frontEventLists, hashtagsByEvent, 8));
        }

        // Prefer wider-window front summaries for detail lookup
        for (const f of fronts) {
          if (!nextFrontById.has(f.id) || win === '14d' || win === 'all') {
            nextFrontById.set(f.id, f);
          }
          for (const eid of f.eventIds) {
            if (!nextEventToFront.has(eid) || win === '14d' || win === 'all') {
              nextEventToFront.set(eid, f.id);
            }
          }
        }
      }
    }

    this.events = events;
    this.edges = edges;
    this.hashtagsByEvent = hashtagsByEvent;
    this.profilesByPubkey = profilesByPubkey;
    this.authorMetrics = authorMetrics;
    this.earliestTs = earliestTs;
    this.latestTs = latestTs;
    this.presetCache = nextPresetCache;
    this.presetTrending = nextPresetTrending;
    this.frontById = nextFrontById;
    this.eventIdToFrontId = nextEventToFront;
    this.queryCache.clear();
    this.computedAt = nowSec;
    this.lastComputeMs = Math.round(performance.now() - t0);
  }

  /** Lightweight profile-only refresh after Backfiller inserts new kind:0 records */
  refreshProfiles(): void {
    const profiles = this.repo.getAllProfiles();
    const map = new Map<string, StoredProfile>();
    for (const p of profiles) {
      map.set(p.pubkey, p);
    }
    this.profilesByPubkey = map;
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

    // Fast path: O(1) preset cache hit
    if (
      trimmedQuery.length === 0 &&
      options.model === 'E' &&
      isDefaultParams &&
      safeLimit <= PRESET_LIMIT &&
      this.presetCache.has(presetKey)
    ) {
      const fronts = (this.presetCache.get(presetKey) ?? []).slice(0, safeLimit);
      const trendingTerms =
        this.presetTrending.get(presetKey) ??
        this.presetTrending.get(`${options.region}:24h`) ??
        [];
      return {
        fronts,
        profiles: this.collectProfilesForFronts(fronts),
        trendingTerms,
        stats: {
          totalEvents: this.events.length,
          totalEdges: this.edges.length,
          totalAuthors: this.authorMetrics.size,
          earliestTs: this.earliestTs,
          latestTs: this.latestTs,
          computeMs: Math.round(performance.now() - t0),
          computedAt: this.computedAt ?? nowSec,
        },
      };
    }

    // Secondary short-TTL query cache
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

    let metricsMap = this.authorMetrics;
    if (
      options.params.beta !== DEFAULT_MATH_PARAMS.beta ||
      options.params.bot_damp !== DEFAULT_MATH_PARAMS.bot_damp
    ) {
      const windowDays =
        this.earliestTs !== null && this.latestTs !== null
          ? Math.max(1, Math.min(14, Math.ceil((this.latestTs - this.earliestTs) / 86400)))
          : 1;
      metricsMap = computeAuthorMetrics(
        this.events,
        this.edges,
        options.params,
        nowSec,
        windowDays,
      );
    }

    const fronts = extractFronts(this.events, this.edges, metricsMap, {
      window: options.window,
      region: options.region,
      model: options.model,
      params: options.params,
      limit: safeLimit,
      query: trimmedQuery,
      hashtagsByEvent: this.hashtagsByEvent,
      profiles: this.profilesByPubkey,
      referenceTs: this.latestTs ?? nowSec,
    });

    const trendingTerms =
      this.presetTrending.get(presetKey) ??
      this.presetTrending.get(`${options.region}:24h`) ??
      [];

    const response: FrontQueryResponse = {
      fronts,
      profiles: this.collectProfilesForFronts(fronts),
      trendingTerms,
      stats: {
        totalEvents: this.events.length,
        totalEdges: this.edges.length,
        totalAuthors: metricsMap.size,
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

    // Query live SQLite directly so newly backfilled parents appear immediately without waiting for full recompute
    const matchedEdges = this.repo.getEdgesTouchingEventIds(seedIds);
    const idSet = new Set<string>(seedIds);
    for (const e of matchedEdges) {
      idSet.add(e.src_event_id);
      idSet.add(e.dst_event_id);
    }

    const events = this.repo.getEventsByIds(Array.from(idSet));
    if (events.length === 0 && matchedEdges.length === 0 && !front) {
      return null;
    }
    events.sort((a, b) => a.created_at - b.created_at);

    const presentIds = new Set(events.map((e) => e.id));
    const missingSet = new Set<string>();
    const pubkeySet = new Set<string>();
    for (const ev of events) {
      pubkeySet.add(ev.pubkey);
    }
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
    for (const p of this.repo.getProfilesByPubkeys(pubkeys)) {
      profiles[p.pubkey] = p;
    }

    const authorMetrics: Record<string, AuthorMetrics> = {};
    for (const pk of pubkeys) {
      const m = this.authorMetrics.get(pk);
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
    return this.repo.getTopAuthors(sort, limit);
  }

  /** Collect missing parent IDs and author pubkeys from top fronts for polite background backfilling */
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
    const out: Record<string, StoredProfile> = {};
    for (const f of fronts) {
      for (const pk of f.authorPubkeys.slice(0, 6)) {
        if (!out[pk]) {
          const prof = this.profilesByPubkey.get(pk);
          if (prof) out[pk] = prof;
        }
      }
    }
    return out;
  }
}
