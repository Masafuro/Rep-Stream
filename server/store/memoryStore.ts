import type { AuthorPairAggregate } from '../../src/core/pagerank';
import type {
  AuthorMetrics,
  RelayCursor,
  StoredEdge,
  StoredEvent,
  StoredHashtag,
  StoredProfile,
} from '../../src/core/types';

export type AuthorSortKey = 'rep' | 'pr' | 'neff' | 'posts' | 'delay';

export interface StatDelta {
  bucket_ts: number;
  total_received: number;
  machine_dropped: number;
  isolated_count: number;
  unlinked_held?: number;
  promoted_count?: number;
  reply_count: number;
  quote_count: number;
  duplicate_skipped?: number;
  oversized_dropped?: number;
}

export interface StatWindowSummary {
  totalReceived: number;
  machineDropped: number;
  isolatedCount: number;
  unlinkedHeld: number;
  promotedCount: number;
  replyCount: number;
  quoteCount: number;
  duplicateSkipped: number;
  oversizedDropped: number;
}

export interface PruneResult {
  prunedHotEvents: number;
  prunedHotEdges: number;
  prunedDailyPairDays: number;
  prunedAuthors: number;
  prunedStats: number;
  prunedMissing: number;
}

export interface StoreSummary {
  hotEvents: number;
  streamEvents: number;
  backfillEvents: number;
  pinnedEvents: number;
  hotEventsCap: number;
  totalEdges: number;
  dailyPairCount: number;
  streamAuthors: number;
  graphAuthors: number;
  totalProfiles: number;
  streamEarliestTs: number | null;
  streamLatestTs: number | null;
  recent30mReceived: number;
  recent1h: StatWindowSummary;
  recent24h: StatWindowSummary;
}

export interface AuthorGraphAggregates {
  pairs: AuthorPairAggregate[];
  postCountByAuthor: Map<string, number>;
  replyDelaysByAuthor: Map<string, number[]>;
  earliestTs: number | null;
  latestTs: number | null;
}

export interface HotEventRecord {
  event: StoredEvent;
  lowerContent: string;
  hashtags: string[];
  pinned: boolean;
}

interface DailyPairStats {
  src: string;
  dst: string;
  reply: number;
  quote: number;
  delaySum: number;
  delayCnt: number;
}

export interface MemoryStoreOptions {
  maxHotEvents?: number;
  maxAuthors?: number;
  maxDailyPairs?: number;
  maxProfiles?: number;
  maxMissingCache?: number;
  hotWindowSec?: number;
}

const DEFAULT_MAX_HOT_EVENTS = 15_000;
const DEFAULT_MAX_AUTHORS = 25_000;
const DEFAULT_MAX_DAILY_PAIRS = 80_000;
const DEFAULT_MAX_PROFILES = 2_000;
const DEFAULT_MAX_MISSING_CACHE = 10_000;
const DEFAULT_HOT_WINDOW_SEC = 72 * 3600;
const MAX_VALID_REPLY_DELAY_SEC = 7 * 24 * 3600;
const MAX_RECORDED_EVENT_PAIRS = 60_000;

/**
 * Zero-disk, strictly bounded in-memory store for RepStream v3:
 * - Layer 2: 14-day daily aggregated author graph (`dailyPairs` + `dailyAuthorPosts` + `authorMetrics`)
 * - Layer 3: Hot discourse cache (`hotEvents` capped at 15,000: 72h rolling + 14d pinned top fronts)
 * - Profiles, ingest stats, relay cursors, and missing-event cache — all hard-capped to prevent OOM.
 */
export class MemoryStore {
  readonly maxHotEvents: number;
  private readonly maxAuthors: number;
  private readonly maxDailyPairs: number;
  private readonly maxProfiles: number;
  private readonly maxMissingCache: number;
  private readonly hotWindowSec: number;

  private readonly hotEvents = new Map<string, HotEventRecord>();
  private readonly hotEdges = new Map<string, StoredEdge>();
  private readonly edgesBySrc = new Map<string, Set<string>>();
  private readonly edgesByDst = new Map<string, Set<string>>();

  /** Layer 2: dayId -> Map<"src:dst", DailyPairStats> */
  private readonly dailyPairs = new Map<number, Map<string, DailyPairStats>>();
  private totalDailyPairs = 0;
  /** Layer 2: dayId -> Map<pubkey, postCount> */
  private readonly dailyAuthorPosts = new Map<number, Map<string, number>>();
  /** Deduplicate (src_event_id, dst_event_id) for Layer 2 pair counting */
  private readonly recordedReplyPairs = new Set<string>();
  private readonly recordedQuotePairs = new Set<string>();

  private authorMetrics = new Map<string, AuthorMetrics>();
  private coreAuthors = new Set<string>();
  private readonly profiles = new Map<string, StoredProfile>();
  private readonly ingestStats = new Map<number, Required<StatDelta>>();
  private readonly relayCursors = new Map<string, RelayCursor>();
  private readonly missingCache = new Map<string, number>();

  private streamEarliestTs: number | null = null;
  private streamLatestTs: number | null = null;
  private changeSeq = 0;

  constructor(options: MemoryStoreOptions = {}) {
    this.maxHotEvents = options.maxHotEvents ?? DEFAULT_MAX_HOT_EVENTS;
    this.maxAuthors = options.maxAuthors ?? DEFAULT_MAX_AUTHORS;
    this.maxDailyPairs = options.maxDailyPairs ?? DEFAULT_MAX_DAILY_PAIRS;
    this.maxProfiles = options.maxProfiles ?? DEFAULT_MAX_PROFILES;
    this.maxMissingCache = options.maxMissingCache ?? DEFAULT_MAX_MISSING_CACHE;
    this.hotWindowSec = options.hotWindowSec ?? DEFAULT_HOT_WINDOW_SEC;
  }

  getChangeSeq(): number {
    return this.changeSeq;
  }

  isCoreAuthor(pubkey: string): boolean {
    return this.coreAuthors.has(pubkey);
  }

  getCoreAuthorCount(): number {
    return this.coreAuthors.size;
  }

  hasHotEvent(eventId: string): boolean {
    return this.hotEvents.has(eventId);
  }

  getHotEventCount(): number {
    return this.hotEvents.size;
  }

  getEventAuthor(eventId: string): string | null {
    return this.hotEvents.get(eventId)?.event.pubkey ?? null;
  }

  /**
   * Store a promoted or backfilled event + its edges + hashtags into Layer 2 & Layer 3.
   */
  upsertEventWithEdges(
    event: StoredEvent,
    edges: StoredEdge[],
    hashtags: StoredHashtag[],
  ): { isNewEvent: boolean; newEdges: number; patchedTargets: number } {
    let isNewEvent = false;
    let newEdges = 0;
    let patchedTargets = 0;

    const existing = this.hotEvents.get(event.id);
    if (!existing) {
      isNewEvent = true;
      const tagStrings = hashtags.map((h) => h.tag);
      this.hotEvents.set(event.id, {
        event: { ...event, relays: Array.from(new Set(event.relays)) },
        lowerContent: event.content.toLowerCase(),
        hashtags: tagStrings,
        pinned: false,
      });

      // Track Layer 2 daily post counts and stream span
      if (event.is_backfill === 0) {
        const dayId = Math.floor(event.created_at / 86400);
        let dayMap = this.dailyAuthorPosts.get(dayId);
        if (!dayMap) {
          dayMap = new Map();
          this.dailyAuthorPosts.set(dayId, dayMap);
        }
        dayMap.set(event.pubkey, (dayMap.get(event.pubkey) ?? 0) + 1);

        if (this.streamEarliestTs === null || event.created_at < this.streamEarliestTs) {
          this.streamEarliestTs = event.created_at;
        }
        if (this.streamLatestTs === null || event.created_at > this.streamLatestTs) {
          this.streamLatestTs = event.created_at;
        }
      }
    } else {
      const mergedRelays = new Set([...existing.event.relays, ...event.relays]);
      existing.event.relays = Array.from(mergedRelays);
      if (event.is_isolated === 0) existing.event.is_isolated = 0;
      if (event.has_reply === 1) existing.event.has_reply = 1;
      if (event.has_quote === 1) existing.event.has_quote = 1;
      if (event.is_backfill === 0) existing.event.is_backfill = 0;
    }

    // Patch any previously stored edges targeting this newly arrived event
    const incomingEdgeKeys = this.edgesByDst.get(event.id);
    if (incomingEdgeKeys) {
      for (const ek of incomingEdgeKeys) {
        const edge = this.hotEdges.get(ek);
        if (edge && !edge.dst_pubkey) {
          edge.dst_pubkey = event.pubkey;
          patchedTargets += 1;
          this.recordLayer2Edge(edge, event.created_at);
        }
      }
    }

    // Insert outgoing edges
    for (const rawEdge of edges) {
      const dstRec = this.hotEvents.get(rawEdge.dst_event_id);
      const resolvedDst = rawEdge.dst_pubkey ?? dstRec?.event.pubkey ?? null;
      const existingEdge = this.hotEdges.get(rawEdge.key);

      if (!existingEdge) {
        const stored: StoredEdge = { ...rawEdge, dst_pubkey: resolvedDst };
        this.hotEdges.set(stored.key, stored);
        this.indexEdge(stored);
        newEdges += 1;
        if (stored.dst_pubkey) {
          this.recordLayer2Edge(stored, dstRec?.event.created_at ?? null);
        }
      } else if (!existingEdge.dst_pubkey && resolvedDst) {
        existingEdge.dst_pubkey = resolvedDst;
        patchedTargets += 1;
        this.recordLayer2Edge(existingEdge, dstRec?.event.created_at ?? null);
      }
    }

    if (isNewEvent || newEdges > 0 || patchedTargets > 0) {
      this.changeSeq += 1;
    }

    if (this.hotEvents.size > this.maxHotEvents) {
      this.trimHotEventsToCap();
    }

    return { isNewEvent, newEdges, patchedTargets };
  }

  private indexEdge(edge: StoredEdge): void {
    let srcSet = this.edgesBySrc.get(edge.src_event_id);
    if (!srcSet) {
      srcSet = new Set();
      this.edgesBySrc.set(edge.src_event_id, srcSet);
    }
    srcSet.add(edge.key);

    let dstSet = this.edgesByDst.get(edge.dst_event_id);
    if (!dstSet) {
      dstSet = new Set();
      this.edgesByDst.set(edge.dst_event_id, dstSet);
    }
    dstSet.add(edge.key);
  }

  private removeEdge(edgeKey: string): boolean {
    const edge = this.hotEdges.get(edgeKey);
    if (!edge) return false;
    this.hotEdges.delete(edgeKey);

    const srcSet = this.edgesBySrc.get(edge.src_event_id);
    if (srcSet) {
      srcSet.delete(edgeKey);
      if (srcSet.size === 0) this.edgesBySrc.delete(edge.src_event_id);
    }
    const dstSet = this.edgesByDst.get(edge.dst_event_id);
    if (dstSet) {
      dstSet.delete(edgeKey);
      if (dstSet.size === 0) this.edgesByDst.delete(edge.dst_event_id);
    }
    return true;
  }

  private recordLayer2Edge(edge: StoredEdge, dstCreatedAt: number | null): void {
    if (!edge.dst_pubkey || edge.src_pubkey === edge.dst_pubkey) return;
    const isReply = edge.edge_type === 'reply' || edge.edge_type === 'root';
    const isQuote = edge.edge_type === 'quote';
    const evPair = `${edge.src_event_id}:${edge.dst_event_id}`;

    if (isReply) {
      if (this.recordedReplyPairs.has(evPair)) return;
      this.rememberEventPair(this.recordedReplyPairs, evPair);
    } else if (isQuote) {
      if (this.recordedQuotePairs.has(evPair)) return;
      this.rememberEventPair(this.recordedQuotePairs, evPair);
    }

    const dayId = Math.floor(edge.created_at / 86400);
    let dayMap = this.dailyPairs.get(dayId);
    if (!dayMap) {
      dayMap = new Map();
      this.dailyPairs.set(dayId, dayMap);
    }

    const pairKey = `${edge.src_pubkey}:${edge.dst_pubkey}`;
    let stats = dayMap.get(pairKey);
    if (!stats) {
      if (this.totalDailyPairs >= this.maxDailyPairs) {
        this.evictOldestDailyPairs();
      }
      stats = {
        src: edge.src_pubkey,
        dst: edge.dst_pubkey,
        reply: 0,
        quote: 0,
        delaySum: 0,
        delayCnt: 0,
      };
      dayMap.set(pairKey, stats);
      this.totalDailyPairs += 1;
    }

    if (isReply) {
      stats.reply += 1;
      if (dstCreatedAt !== null) {
        const delay = edge.created_at - dstCreatedAt;
        if (delay >= 0 && delay <= MAX_VALID_REPLY_DELAY_SEC) {
          stats.delaySum += delay;
          stats.delayCnt += 1;
        }
      }
    } else if (isQuote) {
      stats.quote += 1;
    }
  }

  private rememberEventPair(set: Set<string>, key: string): void {
    set.add(key);
    if (set.size > MAX_RECORDED_EVENT_PAIRS) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
  }

  private evictOldestDailyPairs(): void {
    const days = Array.from(this.dailyPairs.keys()).sort((a, b) => a - b);
    if (days.length === 0) return;
    const oldestDay = days[0];
    const map = this.dailyPairs.get(oldestDay);
    if (!map) return;
    // Evict up to 10% of cap from the oldest day
    const targetDrop = Math.max(100, Math.floor(this.maxDailyPairs * 0.1));
    let dropped = 0;
    for (const k of map.keys()) {
      map.delete(k);
      this.totalDailyPairs -= 1;
      dropped += 1;
      if (dropped >= targetDrop) break;
    }
    if (map.size === 0) {
      this.dailyPairs.delete(oldestDay);
    }
  }

  recordStat(delta: StatDelta): void {
    const cur = this.ingestStats.get(delta.bucket_ts);
    if (!cur) {
      this.ingestStats.set(delta.bucket_ts, {
        bucket_ts: delta.bucket_ts,
        total_received: delta.total_received,
        machine_dropped: delta.machine_dropped,
        isolated_count: delta.isolated_count,
        unlinked_held: delta.unlinked_held ?? 0,
        promoted_count: delta.promoted_count ?? 0,
        reply_count: delta.reply_count,
        quote_count: delta.quote_count,
        duplicate_skipped: delta.duplicate_skipped ?? 0,
        oversized_dropped: delta.oversized_dropped ?? 0,
      });
    } else {
      cur.total_received += delta.total_received;
      cur.machine_dropped += delta.machine_dropped;
      cur.isolated_count += delta.isolated_count;
      cur.unlinked_held += delta.unlinked_held ?? 0;
      cur.promoted_count += delta.promoted_count ?? 0;
      cur.reply_count += delta.reply_count;
      cur.quote_count += delta.quote_count;
      cur.duplicate_skipped += delta.duplicate_skipped ?? 0;
      cur.oversized_dropped += delta.oversized_dropped ?? 0;
    }
  }

  getRelayCursor(url: string): RelayCursor | null {
    return this.relayCursors.get(url) ?? null;
  }

  upsertRelayCursor(cursor: RelayCursor): void {
    const prev = this.relayCursors.get(cursor.relay_url);
    if (!prev) {
      this.relayCursors.set(cursor.relay_url, { ...cursor });
      return;
    }
    this.relayCursors.set(cursor.relay_url, {
      relay_url: cursor.relay_url,
      newest_ts:
        prev.newest_ts === null
          ? cursor.newest_ts
          : cursor.newest_ts === null
            ? prev.newest_ts
            : Math.max(prev.newest_ts, cursor.newest_ts),
      oldest_ts:
        prev.oldest_ts === null
          ? cursor.oldest_ts
          : cursor.oldest_ts === null
            ? prev.oldest_ts
            : Math.min(prev.oldest_ts, cursor.oldest_ts),
      total_fetched: cursor.total_fetched,
      updated_at: cursor.updated_at,
    });
  }

  /** Mark event IDs belonging to top 7d/14d fronts as pinned so they survive past 72h up to 14d */
  setPinnedEventIds(pinnedIds: Set<string>): void {
    for (const [id, rec] of this.hotEvents) {
      rec.pinned = pinnedIds.has(id);
    }
  }

  /** Enforce strict hard cap on hotEvents (evict oldest unpinned first, then oldest pinned) */
  trimHotEventsToCap(): { evictedEvents: number; evictedEdges: number } {
    const excess = this.hotEvents.size - this.maxHotEvents;
    if (excess <= 0) return { evictedEvents: 0, evictedEdges: 0 };

    const entries = Array.from(this.hotEvents.entries());
    entries.sort((a, b) => {
      if (a[1].pinned !== b[1].pinned) return a[1].pinned ? 1 : -1;
      return a[1].event.created_at - b[1].event.created_at;
    });

    let evictedEvents = 0;
    let evictedEdges = 0;
    for (let i = 0; i < excess; i++) {
      const [id] = entries[i];
      this.hotEvents.delete(id);
      evictedEvents += 1;
      const outKeys = this.edgesBySrc.get(id);
      if (outKeys) {
        for (const ek of Array.from(outKeys)) {
          if (this.removeEdge(ek)) evictedEdges += 1;
        }
      }
    }
    return { evictedEvents, evictedEdges };
  }

  prune(nowSec: number, retentionDays: number): PruneResult {
    const todayId = Math.floor(nowSec / 86400);
    const minDayId = todayId - retentionDays;
    const hotCutoff = nowSec - this.hotWindowSec;
    const longCutoff = nowSec - retentionDays * 86400;
    const missingCutoff = nowSec - 24 * 3600;

    // 1. Prune >14d daily pairs and post counts
    let prunedDailyPairDays = 0;
    for (const [dayId, map] of this.dailyPairs) {
      if (dayId < minDayId) {
        this.totalDailyPairs -= map.size;
        this.dailyPairs.delete(dayId);
        prunedDailyPairDays += 1;
      }
    }
    for (const dayId of this.dailyAuthorPosts.keys()) {
      if (dayId < minDayId) {
        this.dailyAuthorPosts.delete(dayId);
      }
    }

    // 2. Prune expired hot edges (>14d, or >72h if source event is unpinned)
    let prunedHotEdges = 0;
    for (const [key, edge] of this.hotEdges) {
      const srcRec = this.hotEvents.get(edge.src_event_id);
      const cutoff = srcRec?.pinned ? longCutoff : hotCutoff;
      if (edge.created_at < cutoff) {
        if (this.removeEdge(key)) prunedHotEdges += 1;
      }
    }

    // 3. Prune expired hot events (keep parents still referenced by any live hot edge)
    let prunedHotEvents = 0;
    for (const [id, rec] of this.hotEvents) {
      const cutoff = rec.pinned ? longCutoff : hotCutoff;
      if (rec.event.created_at < cutoff && !this.edgesByDst.has(id)) {
        this.hotEvents.delete(id);
        prunedHotEvents += 1;
        const outKeys = this.edgesBySrc.get(id);
        if (outKeys) {
          for (const ek of Array.from(outKeys)) {
            if (this.removeEdge(ek)) prunedHotEdges += 1;
          }
        }
      }
    }

    // 4. Enforce hard cap
    const trimmed = this.trimHotEventsToCap();
    prunedHotEvents += trimmed.evictedEvents;
    prunedHotEdges += trimmed.evictedEdges;

    // 5. Recompute streamEarliestTs / streamLatestTs cleanly from remaining stream events
    let minStreamTs: number | null = null;
    let maxStreamTs: number | null = null;
    for (const rec of this.hotEvents.values()) {
      if (rec.event.is_backfill === 0) {
        if (minStreamTs === null || rec.event.created_at < minStreamTs) {
          minStreamTs = rec.event.created_at;
        }
        if (maxStreamTs === null || rec.event.created_at > maxStreamTs) {
          maxStreamTs = rec.event.created_at;
        }
      }
    }
    this.streamEarliestTs = minStreamTs;
    this.streamLatestTs = maxStreamTs;

    // 6. Prune stats >14d, missingCache >24h, and inactive authors
    let prunedStats = 0;
    for (const ts of this.ingestStats.keys()) {
      if (ts < longCutoff) {
        this.ingestStats.delete(ts);
        prunedStats += 1;
      }
    }

    let prunedMissing = 0;
    for (const [id, checkedAt] of this.missingCache) {
      if (checkedAt < missingCutoff) {
        this.missingCache.delete(id);
        prunedMissing += 1;
      }
    }

    // Prune authorMetrics not active in the current 14-day window
    const activeAuthors = new Set<string>();
    for (const map of this.dailyAuthorPosts.values()) {
      for (const pk of map.keys()) activeAuthors.add(pk);
    }
    for (const map of this.dailyPairs.values()) {
      for (const p of map.values()) {
        activeAuthors.add(p.src);
        activeAuthors.add(p.dst);
      }
    }
    let prunedAuthors = 0;
    for (const pk of this.authorMetrics.keys()) {
      if (!activeAuthors.has(pk)) {
        this.authorMetrics.delete(pk);
        this.coreAuthors.delete(pk);
        prunedAuthors += 1;
      }
    }

    if (prunedHotEvents > 0 || prunedHotEdges > 0 || prunedDailyPairDays > 0) {
      this.changeSeq += 1;
    }

    return {
      prunedHotEvents,
      prunedHotEdges,
      prunedDailyPairDays,
      prunedAuthors,
      prunedStats,
      prunedMissing,
    };
  }

  // ---- Layer 2 & 3 Read Accessors ----

  getAuthorGraphAggregates(): AuthorGraphAggregates {
    const mergedPairs = new Map<string, AuthorPairAggregate>();
    const delayAccByAuthor = new Map<string, { sum: number; cnt: number }>();

    for (const dayMap of this.dailyPairs.values()) {
      for (const [pairKey, st] of dayMap) {
        let agg = mergedPairs.get(pairKey);
        if (!agg) {
          agg = {
            src_pubkey: st.src,
            dst_pubkey: st.dst,
            reply_count: 0,
            quote_count: 0,
          };
          mergedPairs.set(pairKey, agg);
        }
        agg.reply_count += st.reply;
        agg.quote_count += st.quote;

        if (st.delayCnt > 0) {
          let d = delayAccByAuthor.get(st.src);
          if (!d) {
            d = { sum: 0, cnt: 0 };
            delayAccByAuthor.set(st.src, d);
          }
          d.sum += st.delaySum;
          d.cnt += st.delayCnt;
        }
      }
    }

    const postCountByAuthor = new Map<string, number>();
    for (const dayMap of this.dailyAuthorPosts.values()) {
      for (const [pk, cnt] of dayMap) {
        postCountByAuthor.set(pk, (postCountByAuthor.get(pk) ?? 0) + cnt);
      }
    }

    const replyDelaysByAuthor = new Map<string, number[]>();
    for (const [pk, acc] of delayAccByAuthor) {
      if (acc.cnt > 0) {
        replyDelaysByAuthor.set(pk, [Math.round(acc.sum / acc.cnt)]);
      }
    }

    return {
      pairs: Array.from(mergedPairs.values()),
      postCountByAuthor,
      replyDelaysByAuthor,
      earliestTs: this.streamEarliestTs,
      latestTs: this.streamLatestTs,
    };
  }

  replaceAuthorMetrics(metricsMap: Map<string, AuthorMetrics>): void {
    // Enforce maxAuthors cap keeping highest-Rep authors
    let entries = Array.from(metricsMap.entries());
    if (entries.length > this.maxAuthors) {
      entries.sort((a, b) => b[1].rep_score - a[1].rep_score);
      entries = entries.slice(0, this.maxAuthors);
    }

    const nextMetrics = new Map<string, AuthorMetrics>();
    const nextCore = new Set<string>();
    for (const [pk, m] of entries) {
      nextMetrics.set(pk, m);
      if (m.rep_score > 0) {
        nextCore.add(pk);
      }
    }
    this.authorMetrics = nextMetrics;
    this.coreAuthors = nextCore;
  }

  getAuthorMetricsMap(): Map<string, AuthorMetrics> {
    return this.authorMetrics;
  }

  getAuthorMetric(pubkey: string): AuthorMetrics | null {
    return this.authorMetrics.get(pubkey.toLowerCase()) ?? null;
  }

  getTopAuthors(sort: AuthorSortKey, limit: number): AuthorMetrics[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const list = Array.from(this.authorMetrics.values());
    list.sort((a, b) => {
      switch (sort) {
        case 'pr':
          return b.pr_norm - a.pr_norm;
        case 'neff':
          return b.n_eff - a.n_eff;
        case 'posts':
          return b.post_count - a.post_count;
        case 'delay': {
          const aNull = a.med_reply_delay === null ? 1 : 0;
          const bNull = b.med_reply_delay === null ? 1 : 0;
          if (aNull !== bNull) return aNull - bNull;
          return (a.med_reply_delay ?? 0) - (b.med_reply_delay ?? 0);
        }
        case 'rep':
        default:
          return b.rep_score - a.rep_score;
      }
    });
    return list.slice(0, safeLimit);
  }

  getAllHotEvents(): StoredEvent[] {
    const out: StoredEvent[] = [];
    for (const rec of this.hotEvents.values()) {
      out.push(rec.event);
    }
    return out;
  }

  getAllHotEdges(): StoredEdge[] {
    return Array.from(this.hotEdges.values());
  }

  getEventsByIds(ids: string[]): StoredEvent[] {
    const out: StoredEvent[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const rec = this.hotEvents.get(id);
      if (rec) out.push(rec.event);
    }
    return out;
  }

  getEdgesTouchingEventIds(ids: string[]): StoredEdge[] {
    const out = new Map<string, StoredEdge>();
    for (const id of ids) {
      const srcKeys = this.edgesBySrc.get(id);
      if (srcKeys) {
        for (const ek of srcKeys) {
          const e = this.hotEdges.get(ek);
          if (e) out.set(ek, e);
        }
      }
      const dstKeys = this.edgesByDst.get(id);
      if (dstKeys) {
        for (const ek of dstKeys) {
          const e = this.hotEdges.get(ek);
          if (e) out.set(ek, e);
        }
      }
    }
    return Array.from(out.values());
  }

  getHashtagsMapForEventIds(ids: string[]): Map<string, string[]> {
    const map = new Map<string, string[]>();
    for (const id of ids) {
      const rec = this.hotEvents.get(id);
      if (rec && rec.hashtags.length > 0) {
        map.set(id, rec.hashtags);
      }
    }
    return map;
  }

  /**
   * Sub-10ms in-memory search over all hot events (no FTS5 needed; handles 1-char JP, symbols, #tags, author names).
   */
  searchEventIdsByTerms(terms: string[], minTs: number, limit = 600): string[] {
    const cleaned = terms.map((t) => t.trim().toLowerCase()).filter(Boolean).slice(0, 6);
    if (cleaned.length === 0) return [];
    const safeLimit = Math.max(1, Math.min(2000, limit));

    const matched: Array<{ id: string; ts: number }> = [];
    for (const [id, rec] of this.hotEvents) {
      if (rec.event.created_at < minTs) continue;
      const prof = this.profiles.get(rec.event.pubkey);
      const authorBlob = prof
        ? `${prof.display_name ?? ''} ${prof.name ?? ''} ${prof.nip05 ?? ''}`.toLowerCase()
        : '';

      let anyHit = false;
      for (const term of cleaned) {
        const isTag = term.startsWith('#') && term.length > 1;
        const bare = isTag ? term.slice(1) : term;
        if (isTag) {
          if (rec.hashtags.includes(bare) || rec.lowerContent.includes(term)) {
            anyHit = true;
            break;
          }
        } else {
          if (
            rec.lowerContent.includes(term) ||
            rec.hashtags.includes(bare) ||
            (authorBlob.length > 0 && authorBlob.includes(term))
          ) {
            anyHit = true;
            break;
          }
        }
      }
      if (anyHit) {
        matched.push({ id, ts: rec.event.created_at });
      }
    }

    matched.sort((a, b) => b.ts - a.ts);
    return matched.slice(0, safeLimit).map((m) => m.id);
  }

  // ---- Profiles & Missing Cache ----

  upsertProfiles(list: StoredProfile[]): number {
    let changed = 0;
    for (const p of list) {
      const prev = this.profiles.get(p.pubkey);
      const merged: StoredProfile = prev
        ? {
            pubkey: p.pubkey,
            name: p.name ?? prev.name,
            display_name: p.display_name ?? prev.display_name,
            picture: p.picture ?? prev.picture,
            nip05: p.nip05 ?? prev.nip05,
            updated_at: Math.max(prev.updated_at, p.updated_at),
          }
        : { ...p };
      if (prev) this.profiles.delete(p.pubkey);
      this.profiles.set(p.pubkey, merged);
      changed += 1;
      if (this.profiles.size > this.maxProfiles) {
        const oldest = this.profiles.keys().next().value;
        if (oldest !== undefined) this.profiles.delete(oldest);
      }
    }
    return changed;
  }

  getProfilesByPubkeys(pubkeys: string[]): StoredProfile[] {
    const out: StoredProfile[] = [];
    const seen = new Set<string>();
    for (const pk of pubkeys) {
      if (seen.has(pk)) continue;
      seen.add(pk);
      const p = this.profiles.get(pk);
      if (p) out.push(p);
    }
    return out;
  }

  getStaleOrMissingProfilePubkeys(pubkeys: string[], nowSec: number, ttlSec: number): string[] {
    const cutoff = nowSec - ttlSec;
    const needed: string[] = [];
    const seen = new Set<string>();
    for (const pk of pubkeys) {
      if (seen.has(pk)) continue;
      seen.add(pk);
      const p = this.profiles.get(pk);
      if (!p || p.updated_at < cutoff) needed.push(pk);
    }
    return needed;
  }

  filterUncachedMissingIds(eventIds: string[], nowSec: number, ttlSec: number): string[] {
    const cutoff = nowSec - ttlSec;
    const out: string[] = [];
    const seen = new Set<string>();
    for (const id of eventIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (this.hotEvents.has(id)) continue;
      const checkedAt = this.missingCache.get(id);
      if (checkedAt !== undefined && checkedAt >= cutoff) continue;
      out.push(id);
    }
    return out;
  }

  markMissingChecked(eventIds: string[], nowSec: number): void {
    for (const id of eventIds) {
      if (this.missingCache.has(id)) this.missingCache.delete(id);
      this.missingCache.set(id, nowSec);
      if (this.missingCache.size > this.maxMissingCache) {
        const oldest = this.missingCache.keys().next().value;
        if (oldest !== undefined) this.missingCache.delete(oldest);
      }
    }
  }

  // ---- Telemetry Summary ----

  getSummary(nowSec: number): StoreSummary {
    let streamEvents = 0;
    let backfillEvents = 0;
    let pinnedEvents = 0;
    const hotAuthors = new Set<string>();

    for (const rec of this.hotEvents.values()) {
      if (rec.event.is_backfill === 1) backfillEvents += 1;
      else streamEvents += 1;
      if (rec.pinned) pinnedEvents += 1;
      hotAuthors.add(rec.event.pubkey);
    }

    const sumWindow = (sinceTs: number): StatWindowSummary => {
      const acc: StatWindowSummary = {
        totalReceived: 0,
        machineDropped: 0,
        isolatedCount: 0,
        unlinkedHeld: 0,
        promotedCount: 0,
        replyCount: 0,
        quoteCount: 0,
        duplicateSkipped: 0,
        oversizedDropped: 0,
      };
      for (const [ts, b] of this.ingestStats) {
        if (ts < sinceTs) continue;
        acc.totalReceived += b.total_received;
        acc.machineDropped += b.machine_dropped;
        acc.isolatedCount += b.isolated_count;
        acc.unlinkedHeld += b.unlinked_held;
        acc.promotedCount += b.promoted_count;
        acc.replyCount += b.reply_count;
        acc.quoteCount += b.quote_count;
        acc.duplicateSkipped += b.duplicate_skipped;
        acc.oversizedDropped += b.oversized_dropped;
      }
      return acc;
    };

    const recent30m = sumWindow(nowSec - 1800);
    return {
      hotEvents: this.hotEvents.size,
      streamEvents,
      backfillEvents,
      pinnedEvents,
      hotEventsCap: this.maxHotEvents,
      totalEdges: this.hotEdges.size,
      dailyPairCount: this.totalDailyPairs,
      streamAuthors: hotAuthors.size,
      graphAuthors: this.authorMetrics.size,
      totalProfiles: this.profiles.size,
      streamEarliestTs: this.streamEarliestTs,
      streamLatestTs: this.streamLatestTs,
      recent30mReceived: recent30m.totalReceived,
      recent1h: sumWindow(nowSec - 3600),
      recent24h: sumWindow(nowSec - 24 * 3600),
    };
  }
}
