import { extractReferences, isHex64 } from '../src/core/references';
import { computeCleanLength, detectLanguage } from '../src/core/sanitize';
import type {
  RawNostrEvent,
  StoredEdge,
  StoredEvent,
  StoredHashtag,
  StoredProfile,
} from '../src/core/types';
import type { EventRepository } from './db/repository';
import { MAX_EVENT_CONTENT_CHARS, MAX_EVENT_HASHTAGS, type ServerIngestor } from './ingestor';
import type { RelayConnection } from './relay/relayConnection';
import type { ServerScorer } from './scorer';

const MAX_BATCH_SIZE = 50;
const PROFILE_TTL_SEC = 24 * 3600;
const MISSING_TTL_SEC = 24 * 3600;
const AUTO_BACKFILL_INTERVAL_MS = 180_000;

function safeString(val: unknown, maxLen: number): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

function safeHttpUrl(val: unknown, maxLen = 512): string | undefined {
  const s = safeString(val, maxLen);
  if (!s) return undefined;
  if (s.startsWith('https://') || s.startsWith('http://')) {
    return s;
  }
  return undefined;
}

export class ServerBackfiller {
  private readonly repo: EventRepository;
  private readonly ingestor: ServerIngestor;
  private readonly scorer: ServerScorer;

  private timer: ReturnType<typeof setInterval> | null = null;
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private runningCycle = false;
  private backfillSeq = 0;

  constructor(options: {
    repo: EventRepository;
    ingestor: ServerIngestor;
    scorer: ServerScorer;
  }) {
    this.repo = options.repo;
    this.ingestor = options.ingestor;
    this.scorer = options.scorer;
  }

  getBackfillSeq(): number {
    return this.backfillSeq;
  }

  hasHealthyRelays(): boolean {
    const enabledCount = this.ingestor.getRelayPool().getEnabledCount();
    if (enabledCount === 0) return true; // test / offline mode
    return this.ingestor.getOpenConnections().length > 0;
  }

  start(): void {
    if (this.timer !== null) return;
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      void this.runScheduledCycle();
    }, 15_000);
    this.timer = setInterval(() => {
      void this.runScheduledCycle();
    }, AUTO_BACKFILL_INTERVAL_MS);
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

  private async runScheduledCycle(): Promise<void> {
    if (this.runningCycle) return;
    this.runningCycle = true;
    try {
      const candidates = this.scorer.getTopBackfillCandidates();
      const [foundEvents, foundProfiles] = await Promise.all([
        this.backfillEvents(candidates.missingEventIds.slice(0, MAX_BATCH_SIZE), false),
        this.backfillProfiles(candidates.pubkeys.slice(0, MAX_BATCH_SIZE)),
      ]);
      if (foundEvents > 0) {
        void this.scorer.scheduleCompute('short', true);
      } else if (foundProfiles > 0) {
        this.scorer.refreshProfiles();
      }
    } catch (err) {
      console.error('[backfiller] Scheduled cycle error:', err);
    } finally {
      this.runningCycle = false;
    }
  }

  async backfillEvents(eventIds: string[], bypassMissingCache = false): Promise<number> {
    const validIds = Array.from(
      new Set(eventIds.map((id) => id.toLowerCase()).filter((id) => isHex64(id))),
    ).slice(0, MAX_BATCH_SIZE);
    if (validIds.length === 0) return 0;

    const nowSec = Math.floor(Date.now() / 1000);
    const targetIds = bypassMissingCache
      ? validIds.filter((id) => this.repo.getEventAuthor(id) === null)
      : this.repo.filterUncachedMissingIds(validIds, nowSec, MISSING_TTL_SEC);

    if (targetIds.length === 0) return 0;

    const clients = this.getHealthyClients();
    if (clients.length === 0) return 0;

    const foundById = new Map<string, { raw: RawNostrEvent; relays: Set<string> }>();
    await Promise.all(
      clients.map(async (client) => {
        const list = await client.fetchOnce({ ids: targetIds, kinds: [1] }, 6000);
        for (const ev of list) {
          if (!ev || ev.kind !== 1 || !isHex64(ev.id) || !isHex64(ev.pubkey)) continue;
          if (typeof ev.content !== 'string' || !Array.isArray(ev.tags)) continue;
          if (ev.content.length > MAX_EVENT_CONTENT_CHARS) continue;
          const id = ev.id.toLowerCase();
          const cur = foundById.get(id);
          if (!cur) {
            foundById.set(id, {
              raw: { ...ev, id, pubkey: ev.pubkey.toLowerCase() },
              relays: new Set([client.url]),
            });
          } else {
            cur.relays.add(client.url);
          }
        }
      }),
    );

    const notFoundIds = targetIds.filter((id) => !foundById.has(id));
    if (notFoundIds.length > 0) {
      this.repo.markMissingChecked(notFoundIds, nowSec);
    }

    if (foundById.size === 0) return 0;

    const eventsToStore: StoredEvent[] = [];
    const edgesToStore: StoredEdge[] = [];
    const hashtagsToStore: StoredHashtag[] = [];
    const authorMap = new Map<string, string>();
    for (const [id, entry] of foundById) {
      authorMap.set(id, entry.raw.pubkey);
    }

    for (const { raw, relays } of foundById.values()) {
      const extracted = extractReferences(raw, authorMap);
      for (const edge of extracted.edges) {
        if (!edge.dst_pubkey) {
          const fromDb = this.repo.getEventAuthor(edge.dst_event_id);
          if (fromDb) edge.dst_pubkey = fromDb;
        }
        edgesToStore.push(edge);
      }
      for (const tag of extracted.hashtags.slice(0, MAX_EVENT_HASHTAGS)) {
        hashtagsToStore.push(tag);
      }
      eventsToStore.push({
        id: raw.id,
        pubkey: raw.pubkey,
        created_at: raw.created_at,
        content: raw.content,
        clean_len: computeCleanLength(raw.content),
        lang: detectLanguage(raw.content),
        is_isolated: 0,
        has_reply: extracted.hasReply ? 1 : 0,
        has_quote: extracted.hasQuote ? 1 : 0,
        relays: Array.from(relays),
        is_backfill: 1,
        ingested_at: nowSec,
      });
    }

    const res = this.repo.upsertNormalizedBatch(eventsToStore, edgesToStore, hashtagsToStore, []);
    if (res.newEvents > 0 || res.newEdges > 0 || res.patchedEdgeTargets > 0) {
      this.backfillSeq += 1;
    }
    return res.newEvents;
  }

  async backfillProfiles(pubkeys: string[]): Promise<number> {
    const validPubkeys = Array.from(
      new Set(pubkeys.map((pk) => pk.toLowerCase()).filter((pk) => isHex64(pk))),
    ).slice(0, MAX_BATCH_SIZE);
    if (validPubkeys.length === 0) return 0;

    const nowSec = Math.floor(Date.now() / 1000);
    const needed = this.repo.getStaleOrMissingProfilePubkeys(validPubkeys, nowSec, PROFILE_TTL_SEC);
    if (needed.length === 0) return 0;

    const clients = this.getHealthyClients();
    if (clients.length === 0) return 0;

    const newestByPubkey = new Map<string, RawNostrEvent>();
    await Promise.all(
      clients.map(async (client) => {
        const list = await client.fetchOnce({ kinds: [0], authors: needed }, 6000);
        for (const ev of list) {
          if (!ev || ev.kind !== 0 || !isHex64(ev.pubkey) || typeof ev.content !== 'string') continue;
          const pk = ev.pubkey.toLowerCase();
          const prev = newestByPubkey.get(pk);
          if (!prev || ev.created_at > prev.created_at) {
            newestByPubkey.set(pk, ev);
          }
        }
      }),
    );

    if (newestByPubkey.size === 0) return 0;

    const profiles: StoredProfile[] = [];
    for (const [pubkey, ev] of newestByPubkey) {
      try {
        const meta = JSON.parse(ev.content) as Record<string, unknown>;
        profiles.push({
          pubkey,
          name: safeString(meta.name, 80),
          display_name: safeString(meta.display_name, 80),
          picture: safeHttpUrl(meta.picture, 512),
          nip05: safeString(meta.nip05, 160),
          updated_at: nowSec,
        });
      } catch {
        // ignore malformed kind:0 JSON
      }
    }

    if (profiles.length === 0) return 0;
    return this.repo.upsertProfiles(profiles);
  }

  private getHealthyClients(): RelayConnection[] {
    return this.ingestor.getOpenConnections();
  }
}
