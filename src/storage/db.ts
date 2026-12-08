import Dexie, { type Table } from 'dexie';
import type {
  AuthorMetrics,
  IngestStatBucket,
  RelayCursor,
  StoredEdge,
  StoredEvent,
  StoredHashtag,
  StoredProfile,
} from '../core/types';

export interface MissingCacheEntry {
  event_id: string;
  checked_at: number;
}

export class RepStreamDB extends Dexie {
  events!: Table<StoredEvent, string>;
  edges!: Table<StoredEdge, string>;
  event_hashtags!: Table<StoredHashtag, string>;
  profiles!: Table<StoredProfile, string>;
  author_metrics!: Table<AuthorMetrics, string>;
  ingest_stats!: Table<IngestStatBucket, number>;
  relay_cursors!: Table<RelayCursor, string>;
  missing_cache!: Table<MissingCacheEntry, string>;

  constructor() {
    super('RepStreamDB_v1');
    this.version(1).stores({
      events: 'id, pubkey, created_at, [pubkey+created_at], [is_isolated+created_at], lang',
      edges: 'key, src_event_id, dst_event_id, src_pubkey, dst_pubkey, created_at',
      event_hashtags: 'key, event_id, tag, created_at',
      profiles: 'pubkey, updated_at',
      author_metrics: 'pubkey, rep_score',
      ingest_stats: 'bucket_ts',
      relay_cursors: 'relay_url',
      missing_cache: 'event_id, checked_at',
    });
  }
}

export const db = new RepStreamDB();

export interface StatDelta {
  bucket_ts: number;
  total_received: number;
  machine_dropped: number;
  isolated_count: number;
  reply_count: number;
  quote_count: number;
}

/**
 * Bulk upsert normalized events, edges, hashtags, and 5-minute ingest stats.
 * Merges relay lists for duplicate events and backfills missing dst_pubkey on existing edges.
 */
export async function upsertNormalizedBatch(
  events: StoredEvent[],
  edges: StoredEdge[],
  hashtags: StoredHashtag[],
  statDeltas: StatDelta[],
): Promise<number> {
  if (
    events.length === 0 &&
    edges.length === 0 &&
    hashtags.length === 0 &&
    statDeltas.length === 0
  ) {
    return 0;
  }

  let newEventCount = 0;

  await db.transaction(
    'rw',
    [db.events, db.edges, db.event_hashtags, db.ingest_stats],
    async () => {
      if (events.length > 0) {
        const ids = events.map((e) => e.id);
        const existingList = await db.events.bulkGet(ids);
        const mergedEvents: StoredEvent[] = [];

        for (let i = 0; i < events.length; i++) {
          const incoming = events[i];
          const existing = existingList[i];
          if (!existing) {
            newEventCount += 1;
            mergedEvents.push(incoming);
          } else {
            const relaySet = new Set([...existing.relays, ...incoming.relays]);
            mergedEvents.push({
              ...existing,
              relays: Array.from(relaySet),
              is_isolated: existing.is_isolated === 0 || incoming.is_isolated === 0 ? 0 : 1,
              has_reply: existing.has_reply === 1 || incoming.has_reply === 1 ? 1 : 0,
              has_quote: existing.has_quote === 1 || incoming.has_quote === 1 ? 1 : 0,
            });
          }
        }
        await db.events.bulkPut(mergedEvents);

        // Backfill dst_pubkey on previously stored edges referencing any of these newly arrived events
        const incomingAuthorMap = new Map<string, string>();
        for (const ev of events) {
          incomingAuthorMap.set(ev.id, ev.pubkey);
        }
        const affectedEdges = await db.edges
          .where('dst_event_id')
          .anyOf(ids)
          .toArray();
        const patchedEdges: StoredEdge[] = [];
        for (const edge of affectedEdges) {
          if (!edge.dst_pubkey) {
            const pub = incomingAuthorMap.get(edge.dst_event_id);
            if (pub) {
              patchedEdges.push({ ...edge, dst_pubkey: pub });
            }
          }
        }
        if (patchedEdges.length > 0) {
          await db.edges.bulkPut(patchedEdges);
        }
      }

      if (edges.length > 0) {
        await db.edges.bulkPut(edges);
      }

      if (hashtags.length > 0) {
        await db.event_hashtags.bulkPut(hashtags);
      }

      if (statDeltas.length > 0) {
        const grouped = new Map<number, StatDelta>();
        for (const d of statDeltas) {
          const cur = grouped.get(d.bucket_ts);
          if (!cur) {
            grouped.set(d.bucket_ts, { ...d });
          } else {
            cur.total_received += d.total_received;
            cur.machine_dropped += d.machine_dropped;
            cur.isolated_count += d.isolated_count;
            cur.reply_count += d.reply_count;
            cur.quote_count += d.quote_count;
          }
        }

        const bucketKeys = Array.from(grouped.keys());
        const existingBuckets = await db.ingest_stats.bulkGet(bucketKeys);
        const updatedBuckets: IngestStatBucket[] = [];

        for (let i = 0; i < bucketKeys.length; i++) {
          const ts = bucketKeys[i];
          const delta = grouped.get(ts)!;
          const prev = existingBuckets[i];
          if (!prev) {
            updatedBuckets.push(delta);
          } else {
            updatedBuckets.push({
              bucket_ts: ts,
              total_received: prev.total_received + delta.total_received,
              machine_dropped: prev.machine_dropped + delta.machine_dropped,
              isolated_count: prev.isolated_count + delta.isolated_count,
              reply_count: prev.reply_count + delta.reply_count,
              quote_count: prev.quote_count + delta.quote_count,
            });
          }
        }
        await db.ingest_stats.bulkPut(updatedBuckets);
      }
    },
  );

  return newEventCount;
}

/**
 * Retention policy:
 * - Isolated events older than 24h (not referenced by any edge) are pruned.
 * - Reference events, edges, and hashtags older than 30 days are pruned.
 */
export async function pruneDatabase(nowSec: number): Promise<{
  prunedIsolated: number;
  prunedExpired: number;
}> {
  const cutoff24h = nowSec - 24 * 3600;
  const cutoff30d = nowSec - 30 * 24 * 3600;

  let prunedIsolated = 0;
  let prunedExpired = 0;

  await db.transaction(
    'rw',
    [db.events, db.edges, db.event_hashtags, db.missing_cache],
    async () => {
      // 1) Remove isolated events older than 24h unless referenced by an edge
      const oldIsolated = await db.events
        .where('[is_isolated+created_at]')
        .between([1, 0], [1, cutoff24h])
        .toArray();

      if (oldIsolated.length > 0) {
        const referencedIds = new Set(
          (
            await db.edges
              .where('dst_event_id')
              .anyOf(oldIsolated.map((e) => e.id))
              .toArray()
          ).map((e) => e.dst_event_id),
        );
        const toDelete = oldIsolated
          .filter((e) => !referencedIds.has(e.id))
          .map((e) => e.id);
        if (toDelete.length > 0) {
          await db.events.bulkDelete(toDelete);
          prunedIsolated = toDelete.length;
        }
      }

      // 2) Remove events / edges / hashtags older than 30 days
      prunedExpired = await db.events.where('created_at').below(cutoff30d).delete();
      await db.edges.where('created_at').below(cutoff30d).delete();
      await db.event_hashtags.where('created_at').below(cutoff30d).delete();
      await db.missing_cache.where('checked_at').below(nowSec - 3600).delete();
    },
  );

  return { prunedIsolated, prunedExpired };
}

export async function clearAllData(): Promise<void> {
  await db.transaction(
    'rw',
    [
      db.events,
      db.edges,
      db.event_hashtags,
      db.profiles,
      db.author_metrics,
      db.ingest_stats,
      db.relay_cursors,
      db.missing_cache,
    ],
    async () => {
      await Promise.all([
        db.events.clear(),
        db.edges.clear(),
        db.event_hashtags.clear(),
        db.profiles.clear(),
        db.author_metrics.clear(),
        db.ingest_stats.clear(),
        db.relay_cursors.clear(),
        db.missing_cache.clear(),
      ]);
    },
  );
}
