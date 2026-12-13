import {
  RELAY_PAGE_LIMIT,
  RELAY_POLITE_DELAY_MS,
  type RelayConfig,
} from '../src/config/relays';
import { extractReferences, isHex64 } from '../src/core/references';
import {
  computeCleanLength,
  detectLanguage,
  isMachinePayload,
  isValidTimestamp,
} from '../src/core/sanitize';
import type {
  RawNostrEvent,
  RelayCursor,
  StoredEdge,
  StoredEvent,
  StoredHashtag,
} from '../src/core/types';
import type { EventRepository, PruneResult, StatDelta } from './db/repository';
import type { NostrFilter, RelayConnection, ServerRelaySnapshot } from './relay/relayConnection';
import { RelayPool, type ServiceHealth } from './relay/relayPool';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const FLUSH_INTERVAL_MS = 5_000;
const FLUSH_BATCH_THRESHOLD = 1_000;
const PRUNE_INTERVAL_MS = 3600 * 1000;
const MAX_KNOWN_AUTHORS = 250_000;
const MAX_SEEN_EVENT_IDS = 150_000;
export const MAX_EVENT_CONTENT_CHARS = 8_192;
export const MAX_EVENT_HASHTAGS = 10;

export interface ServerIngestorStatus {
  running: boolean;
  bootstrapping: boolean;
  retentionDays: number;
  isolatedBufferCount: number;
  isolatedBufferCapacity: number;
  promotedFromIsolatedCount: number;
  ingestSeq: number;
  lastFlushAt: number | null;
  lastPruneAt: number | null;
  lastPruneResult: PruneResult | null;
  relays: ServerRelaySnapshot[];
}

export class ServerIngestor {
  private readonly repo: EventRepository;
  private readonly configs: RelayConfig[];
  private readonly retentionDays: number;
  private readonly retentionSec: number;
  private readonly isolatedRingSize: number;
  private readonly pool: RelayPool;

  private readonly liveFilters = new Map<string, NostrFilter>();
  private readonly relayNewestTs = new Map<string, number>();
  private readonly relayOldestTs = new Map<string, number>();
  private readonly relayFetchedCount = new Map<string, number>();
  private readonly dirtyCursorRelays = new Set<string>();

  /** Bounded insertion-order map holding isolated posts in memory until referenced */
  private readonly isolatedRing = new Map<string, StoredEvent>();
  /** Bounded lookup map of eventId -> pubkey for fast dst_pubkey resolution */
  private readonly knownEventAuthors = new Map<string, string>();
  /** Bounded insertion-order set to deduplicate cross-relay redeliveries before touching SQLite */
  private readonly seenEventIds = new Set<string>();

  private pendingEvents: StoredEvent[] = [];
  private pendingEdges: StoredEdge[] = [];
  private pendingHashtags: StoredHashtag[] = [];
  private pendingStats: StatDelta[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;

  private running = false;
  private bootstrapping = false;
  private promotedFromIsolatedCount = 0;
  private ingestSeq = 0;
  private lastFlushAt: number | null = null;
  private lastPruneAt: number | null = null;
  private lastPruneResult: PruneResult | null = null;

  constructor(options: {
    repo: EventRepository;
    relays: RelayConfig[];
    retentionDays: number;
    isolatedRingSize: number;
    pool?: RelayPool;
  }) {
    this.repo = options.repo;
    this.configs = options.relays.map((r) => ({ ...r }));
    this.retentionDays = options.retentionDays;
    this.retentionSec = options.retentionDays * 86400;
    this.isolatedRingSize = options.isolatedRingSize;
    this.pool = options.pool ?? new RelayPool({ relays: this.configs });
  }

  getIngestSeq(): number {
    return this.ingestSeq;
  }

  getRelayPool(): RelayPool {
    return this.pool;
  }

  getOpenConnections(): RelayConnection[] {
    return this.pool.getOpenConnections();
  }

  computeHealth(uptimeSec: number, recent30mReceived: number): ServiceHealth {
    return this.pool.computeHealth(uptimeSec, recent30mReceived);
  }

  getStatus(): ServerIngestorStatus {
    return {
      running: this.running,
      bootstrapping: this.bootstrapping,
      retentionDays: this.retentionDays,
      isolatedBufferCount: this.isolatedRing.size,
      isolatedBufferCapacity: this.isolatedRingSize,
      promotedFromIsolatedCount: this.promotedFromIsolatedCount,
      ingestSeq: this.ingestSeq,
      lastFlushAt: this.lastFlushAt,
      lastPruneAt: this.lastPruneAt,
      lastPruneResult: this.lastPruneResult,
      relays: this.pool.getSnapshots(),
    };
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    // 1. Hydrate recent eventId -> pubkey lookup and dedup set from SQLite
    const recentAuthors = this.repo.loadRecentEventAuthors(MAX_KNOWN_AUTHORS);
    for (const [id, pubkey] of recentAuthors) {
      this.knownEventAuthors.set(id, pubkey);
      if (this.seenEventIds.size < MAX_SEEN_EVENT_IDS) {
        this.seenEventIds.add(id);
      }
    }

    // 2. Load saved relay cursors
    const enabledRelays = this.configs.filter((r) => r.enabled);
    for (const cfg of enabledRelays) {
      const existingCursor = this.repo.getRelayCursor(cfg.url);
      if (existingCursor) {
        if (existingCursor.newest_ts !== null) {
          this.relayNewestTs.set(cfg.url, existingCursor.newest_ts);
        }
        if (existingCursor.oldest_ts !== null) {
          this.relayOldestTs.set(cfg.url, existingCursor.oldest_ts);
        }
        this.relayFetchedCount.set(cfg.url, existingCursor.total_fetched);
      }
    }

    // 3. Run 14-day retention prune on startup and hourly thereafter
    this.runPrune();
    this.pruneTimer = setInterval(() => {
      this.runPrune();
    }, PRUNE_INTERVAL_MS);

    // 4. Start RelayPool (FSM connections + all-states watchdog)
    this.pool.start();

    // 5. Bootstrap recent history / gap catch-up in background while registering persistent live subscriptions
    this.bootstrapping = true;
    void Promise.all(enabledRelays.map((cfg) => this.bootstrapAndSubscribe(cfg))).finally(() => {
      this.bootstrapping = false;
    });
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;

    if (this.pruneTimer !== null) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    this.pool.stop();
    this.liveFilters.clear();

    // Flush all remaining buffered events, edges, stats, and dirty relay cursors before DB close
    this.flushNow();
  }

  private async bootstrapAndSubscribe(cfg: RelayConfig): Promise<void> {
    const conn = this.pool.getConnection(cfg.url);
    if (!conn) return;

    const opened = await conn.waitUntilOpen(10_000);
    if (!this.running) return;

    const nowSec = Math.floor(Date.now() / 1000);
    const minValidTs = nowSec - this.retentionSec;
    const prevNewest = this.relayNewestTs.get(cfg.url) ?? null;

    if (opened && cfg.initialPages > 0) {
      let until: number | undefined = nowSec;
      const since =
        prevNewest !== null ? Math.max(prevNewest - 60, minValidTs) : minValidTs;

      for (let page = 0; page < cfg.initialPages; page++) {
        if (!this.running) return;
        const filter: NostrFilter = {
          kinds: [1],
          limit: RELAY_PAGE_LIMIT,
          since,
          ...(until !== undefined ? { until } : {}),
        };
        const batch = await conn.fetchOnce(filter, 8000);
        if (!this.running || batch.length === 0) break;

        let minTs = Number.POSITIVE_INFINITY;
        for (const ev of batch) {
          this.ingestRawEvent(ev, cfg.url);
          if (ev.created_at < minTs) minTs = ev.created_at;
        }

        if (!Number.isFinite(minTs) || minTs <= since || batch.length < 50) {
          break;
        }
        until = minTs - 1;
        await sleep(RELAY_POLITE_DELAY_MS);
      }
      this.flushNow();
    }

    if (!this.running) return;

    // Persistent live subscription: starts from last known cursor (clamped to retention window) so even slow-opening relays catch gaps.
    const latestKnown = this.relayNewestTs.get(cfg.url);
    const liveSince =
      latestKnown !== null && latestKnown !== undefined
        ? Math.max(latestKnown - 60, minValidTs)
        : Math.max(Math.floor(Date.now() / 1000) - 300, minValidTs);

    const liveFilter: NostrFilter = {
      kinds: [1],
      since: liveSince,
    };
    this.liveFilters.set(cfg.url, liveFilter);

    conn.subscribe('live', liveFilter, (ev) => {
      this.ingestRawEvent(ev, cfg.url);
    });
  }

  /**
   * Normalize and route a single raw kind:1 event under v2 pure-math + storage-hygiene policy:
   * - Enforce [now - 14d, now + 300s] time gate and lowercase hex IDs
   * - Deduplicate cross-relay redeliveries in memory before touching SQLite
   * - Drop non-human machine payloads and oversized (>8192 char) payloads; cap hashtags at 10
   * - Keep isolated posts in memory ring buffer and promote to SQLite immediately when referenced
   */
  ingestRawEvent(ev: RawNostrEvent, relayUrl: string): void {
    if (!ev || ev.kind !== 1) return;
    if (!isHex64(ev.id) || !isHex64(ev.pubkey)) return;
    if (typeof ev.content !== 'string' || !Array.isArray(ev.tags)) return;

    const nowSec = Math.floor(Date.now() / 1000);
    if (!isValidTimestamp(ev.created_at, nowSec, this.retentionSec)) return;

    const id = ev.id.toLowerCase();
    const pubkey = ev.pubkey.toLowerCase();

    // Update relay cursor tracking and mark this relay dirty for the next batched flush
    const prevNew = this.relayNewestTs.get(relayUrl);
    if (prevNew === undefined || ev.created_at > prevNew) {
      this.relayNewestTs.set(relayUrl, ev.created_at);
      const liveFilter = this.liveFilters.get(relayUrl);
      if (liveFilter) {
        liveFilter.since = Math.max(liveFilter.since ?? 0, ev.created_at - 30);
      }
    }
    const prevOld = this.relayOldestTs.get(relayUrl);
    if (prevOld === undefined || ev.created_at < prevOld) {
      this.relayOldestTs.set(relayUrl, ev.created_at);
    }
    this.relayFetchedCount.set(relayUrl, (this.relayFetchedCount.get(relayUrl) ?? 0) + 1);
    this.dirtyCursorRelays.add(relayUrl);

    const bucketTs = Math.floor(nowSec / 300) * 300;

    // Fast in-memory deduplication across relays (avoids redundant SQLite UPDATEs & double-counted stats)
    if (this.seenEventIds.has(id)) {
      const ringItem = this.isolatedRing.get(id);
      if (ringItem && !ringItem.relays.includes(relayUrl)) {
        ringItem.relays.push(relayUrl);
      }
      this.pendingStats.push({
        bucket_ts: bucketTs,
        total_received: 0,
        machine_dropped: 0,
        isolated_count: 0,
        reply_count: 0,
        quote_count: 0,
        duplicate_skipped: 1,
      });
      this.scheduleFlush();
      return;
    }
    this.rememberSeenEvent(id);

    // Physical size cap: protect SQLite and FTS5 trigram from huge non-conversational dumps
    if (ev.content.length > MAX_EVENT_CONTENT_CHARS) {
      this.pendingStats.push({
        bucket_ts: bucketTs,
        total_received: 1,
        machine_dropped: 0,
        isolated_count: 0,
        reply_count: 0,
        quote_count: 0,
        oversized_dropped: 1,
      });
      this.scheduleFlush();
      return;
    }

    // Protocol hygiene: drop only non-human machine payloads
    if (isMachinePayload(ev.content)) {
      this.pendingStats.push({
        bucket_ts: bucketTs,
        total_received: 1,
        machine_dropped: 1,
        isolated_count: 0,
        reply_count: 0,
        quote_count: 0,
      });
      this.scheduleFlush();
      return;
    }

    this.rememberAuthor(id, pubkey);

    const normalizedRaw: RawNostrEvent = {
      ...ev,
      id,
      pubkey,
    };
    const extracted = extractReferences(normalizedRaw, this.knownEventAuthors);
    for (const edge of extracted.edges) {
      if (!edge.dst_pubkey) {
        const resolved = this.lookupAuthor(edge.dst_event_id);
        if (resolved) {
          edge.dst_pubkey = resolved;
        }
      }
    }
    const isIsolated: 0 | 1 = extracted.edges.length === 0 ? 1 : 0;

    const storedEvent: StoredEvent = {
      id,
      pubkey,
      created_at: ev.created_at,
      content: ev.content,
      clean_len: computeCleanLength(ev.content),
      lang: detectLanguage(ev.content),
      is_isolated: isIsolated,
      has_reply: extracted.hasReply ? 1 : 0,
      has_quote: extracted.hasQuote ? 1 : 0,
      relays: [relayUrl],
      is_backfill: 0,
      ingested_at: nowSec,
    };

    this.pendingStats.push({
      bucket_ts: bucketTs,
      total_received: 1,
      machine_dropped: 0,
      isolated_count: isIsolated,
      reply_count: extracted.hasReply ? 1 : 0,
      quote_count: extracted.hasQuote ? 1 : 0,
    });

    if (isIsolated === 1) {
      this.putIsolatedRing(storedEvent);
      this.scheduleFlush();
      return;
    }

    // Promote any referenced parent still held in the isolated ring buffer
    for (const edge of extracted.edges) {
      const parent = this.isolatedRing.get(edge.dst_event_id);
      if (parent) {
        this.isolatedRing.delete(edge.dst_event_id);
        this.promotedFromIsolatedCount += 1;
        this.pendingEvents.push({
          ...parent,
          is_isolated: 0,
        });
      }
    }

    this.pendingEvents.push(storedEvent);
    for (const edge of extracted.edges) {
      this.pendingEdges.push(edge);
    }
    for (const tag of extracted.hashtags.slice(0, MAX_EVENT_HASHTAGS)) {
      this.pendingHashtags.push(tag);
    }

    if (this.pendingEvents.length + this.pendingEdges.length >= FLUSH_BATCH_THRESHOLD) {
      this.flushNow();
    } else {
      this.scheduleFlush();
    }
  }

  private lookupAuthor(eventId: string): string | null {
    const cached = this.knownEventAuthors.get(eventId);
    if (cached) return cached;
    const inRing = this.isolatedRing.get(eventId);
    if (inRing) return inRing.pubkey;
    const inDb = this.repo.getEventAuthor(eventId);
    if (inDb) {
      this.rememberAuthor(eventId, inDb);
    }
    return inDb;
  }

  private rememberAuthor(eventId: string, pubkey: string): void {
    if (this.knownEventAuthors.has(eventId)) return;
    this.knownEventAuthors.set(eventId, pubkey);
    if (this.knownEventAuthors.size > MAX_KNOWN_AUTHORS) {
      const oldestKey = this.knownEventAuthors.keys().next().value;
      if (oldestKey !== undefined) {
        this.knownEventAuthors.delete(oldestKey);
      }
    }
  }

  private rememberSeenEvent(eventId: string): void {
    this.seenEventIds.add(eventId);
    if (this.seenEventIds.size > MAX_SEEN_EVENT_IDS) {
      const oldestKey = this.seenEventIds.values().next().value;
      if (oldestKey !== undefined) {
        this.seenEventIds.delete(oldestKey);
      }
    }
  }

  private putIsolatedRing(ev: StoredEvent): void {
    const existing = this.isolatedRing.get(ev.id);
    if (existing) {
      const merged = new Set([...existing.relays, ...ev.relays]);
      existing.relays = Array.from(merged);
      this.isolatedRing.delete(ev.id);
      this.isolatedRing.set(ev.id, existing);
      return;
    }
    this.isolatedRing.set(ev.id, ev);
    if (this.isolatedRing.size > this.isolatedRingSize) {
      const oldestKey = this.isolatedRing.keys().next().value;
      if (oldestKey !== undefined) {
        this.isolatedRing.delete(oldestKey);
      }
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushNow();
    }, FLUSH_INTERVAL_MS);
  }

  flushNow(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    const events = this.pendingEvents.splice(0, this.pendingEvents.length);
    const edges = this.pendingEdges.splice(0, this.pendingEdges.length);
    const hashtags = this.pendingHashtags.splice(0, this.pendingHashtags.length);
    const stats = this.pendingStats.splice(0, this.pendingStats.length);

    const nowSec = Math.floor(Date.now() / 1000);
    const dirtyCursors: RelayCursor[] = [];
    for (const url of this.dirtyCursorRelays) {
      const fetched = this.relayFetchedCount.get(url);
      if (fetched !== undefined && fetched > 0) {
        dirtyCursors.push({
          relay_url: url,
          newest_ts: this.relayNewestTs.get(url) ?? null,
          oldest_ts: this.relayOldestTs.get(url) ?? null,
          total_fetched: fetched,
          updated_at: nowSec,
        });
      }
    }
    this.dirtyCursorRelays.clear();

    if (
      events.length > 0 ||
      edges.length > 0 ||
      hashtags.length > 0 ||
      stats.length > 0 ||
      dirtyCursors.length > 0
    ) {
      try {
        const res = this.repo.upsertNormalizedBatch(
          events,
          edges,
          hashtags,
          stats,
          dirtyCursors,
        );
        this.lastFlushAt = nowSec;
        if (res.newEvents > 0 || res.newEdges > 0 || res.patchedEdgeTargets > 0) {
          this.ingestSeq += 1;
        }
      } catch (err) {
        console.error('[ingestor] Failed to flush batch to SQLite:', err);
      }
    }
  }

  private runPrune(): void {
    const nowSec = Math.floor(Date.now() / 1000);
    try {
      const result = this.repo.pruneExpired(nowSec, this.retentionDays);
      this.lastPruneAt = nowSec;
      this.lastPruneResult = result;
      if (result.prunedEvents > 0 || result.prunedEdges > 0) {
        this.ingestSeq += 1;
        console.log(
          `[pruner] Pruned >${this.retentionDays}d data: events=${result.prunedEvents}, edges=${result.prunedEdges}, hashtags=${result.prunedHashtags}`,
        );
      }
    } catch (err) {
      console.error('[pruner] Failed to prune expired records:', err);
    }
  }
}
