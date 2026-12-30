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
  StoredEdge,
  StoredEvent,
  StoredHashtag,
} from '../src/core/types';
import type { NostrFilter, RelayConnection } from './relay/relayConnection';
import {
  RelayPool,
  type ServerRelayWithEcologySnapshot,
  type ServiceHealth,
} from './relay/relayPool';
import type { MemoryStore, PruneResult } from './store/memoryStore';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const PRUNE_INTERVAL_MS = 3600 * 1000;
const MAX_KNOWN_AUTHORS = 100_000;
const MAX_SEEN_EVENT_IDS = 100_000;
const DEFAULT_UNLINKED_RING_SIZE = 10_000;
const COLD_START_HOT_THRESHOLD = 1_500;
export const MAX_EVENT_CONTENT_CHARS = 8_192;
export const MAX_EVENT_HASHTAGS = 10;

interface HeldUnlinkedEntry {
  event: StoredEvent;
  edges: StoredEdge[];
  hashtags: StoredHashtag[];
}

export interface ServerIngestorStatus {
  running: boolean;
  bootstrapping: boolean;
  retentionDays: number;
  isolatedBufferCount: number;
  isolatedBufferCapacity: number;
  unlinkedBufferCount: number;
  unlinkedBufferCapacity: number;
  promotedFromIsolatedCount: number;
  promotedFromUnlinkedCount: number;
  lastPruneAt: number | null;
  lastPruneResult: PruneResult | null;
  relays: ServerRelayWithEcologySnapshot[];
}

export class ServerIngestor {
  private readonly store: MemoryStore;
  private readonly configs: RelayConfig[];
  private readonly retentionDays: number;
  private readonly retentionSec: number;
  private readonly isolatedRingSize: number;
  private readonly unlinkedRingSize: number;
  private readonly pool: RelayPool;

  private readonly liveFilters = new Map<string, NostrFilter>();
  private readonly relayNewestTs = new Map<string, number>();
  private readonly relayOldestTs = new Map<string, number>();
  private readonly relayFetchedCount = new Map<string, number>();

  /** Stage 1a: Bounded ring holding isolated (no e/q tag) posts until referenced */
  private readonly isolatedRing = new Map<string, StoredEvent>();
  /** Stage 1b: Bounded ring holding unlinked one-way (unknown parent, non-core) posts until referenced */
  private readonly unlinkedRing = new Map<string, HeldUnlinkedEntry>();
  /** Bounded lookup map of eventId -> pubkey for fast dst_pubkey resolution */
  private readonly knownEventAuthors = new Map<string, string>();
  /** Bounded insertion-order set to deduplicate cross-relay redeliveries */
  private readonly seenEventIds = new Set<string>();

  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private bootstrapping = false;
  private promotedFromIsolatedCount = 0;
  private promotedFromUnlinkedCount = 0;
  private lastPruneAt: number | null = null;
  private lastPruneResult: PruneResult | null = null;

  constructor(options: {
    store: MemoryStore;
    relays: RelayConfig[];
    retentionDays: number;
    isolatedRingSize?: number;
    unlinkedRingSize?: number;
    pool?: RelayPool;
  }) {
    this.store = options.store;
    this.configs = options.relays.map((r) => ({ ...r }));
    this.retentionDays = options.retentionDays;
    this.retentionSec = options.retentionDays * 86400;
    this.isolatedRingSize = options.isolatedRingSize ?? 20_000;
    this.unlinkedRingSize = options.unlinkedRingSize ?? DEFAULT_UNLINKED_RING_SIZE;
    this.pool = options.pool ?? new RelayPool({ relays: this.configs });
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
      unlinkedBufferCount: this.unlinkedRing.size,
      unlinkedBufferCapacity: this.unlinkedRingSize,
      promotedFromIsolatedCount: this.promotedFromIsolatedCount,
      promotedFromUnlinkedCount: this.promotedFromUnlinkedCount,
      lastPruneAt: this.lastPruneAt,
      lastPruneResult: this.lastPruneResult,
      relays: this.pool.getSnapshots(),
    };
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    this.pruneTimer = setInterval(() => {
      this.runPrune();
    }, PRUNE_INTERVAL_MS);

    this.pool.start();

    const enabledRelays = this.configs.filter((r) => r.enabled);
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

    this.pool.stop();
    this.liveFilters.clear();
  }

  private async bootstrapAndSubscribe(cfg: RelayConfig): Promise<void> {
    const conn = this.pool.getConnection(cfg.url);
    if (!conn) return;

    const opened = await conn.waitUntilOpen(10_000);
    if (!this.running) return;

    const nowSec = Math.floor(Date.now() / 1000);
    const minValidTs = nowSec - this.retentionSec;

    if (opened && cfg.initialPages > 0) {
      let until: number | undefined = nowSec;
      const since = minValidTs;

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
    }

    if (!this.running) return;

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
   * Layer 1 pure-math + topology admission pipeline (zero-disk):
   * 1. Protocol hygiene (kind:1, hex64, 14d window, dedup LRU, 8KB cap, machine payload drop)
   * 2. Isolated posts (no e/q tags) -> `isolatedRing` (promoted on reference)
   * 3. Unlinked one-way posts (parent unknown AND neither author is Rep>0 core) -> `unlinkedRing`
   *    (promoted on reference; silently evaporates one-way spam without blacklists)
   * 4. Connected / core-linked posts -> promoted directly into bounded `MemoryStore`
   */
  ingestRawEvent(ev: RawNostrEvent, relayUrl: string): void {
    if (!ev || ev.kind !== 1) return;
    if (!isHex64(ev.id) || !isHex64(ev.pubkey)) return;
    if (typeof ev.content !== 'string' || !Array.isArray(ev.tags)) return;

    const nowSec = Math.floor(Date.now() / 1000);
    if (!isValidTimestamp(ev.created_at, nowSec, this.retentionSec)) return;

    const id = ev.id.toLowerCase();
    const pubkey = ev.pubkey.toLowerCase();

    // Update relay cursor tracking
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
    const fetched = (this.relayFetchedCount.get(relayUrl) ?? 0) + 1;
    this.relayFetchedCount.set(relayUrl, fetched);
    this.store.upsertRelayCursor({
      relay_url: relayUrl,
      newest_ts: this.relayNewestTs.get(relayUrl) ?? null,
      oldest_ts: this.relayOldestTs.get(relayUrl) ?? null,
      total_fetched: fetched,
      updated_at: nowSec,
    });

    const bucketTs = Math.floor(nowSec / 300) * 300;

    // Cross-relay deduplication
    if (this.seenEventIds.has(id)) {
      const ringItem = this.isolatedRing.get(id);
      if (ringItem && !ringItem.relays.includes(relayUrl)) {
        ringItem.relays.push(relayUrl);
      }
      this.store.recordStat({
        bucket_ts: bucketTs,
        total_received: 0,
        machine_dropped: 0,
        isolated_count: 0,
        reply_count: 0,
        quote_count: 0,
        duplicate_skipped: 1,
      });
      return;
    }
    this.rememberSeenEvent(id);

    // Physical size cap
    if (ev.content.length > MAX_EVENT_CONTENT_CHARS) {
      this.pool.recordEcologySample(relayUrl, 'noise');
      this.store.recordStat({
        bucket_ts: bucketTs,
        total_received: 1,
        machine_dropped: 0,
        isolated_count: 0,
        reply_count: 0,
        quote_count: 0,
        oversized_dropped: 1,
      });
      return;
    }

    // Machine payload drop
    if (isMachinePayload(ev.content)) {
      this.pool.recordEcologySample(relayUrl, 'noise');
      this.store.recordStat({
        bucket_ts: bucketTs,
        total_received: 1,
        machine_dropped: 1,
        isolated_count: 0,
        reply_count: 0,
        quote_count: 0,
      });
      return;
    }

    this.rememberAuthor(id, pubkey);

    const normalizedRaw: RawNostrEvent = { ...ev, id, pubkey };
    const extracted = extractReferences(normalizedRaw, this.knownEventAuthors);
    for (const edge of extracted.edges) {
      if (!edge.dst_pubkey) {
        const resolved = this.lookupAuthor(edge.dst_event_id);
        if (resolved) edge.dst_pubkey = resolved;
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

    // Stage 1a: Isolated standalone posts -> memory ring (neutral for relay ecology)
    if (isIsolated === 1) {
      this.pool.recordEcologySample(relayUrl, 'neutral');
      this.putIsolatedRing(storedEvent);
      this.store.recordStat({
        bucket_ts: bucketTs,
        total_received: 1,
        machine_dropped: 0,
        isolated_count: 1,
        reply_count: 0,
        quote_count: 0,
      });
      return;
    }

    const cappedHashtags = extracted.hashtags.slice(0, MAX_EVENT_HASHTAGS);

    // Check topology admission: is this event connected to any known event or Rep>0 core author?
    let hasKnownParent = false;
    let touchesCoreAuthor = this.store.isCoreAuthor(pubkey);
    let hasKnownCrossAuthorHint = false;

    for (const edge of extracted.edges) {
      if (
        this.store.hasHotEvent(edge.dst_event_id) ||
        this.isolatedRing.has(edge.dst_event_id) ||
        this.unlinkedRing.has(edge.dst_event_id)
      ) {
        hasKnownParent = true;
      }
      if (edge.dst_pubkey) {
        if (this.store.isCoreAuthor(edge.dst_pubkey)) {
          touchesCoreAuthor = true;
        }
        if (edge.dst_pubkey !== pubkey) {
          hasKnownCrossAuthorHint = true;
        }
      }
    }

    // Cold-start grace: before initial core Rep(v) is populated, admit events that carry a known cross-author dst_pubkey
    const coldStartAdmit =
      this.store.getCoreAuthorCount() === 0 &&
      this.store.getHotEventCount() < COLD_START_HOT_THRESHOLD &&
      hasKnownCrossAuthorHint;

    if (!hasKnownParent && !touchesCoreAuthor && !coldStartAdmit) {
      // Stage 1b: Hold unlinked one-way reference in memory ring (counts as noise for Layer 0 relay ecology)
      this.pool.recordEcologySample(relayUrl, 'noise');
      this.putUnlinkedRing({
        event: storedEvent,
        edges: extracted.edges,
        hashtags: cappedHashtags,
      });
      this.store.recordStat({
        bucket_ts: bucketTs,
        total_received: 1,
        machine_dropped: 0,
        isolated_count: 0,
        unlinked_held: 1,
        reply_count: extracted.hasReply ? 1 : 0,
        quote_count: extracted.hasQuote ? 1 : 0,
      });
      return;
    }

    // Promoted! Pull any referenced parents out of isolatedRing / unlinkedRing first
    for (const edge of extracted.edges) {
      const isoParent = this.isolatedRing.get(edge.dst_event_id);
      if (isoParent) {
        this.isolatedRing.delete(edge.dst_event_id);
        this.promotedFromIsolatedCount += 1;
        this.store.upsertEventWithEdges({ ...isoParent, is_isolated: 0 }, [], []);
      }
      const unlinkedParent = this.unlinkedRing.get(edge.dst_event_id);
      if (unlinkedParent) {
        this.unlinkedRing.delete(edge.dst_event_id);
        this.promotedFromUnlinkedCount += 1;
        this.store.upsertEventWithEdges(
          unlinkedParent.event,
          unlinkedParent.edges,
          unlinkedParent.hashtags,
        );
      }
    }

    this.store.upsertEventWithEdges(storedEvent, extracted.edges, cappedHashtags);
    this.pool.recordEcologySample(relayUrl, 'signal');
    this.store.recordStat({
      bucket_ts: bucketTs,
      total_received: 1,
      machine_dropped: 0,
      isolated_count: 0,
      promoted_count: 1,
      reply_count: extracted.hasReply ? 1 : 0,
      quote_count: extracted.hasQuote ? 1 : 0,
    });
  }

  private lookupAuthor(eventId: string): string | null {
    const cached = this.knownEventAuthors.get(eventId);
    if (cached) return cached;
    const inIso = this.isolatedRing.get(eventId);
    if (inIso) return inIso.pubkey;
    const inUnlinked = this.unlinkedRing.get(eventId);
    if (inUnlinked) return inUnlinked.event.pubkey;
    const inStore = this.store.getEventAuthor(eventId);
    if (inStore) this.rememberAuthor(eventId, inStore);
    return inStore;
  }

  private rememberAuthor(eventId: string, pubkey: string): void {
    if (this.knownEventAuthors.has(eventId)) return;
    this.knownEventAuthors.set(eventId, pubkey);
    if (this.knownEventAuthors.size > MAX_KNOWN_AUTHORS) {
      const oldest = this.knownEventAuthors.keys().next().value;
      if (oldest !== undefined) this.knownEventAuthors.delete(oldest);
    }
  }

  private rememberSeenEvent(eventId: string): void {
    this.seenEventIds.add(eventId);
    if (this.seenEventIds.size > MAX_SEEN_EVENT_IDS) {
      const oldest = this.seenEventIds.values().next().value;
      if (oldest !== undefined) this.seenEventIds.delete(oldest);
    }
  }

  private putIsolatedRing(ev: StoredEvent): void {
    const existing = this.isolatedRing.get(ev.id);
    if (existing) {
      if (!existing.relays.includes(ev.relays[0])) {
        existing.relays.push(...ev.relays);
      }
      this.isolatedRing.delete(ev.id);
      this.isolatedRing.set(ev.id, existing);
      return;
    }
    this.isolatedRing.set(ev.id, ev);
    if (this.isolatedRing.size > this.isolatedRingSize) {
      const oldest = this.isolatedRing.keys().next().value;
      if (oldest !== undefined) this.isolatedRing.delete(oldest);
    }
  }

  private putUnlinkedRing(entry: HeldUnlinkedEntry): void {
    if (this.unlinkedRing.has(entry.event.id)) {
      this.unlinkedRing.delete(entry.event.id);
    }
    this.unlinkedRing.set(entry.event.id, entry);
    if (this.unlinkedRing.size > this.unlinkedRingSize) {
      const oldest = this.unlinkedRing.keys().next().value;
      if (oldest !== undefined) this.unlinkedRing.delete(oldest);
    }
  }

  runPrune(): void {
    const nowSec = Math.floor(Date.now() / 1000);
    const result = this.store.prune(nowSec, this.retentionDays);
    this.lastPruneAt = nowSec;
    this.lastPruneResult = result;
    if (result.prunedHotEvents > 0 || result.prunedDailyPairDays > 0) {
      console.log(
        `[pruner] Pruned in-memory store: hotEvents=${result.prunedHotEvents}, hotEdges=${result.prunedHotEdges}, pairDays=${result.prunedDailyPairDays}, authors=${result.prunedAuthors}`,
      );
    }
  }
}
