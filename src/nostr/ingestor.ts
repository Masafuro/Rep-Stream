import {
  RELAY_PAGE_LIMIT,
  RELAY_POLITE_DELAY_MS,
  type RelayConfig,
  type RelayRegion,
} from '../config/relays';
import { extractReferences, isHex64 } from '../core/references';
import {
  computeCleanLength,
  detectLanguage,
  isMachinePayload,
  isValidTimestamp,
} from '../core/sanitize';
import type {
  RawNostrEvent,
  StoredEdge,
  StoredEvent,
  StoredHashtag,
  StoredProfile,
} from '../core/types';
import { db, pruneDatabase, upsertNormalizedBatch, type StatDelta } from '../storage/db';
import { RelayClient, type RelayStatusSnapshot } from './relayClient';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface IngestorState {
  running: boolean;
  backfilling: boolean;
  statusMessage: string;
  relays: Array<RelayConfig & RelayStatusSnapshot>;
}

const FLUSH_INTERVAL_MS = 450;
const PROFILE_TTL_SEC = 24 * 3600;
const MISSING_CACHE_TTL_SEC = 600;
const NIP50_SEARCH_RELAYS = [
  'wss://relay.nostr.band',
  'wss://search.nos.today',
  'wss://relay.noswhere.com',
];

export class NostrIngestor {
  private configs: RelayConfig[];
  private clients = new Map<string, RelayClient>();
  private running = false;
  private backfilling = false;
  private statusMessage = '待機中';

  // Micro-batch buffers for IndexedDB writes
  private pendingEvents: StoredEvent[] = [];
  private pendingEdges: StoredEdge[] = [];
  private pendingHashtags: StoredHashtag[] = [];
  private pendingStats: StatDelta[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;

  // In-memory author map for fast dst_pubkey resolution during ingest
  private knownEventAuthors = new Map<string, string>();
  private onStateChange?: (state: IngestorState) => void;
  private onDataUpdated?: (addedCount: number) => void;

  constructor(
    configs: RelayConfig[],
    callbacks?: {
      onStateChange?: (state: IngestorState) => void;
      onDataUpdated?: (addedCount: number) => void;
    },
  ) {
    this.configs = configs.map((c) => ({ ...c }));
    this.onStateChange = callbacks?.onStateChange;
    this.onDataUpdated = callbacks?.onDataUpdated;
  }

  getState(): IngestorState {
    return {
      running: this.running,
      backfilling: this.backfilling,
      statusMessage: this.statusMessage,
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
        return { ...cfg, ...snap };
      }),
    };
  }

  private emitState() {
    this.onStateChange?.(this.getState());
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.statusMessage = 'ローカルキャッシュを確認中...';
    this.emitState();

    // Hydrate lightweight eventId -> pubkey lookup from IndexedDB
    const existingEvents = await db.events.toArray();
    for (const ev of existingEvents) {
      this.knownEventAuthors.set(ev.id, ev.pubkey);
    }

    // Run retention pruning on startup and hourly
    await pruneDatabase(Math.floor(Date.now() / 1000));
    if (this.pruneTimer === null) {
      this.pruneTimer = setInterval(() => {
        void pruneDatabase(Math.floor(Date.now() / 1000));
      }, 3600 * 1000);
    }

    // Connect enabled relays
    const enabledRelays = this.configs.filter((c) => c.enabled);
    for (const cfg of enabledRelays) {
      const client = this.ensureClient(cfg.url);
      client.connect();
    }

    // Run initial bootstrap / catch-up across relays in parallel
    await this.bootstrapRelays(enabledRelays);

    // Start live WebSocket subscriptions
    const liveSince = Math.floor(Date.now() / 1000) - 30;
    for (const cfg of enabledRelays) {
      const client = this.clients.get(cfg.url);
      if (!client) continue;
      client.subscribe('live_kind1', { kinds: [1], since: liveSince }, (ev) => {
        this.ingestRawEvent(ev, cfg.url, false);
      });
    }

    this.statusMessage = 'リアルタイム購読中';
    this.emitState();
  }

  stop(): void {
    this.running = false;
    if (this.pruneTimer !== null) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    for (const client of this.clients.values()) {
      client.disconnect();
    }
    this.clients.clear();
    this.statusMessage = '停止中';
    this.emitState();
  }

  async toggleRelay(url: string, enabled: boolean): Promise<void> {
    const cfg = this.configs.find((c) => c.url === url);
    if (!cfg) return;
    cfg.enabled = enabled;
    if (!enabled) {
      this.clients.get(url)?.disconnect();
      this.clients.delete(url);
    } else if (this.running) {
      const client = this.ensureClient(url);
      client.connect();
      await this.bootstrapRelays([cfg]);
      client.subscribe(
        'live_kind1',
        { kinds: [1], since: Math.floor(Date.now() / 1000) - 30 },
        (ev) => this.ingestRawEvent(ev, cfg.url, false),
      );
    }
    this.emitState();
  }

  async addRelay(url: string, region: RelayRegion): Promise<void> {
    const trimmed = url.trim();
    if (!trimmed.startsWith('wss://')) return;
    if (this.configs.some((c) => c.url === trimmed)) return;
    const label = trimmed.replace(/^wss:\/\//, '');
    const cfg: RelayConfig = {
      url: trimmed,
      label,
      region,
      enabled: true,
      initialPages: region === 'jp' ? 3 : 2,
      digPages: region === 'jp' ? 4 : 2,
    };
    this.configs.push(cfg);
    if (this.running) {
      const client = this.ensureClient(cfg.url);
      client.connect();
      await this.bootstrapRelays([cfg]);
      client.subscribe(
        'live_kind1',
        { kinds: [1], since: Math.floor(Date.now() / 1000) - 30 },
        (ev) => this.ingestRawEvent(ev, cfg.url, false),
      );
    }
    this.emitState();
  }

  private ensureClient(url: string): RelayClient {
    let client = this.clients.get(url);
    if (!client) {
      client = new RelayClient(url, () => this.emitState());
      this.clients.set(url, client);
    }
    return client;
  }

  private async bootstrapRelays(relays: RelayConfig[]): Promise<void> {
    if (relays.length === 0) return;
    this.backfilling = true;
    this.statusMessage = 'リレーから差分／初期データを取得中...';
    this.emitState();

    await Promise.all(
      relays.map(async (cfg) => {
        const client = this.clients.get(cfg.url);
        if (!client) return;
        const cursor = await db.relay_cursors.get(cfg.url);
        const nowSec = Math.floor(Date.now() / 1000);

        let until: number | undefined = nowSec;
        const sinceFloor =
          cursor?.newest_ts && cursor.newest_ts > nowSec - 7 * 86400
            ? cursor.newest_ts - 60
            : undefined;

        let newest = cursor?.newest_ts ?? null;
        let oldest = cursor?.oldest_ts ?? null;
        let fetched = 0;

        for (let page = 0; page < cfg.initialPages; page++) {
          const filter = {
            kinds: [1],
            limit: RELAY_PAGE_LIMIT,
            ...(until !== undefined ? { until } : {}),
            ...(sinceFloor !== undefined ? { since: sinceFloor } : {}),
          };

          const batch = await client.fetchOnce(filter, 7000);
          if (batch.length === 0) break;

          let minTs = Infinity;
          let maxTs = 0;
          for (const ev of batch) {
            if (ev.created_at < minTs) minTs = ev.created_at;
            if (ev.created_at > maxTs) maxTs = ev.created_at;
            this.ingestRawEvent(ev, cfg.url, false);
          }

          fetched += batch.length;
          if (maxTs > 0 && (newest === null || maxTs > newest)) newest = maxTs;
          if (minTs < Infinity && (oldest === null || minTs < oldest)) oldest = minTs;

          // Stop early if relay returned fewer than requested or reached catch-up floor
          if (batch.length < RELAY_PAGE_LIMIT * 0.5) break;
          if (sinceFloor !== undefined && minTs <= sinceFloor + 5) break;
          if (minTs === Infinity || (until !== undefined && minTs >= until)) break;

          until = minTs - 1;
          await sleep(RELAY_POLITE_DELAY_MS);
        }

        await db.relay_cursors.put({
          relay_url: cfg.url,
          newest_ts: newest,
          oldest_ts: oldest,
          total_fetched: (cursor?.total_fetched ?? 0) + fetched,
          updated_at: nowSec,
        });
      }),
    );

    await this.flushPendingNow();
    this.backfilling = false;
    this.statusMessage = this.running ? 'リアルタイム購読中' : '待機中';
    this.emitState();
  }

  /**
   * Dig further into the past for specified region ('jp' | 'global' | 'all')
   * using each relay's oldest_ts cursor and page limit.
   */
  async digOlder(region: 'all' | RelayRegion): Promise<number> {
    if (this.backfilling) return 0;
    const targets = this.configs.filter(
      (c) => c.enabled && (region === 'all' || c.region === region),
    );
    if (targets.length === 0) return 0;

    this.backfilling = true;
    this.statusMessage =
      region === 'jp'
        ? 'JP リレーの過去ログを掘り下げ中...'
        : '全リレーの過去ログを掘り下げ中...';
    this.emitState();

    let totalFetched = 0;
    const nowSec = Math.floor(Date.now() / 1000);

    await Promise.all(
      targets.map(async (cfg) => {
        const client = this.ensureClient(cfg.url);
        client.connect();
        const cursor = await db.relay_cursors.get(cfg.url);
        let until = cursor?.oldest_ts ? cursor.oldest_ts - 1 : nowSec;
        let oldest = cursor?.oldest_ts ?? null;
        let fetched = 0;

        for (let page = 0; page < cfg.digPages; page++) {
          const batch = await client.fetchOnce(
            { kinds: [1], limit: RELAY_PAGE_LIMIT, until },
            8000,
          );
          if (batch.length === 0) break;

          let minTs = Infinity;
          for (const ev of batch) {
            if (ev.created_at < minTs) minTs = ev.created_at;
            this.ingestRawEvent(ev, cfg.url, false);
          }
          fetched += batch.length;
          totalFetched += batch.length;

          if (minTs < Infinity && (oldest === null || minTs < oldest)) {
            oldest = minTs;
          }
          if (minTs === Infinity || minTs >= until) break;
          until = minTs - 1;
          await sleep(RELAY_POLITE_DELAY_MS);
        }

        await db.relay_cursors.put({
          relay_url: cfg.url,
          newest_ts: cursor?.newest_ts ?? nowSec,
          oldest_ts: oldest,
          total_fetched: (cursor?.total_fetched ?? 0) + fetched,
          updated_at: nowSec,
        });
      }),
    );

    await this.flushPendingNow();
    this.backfilling = false;
    this.statusMessage = this.running ? 'リアルタイム購読中' : '待機中';
    this.emitState();
    return totalFetched;
  }

  /**
   * Fetch missing parent events by ID across enabled relays (batched & deduplicated).
   */
  async backfillEvents(eventIds: string[], force = false): Promise<number> {
    const nowSec = Math.floor(Date.now() / 1000);
    const uniqueIds = Array.from(new Set(eventIds.filter((id) => isHex64(id))));
    if (uniqueIds.length === 0) return 0;

    // Filter out already stored events and recently-checked missing IDs
    const existing = await db.events.bulkGet(uniqueIds);
    const missingEntries = force ? [] : await db.missing_cache.bulkGet(uniqueIds);

    const toFetch: string[] = [];
    for (let i = 0; i < uniqueIds.length; i++) {
      if (existing[i]) continue;
      const miss = missingEntries[i];
      if (miss && nowSec - miss.checked_at < MISSING_CACHE_TTL_SEC) continue;
      toFetch.push(uniqueIds[i]);
    }
    if (toFetch.length === 0) return 0;

    const activeRelays = this.configs
      .filter((c) => c.enabled)
      .map((c) => this.clients.get(c.url))
      .filter((c): c is RelayClient => Boolean(c));

    if (activeRelays.length === 0) return 0;

    const foundIds = new Set<string>();
    const chunkSize = 50;

    for (let i = 0; i < toFetch.length; i += chunkSize) {
      const chunk = toFetch.slice(i, i + chunkSize);
      await Promise.all(
        activeRelays.map(async (client) => {
          const results = await client.fetchOnce({ ids: chunk, kinds: [1] }, 6000);
          for (const ev of results) {
            foundIds.add(ev.id.toLowerCase());
            this.ingestRawEvent(ev, client.url, true);
          }
        }),
      );
      await sleep(150);
    }

    await this.flushPendingNow();

    // Record unresolved IDs in missing_cache to prevent infinite retries
    const unresolved = toFetch.filter((id) => !foundIds.has(id.toLowerCase()));
    if (unresolved.length > 0) {
      await db.missing_cache.bulkPut(
        unresolved.map((event_id) => ({ event_id, checked_at: nowSec })),
      );
    }

    return foundIds.size;
  }

  /**
   * Batch fetch kind:0 profiles with 24h TTL caching.
   */
  async backfillProfiles(pubkeys: string[]): Promise<number> {
    const nowSec = Math.floor(Date.now() / 1000);
    const unique = Array.from(new Set(pubkeys.filter((p) => isHex64(p))));
    if (unique.length === 0) return 0;

    const cached = await db.profiles.bulkGet(unique);
    const needed: string[] = [];
    for (let i = 0; i < unique.length; i++) {
      const entry = cached[i];
      if (!entry || nowSec - entry.updated_at > PROFILE_TTL_SEC) {
        needed.push(unique[i]);
      }
    }
    if (needed.length === 0) return 0;

    const activeRelays = this.configs
      .filter((c) => c.enabled)
      .map((c) => this.clients.get(c.url))
      .filter((c): c is RelayClient => Boolean(c));

    if (activeRelays.length === 0) return 0;

    const latestByPubkey = new Map<string, { created_at: number; profile: StoredProfile }>();
    const chunkSize = 80;

    for (let i = 0; i < needed.length; i += chunkSize) {
      const chunk = needed.slice(i, i + chunkSize);
      await Promise.all(
        activeRelays.map(async (client) => {
          const results = await client.fetchOnce({ kinds: [0], authors: chunk }, 5000);
          for (const ev of results) {
            if (!isHex64(ev.pubkey)) continue;
            const prev = latestByPubkey.get(ev.pubkey);
            if (prev && prev.created_at >= ev.created_at) continue;
            try {
              const meta = JSON.parse(ev.content) as Record<string, unknown>;
              latestByPubkey.set(ev.pubkey, {
                created_at: ev.created_at,
                profile: {
                  pubkey: ev.pubkey,
                  name: typeof meta.name === 'string' ? meta.name.slice(0, 80) : undefined,
                  display_name:
                    typeof meta.display_name === 'string'
                      ? meta.display_name.slice(0, 80)
                      : undefined,
                  picture:
                    typeof meta.picture === 'string' && /^https?:\/\//.test(meta.picture)
                      ? meta.picture
                      : undefined,
                  nip05: typeof meta.nip05 === 'string' ? meta.nip05.slice(0, 120) : undefined,
                  updated_at: nowSec,
                },
              });
            } catch {
              // ignore malformed kind:0 JSON
            }
          }
        }),
      );
      await sleep(150);
    }

    const profilesToSave = Array.from(latestByPubkey.values()).map((v) => v.profile);
    if (profilesToSave.length > 0) {
      await db.profiles.bulkPut(profilesToSave);
    }
    return profilesToSave.length;
  }

  /**
   * Optional NIP-50 full-text search across public search relays, followed by
   * lightweight 1-hop reply/parent context fetch so isolated hits become fronts.
   */
  async searchRelays(query: string): Promise<{ matched: number; context: number }> {
    const trimmed = query.trim();
    if (!trimmed) return { matched: 0, context: 0 };

    const foundEvents = new Map<string, RawNostrEvent>();
    const tempClients = NIP50_SEARCH_RELAYS.map((url) => new RelayClient(url));

    try {
      tempClients.forEach((c) => c.connect());
      await Promise.all(
        tempClients.map(async (client) => {
          const batch = await client.fetchOnce(
            { kinds: [1], search: trimmed, limit: 100 },
            5500,
          );
          for (const ev of batch) {
            if (isHex64(ev.id)) {
              foundEvents.set(ev.id.toLowerCase(), ev);
              this.ingestRawEvent(ev, client.url, true);
            }
          }
        }),
      );
    } finally {
      tempClients.forEach((c) => c.disconnect());
    }

    await this.flushPendingNow();
    if (foundEvents.size === 0) {
      return { matched: 0, context: 0 };
    }

    // Collect referenced parent IDs and matched event IDs to pull 1-hop thread replies
    const parentIds = new Set<string>();
    const matchedIds = Array.from(foundEvents.keys()).slice(0, 40);
    for (const ev of foundEvents.values()) {
      for (const tag of ev.tags) {
        if ((tag[0] === 'e' || tag[0] === 'q') && isHex64(tag[1])) {
          parentIds.add(tag[1].toLowerCase());
        }
      }
    }

    let contextCount = 0;
    if (parentIds.size > 0) {
      contextCount += await this.backfillEvents(Array.from(parentIds).slice(0, 60), false);
    }

    // Also pull replies referencing the matched events from active relays
    const activeRelays = this.configs
      .filter((c) => c.enabled)
      .map((c) => this.clients.get(c.url))
      .filter((c): c is RelayClient => Boolean(c));

    if (activeRelays.length > 0 && matchedIds.length > 0) {
      const replyIds = new Set<string>();
      await Promise.all(
        activeRelays.map(async (client) => {
          const replies = await client.fetchOnce(
            { kinds: [1], '#e': matchedIds.slice(0, 25), limit: 150 },
            5000,
          );
          for (const ev of replies) {
            if (isHex64(ev.id)) {
              replyIds.add(ev.id.toLowerCase());
              this.ingestRawEvent(ev, client.url, true);
            }
          }
        }),
      );
      await this.flushPendingNow();
      contextCount += replyIds.size;
    }

    return { matched: foundEvents.size, context: contextCount };
  }

  private ingestRawEvent(raw: RawNostrEvent, relayUrl: string, isBackfill: boolean): void {
    if (raw.kind !== 1) return;
    if (!isHex64(raw.id) || !isHex64(raw.pubkey) || typeof raw.content !== 'string') return;

    const nowSec = Math.floor(Date.now() / 1000);
    // Allow older events during explicit parent backfill, otherwise enforce 30d window
    if (!isBackfill && !isValidTimestamp(raw.created_at, nowSec)) {
      return;
    }

    const bucketTs = Math.floor(nowSec / 300) * 300;
    const stat: StatDelta = {
      bucket_ts: bucketTs,
      total_received: 1,
      machine_dropped: 0,
      isolated_count: 0,
      reply_count: 0,
      quote_count: 0,
    };

    if (isMachinePayload(raw.content)) {
      stat.machine_dropped = 1;
      this.pendingStats.push(stat);
      this.scheduleFlush();
      return;
    }

    const normalizedRaw: RawNostrEvent = {
      ...raw,
      id: raw.id.toLowerCase(),
      pubkey: raw.pubkey.toLowerCase(),
      tags: Array.isArray(raw.tags) ? raw.tags : [],
    };

    this.knownEventAuthors.set(normalizedRaw.id, normalizedRaw.pubkey);
    const refs = extractReferences(normalizedRaw, this.knownEventAuthors);
    const isIsolated: 0 | 1 = refs.edges.length === 0 ? 1 : 0;

    if (isIsolated === 1) stat.isolated_count = 1;
    if (refs.hasReply) stat.reply_count = 1;
    if (refs.hasQuote) stat.quote_count = 1;

    const storedEvent: StoredEvent = {
      id: normalizedRaw.id,
      pubkey: normalizedRaw.pubkey,
      created_at: normalizedRaw.created_at,
      content: normalizedRaw.content,
      clean_len: computeCleanLength(normalizedRaw.content),
      lang: detectLanguage(normalizedRaw.content),
      is_isolated: isIsolated,
      has_reply: refs.hasReply ? 1 : 0,
      has_quote: refs.hasQuote ? 1 : 0,
      relays: [relayUrl],
      is_backfill: isBackfill ? 1 : 0,
      ingested_at: nowSec,
    };

    this.pendingEvents.push(storedEvent);
    if (refs.edges.length > 0) this.pendingEdges.push(...refs.edges);
    if (refs.hashtags.length > 0) this.pendingHashtags.push(...refs.hashtags);
    this.pendingStats.push(stat);
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushPendingNow();
    }, FLUSH_INTERVAL_MS);
  }

  async flushPendingNow(): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    const events = this.pendingEvents.splice(0, this.pendingEvents.length);
    const edges = this.pendingEdges.splice(0, this.pendingEdges.length);
    const hashtags = this.pendingHashtags.splice(0, this.pendingHashtags.length);
    const stats = this.pendingStats.splice(0, this.pendingStats.length);

    if (events.length === 0 && edges.length === 0 && stats.length === 0) return;

    const added = await upsertNormalizedBatch(events, edges, hashtags, stats);
    if (added > 0 || edges.length > 0) {
      this.onDataUpdated?.(added);
    }
  }
}
