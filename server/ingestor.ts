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
import { RelayClient, type NostrFilter, type RelayStatusSnapshot } from '../src/nostr/relayClient';
import type { EventRepository, PruneResult, StatDelta } from './db/repository';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const FLUSH_INTERVAL_MS = 500;
const FLUSH_BATCH_THRESHOLD = 500;
const PRUNE_INTERVAL_MS = 3600 * 1000;
const WATCHDOG_INTERVAL_MS = 60_000;
const SILENT_TIMEOUT_GLOBAL_MS = 5 * 60_000;
const SILENT_TIMEOUT_JP_MS = 15 * 60_000;
const MAX_KNOWN_AUTHORS = 250_000;

export interface ServerIngestorStatus {
  running: boolean;
  bootstrapping: boolean;
  retentionDays: number;
  isolatedBufferCount: number;
  isolatedBufferCapacity: number;
  promotedFromIsolatedCount: number;
  lastFlushAt: number | null;
  lastPruneAt: number | null;
  lastPruneResult: PruneResult | null;
  relays: Array<Pick<RelayConfig, 'url' | 'label' | 'region' | 'enabled'> & RelayStatusSnapshot>;
}

export class ServerIngestor {
  private readonly repo: EventRepository;
  private readonly configs: RelayConfig[];
  private readonly retentionDays: number;
  private readonly retentionSec: number;
  private readonly isolatedRingSize: number;

  private readonly clients = new Map<string, RelayClient>();
  private readonly liveFilters = new Map<string, NostrFilter>();
  private readonly relayNewestTs = new Map<string, number>();
  private readonly relayOldestTs = new Map<string, number>();
  private readonly relayFetchedCount = new Map<string, number>();

  /** Bounded insertion-order map holding isolated posts in memory until referenced */
  private readonly isolatedRing = new Map<string, StoredEvent>();
  /** Bounded lookup map of eventId -> pubkey for fast dst_pubkey resolution */
  private readonly knownEventAuthors = new Map<string, string>();

  private pendingEvents: StoredEvent[] = [];
  private pendingEdges: StoredEdge[] = [];
  private pendingHashtags: StoredHashtag[] = [];
  private pendingStats: StatDelta[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;

  private running = false;
  private bootstrapping = false;
  private promotedFromIsolatedCount = 0;
  private lastFlushAt: number | null = null;
  private lastPruneAt: number | null = null;
  private lastPruneResult: PruneResult | null = null;

  constructor(options: {
    repo: EventRepository;
    relays: RelayConfig[];
    retentionDays: number;
    isolatedRingSize: number;
  }) {
    this.repo = options.repo;
    this.configs = options.relays.map((r) => ({ ...r }));
    this.retentionDays = options.retentionDays;
    this.retentionSec = options.retentionDays * 86400;
    this.isolatedRingSize = options.isolatedRingSize;
  }

  getClients(): RelayClient[] {
    return Array.from(this.clients.values());
  }

  getStatus(): ServerIngestorStatus {
    return {
      running: this.running,
      bootstrapping: this.bootstrapping,
      retentionDays: this.retentionDays,
      isolatedBufferCount: this.isolatedRing.size,
      isolatedBufferCapacity: this.isolatedRingSize,
      promotedFromIsolatedCount: this.promotedFromIsolatedCount,
      lastFlushAt: this.lastFlushAt,
      lastPruneAt: this.lastPruneAt,
      lastPruneResult: this.lastPruneResult,
      relays: this.configs.map((cfg) => {
        const client = this.clients.get(cfg.url);
        const snap: RelayStatusSnapshot = client
          ? client.getStatus()
          : {
              url: cfg.url,
              state: 'idle',
              receivedCount: 0,
              lastError: null,
              lastMessageAt: null,
            };
        return {
          label: cfg.label,
          region: cfg.region,
          enabled: cfg.enabled,
          ...snap,
        };
      }),
    };
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    // 1. Hydrate recent eventId -> pubkey lookup from SQLite
    const recentAuthors = this.repo.loadRecentEventAuthors(MAX_KNOWN_AUTHORS);
    for (const [id, pubkey] of recentAuthors) {
      this.knownEventAuthors.set(id, pubkey);
    }

    // 2. Run 14-day retention prune on startup and hourly thereafter
    this.runPrune();
    this.pruneTimer = setInterval(() => {
      this.runPrune();
    }, PRUNE_INTERVAL_MS);

    // 3. Connect all enabled relays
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
      const client = new RelayClient(cfg.url);
      this.clients.set(cfg.url, client);
      client.connect();
    }

    // 4. Bootstrap recent history / gap catch-up in background while starting live stream
    this.bootstrapping = true;
    void Promise.all(enabledRelays.map((cfg) => this.bootstrapAndSubscribe(cfg))).finally(() => {
      this.bootstrapping = false;
    });

    // 5. Watchdog to recycle half-open / silently stalled relay connections
    this.watchdogTimer = setInterval(() => {
      this.checkSilentRelays();
    }, WATCHDOG_INTERVAL_MS);
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;

    if (this.watchdogTimer !== null) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.pruneTimer !== null) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    for (const client of this.clients.values()) {
      client.disconnect();
    }
    this.clients.clear();
    this.liveFilters.clear();

    // Flush all remaining buffered events, edges, stats, and relay cursors before DB close
    this.flushNow();
  }

  private async bootstrapAndSubscribe(cfg: RelayConfig): Promise<void> {
    const client = this.clients.get(cfg.url);
    if (!client) return;

    const opened = await client.waitUntilOpen(10_000);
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
        const batch = await client.fetchOnce(filter, 8000);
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

    // Start persistent live subscription; filter.since advances as new events arrive so reconnects stay polite.
    const liveSince = Math.max(
      (this.relayNewestTs.get(cfg.url) ?? Math.floor(Date.now() / 1000)) - 30,
      Math.floor(Date.now() / 1000) - 300,
    );
    const liveFilter: NostrFilter = {
      kinds: [1],
      since: liveSince,
    };
    this.liveFilters.set(cfg.url, liveFilter);

    client.subscribe('live', liveFilter, (ev) => {
      this.ingestRawEvent(ev, cfg.url);
    });
  }

  /**
   * Normalize and route a single raw kind:1 event under the 14-day pure-math ingest policy:
   * - Enforce [now - 14d, now + 300s] time gate
   * - Drop only non-human machine payloads (JSON / 40+ Base64/Hex); keep human spam/bursts for math engine
   * - Hold isolated posts in memory ring buffer and promote to SQLite immediately when referenced
   */
  ingestRawEvent(ev: RawNostrEvent, relayUrl: string): void {
    if (!ev || ev.kind !== 1) return;
    if (!isHex64(ev.id) || !isHex64(ev.pubkey)) return;
    if (typeof ev.content !== 'string' || !Array.isArray(ev.tags)) return;

    const nowSec = Math.floor(Date.now() / 1000);
    if (!isValidTimestamp(ev.created_at, nowSec, this.retentionSec)) return;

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
    this.relayFetchedCount.set(relayUrl, (this.relayFetchedCount.get(relayUrl) ?? 0) + 1);

    const bucketTs = Math.floor(nowSec / 300) * 300;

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

    this.rememberAuthor(ev.id, ev.pubkey);

    const extracted = extractReferences(ev, this.knownEventAuthors);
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
      id: ev.id,
      pubkey: ev.pubkey,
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
      // Keep isolated posts in bounded memory ring buffer to spare SQLite & SSD writes
      this.putIsolatedRing(storedEvent);
      this.scheduleFlush();
      return;
    }

    // If this event references a parent still in the isolated ring buffer, promote that parent to SQLite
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
    for (const tag of extracted.hashtags) {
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

  private putIsolatedRing(ev: StoredEvent): void {
    const existing = this.isolatedRing.get(ev.id);
    if (existing) {
      const merged = new Set([...existing.relays, ...ev.relays]);
      existing.relays = Array.from(merged);
      // Refresh recency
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

    if (events.length > 0 || edges.length > 0 || hashtags.length > 0 || stats.length > 0) {
      try {
        this.repo.upsertNormalizedBatch(events, edges, hashtags, stats);
        this.lastFlushAt = Math.floor(Date.now() / 1000);
      } catch (err) {
        console.error('[ingestor] Failed to flush batch to SQLite:', err);
      }
    }

    const nowSec = Math.floor(Date.now() / 1000);
    for (const cfg of this.configs) {
      const fetched = this.relayFetchedCount.get(cfg.url);
      if (fetched !== undefined && fetched > 0) {
        try {
          this.repo.upsertRelayCursor({
            relay_url: cfg.url,
            newest_ts: this.relayNewestTs.get(cfg.url) ?? null,
            oldest_ts: this.relayOldestTs.get(cfg.url) ?? null,
            total_fetched: fetched,
            updated_at: nowSec,
          });
        } catch (err) {
          console.error('[ingestor] Failed to persist relay cursor:', err);
        }
      }
    }
  }

  private checkSilentRelays(): void {
    if (!this.running || this.bootstrapping) return;
    const nowMs = Date.now();
    for (const cfg of this.configs) {
      if (!cfg.enabled) continue;
      const client = this.clients.get(cfg.url);
      if (!client) continue;
      const status = client.getStatus();
      if (status.state !== 'open' || status.lastMessageAt === null) continue;
      const limitMs = cfg.region === 'jp' ? SILENT_TIMEOUT_JP_MS : SILENT_TIMEOUT_GLOBAL_MS;
      if (nowMs - status.lastMessageAt > limitMs) {
        console.warn(
          `[watchdog] Relay ${cfg.label} silent for ${Math.round((nowMs - status.lastMessageAt) / 1000)}s; reconnecting...`,
        );
        client.forceReconnect();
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
        console.log(
          `[pruner] Pruned >${this.retentionDays}d data: events=${result.prunedEvents}, edges=${result.prunedEdges}, hashtags=${result.prunedHashtags}`,
        );
      }
    } catch (err) {
      console.error('[pruner] Failed to prune expired records:', err);
    }
  }
}
