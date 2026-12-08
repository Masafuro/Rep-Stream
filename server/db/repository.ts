import type {
  IngestStatBucket,
  RelayCursor,
  StoredEdge,
  StoredEvent,
  StoredHashtag,
  StoredProfile,
} from '../../src/core/types';

export interface StatDelta {
  bucket_ts: number;
  total_received: number;
  machine_dropped: number;
  isolated_count: number;
  reply_count: number;
  quote_count: number;
}

export interface UpsertBatchResult {
  newEvents: number;
  newEdges: number;
  patchedEdgeTargets: number;
}

export interface PruneResult {
  prunedEvents: number;
  prunedEdges: number;
  prunedHashtags: number;
  prunedStats: number;
  prunedMissing: number;
}

export interface StorageSummary {
  totalEvents: number;
  totalEdges: number;
  totalAuthors: number;
  totalProfiles: number;
  earliestTs: number | null;
  latestTs: number | null;
  dbSizeBytes: number;
  recent1h: {
    totalReceived: number;
    machineDropped: number;
    isolatedCount: number;
    replyCount: number;
    quoteCount: number;
  };
  recent24h: {
    totalReceived: number;
    machineDropped: number;
    isolatedCount: number;
    replyCount: number;
    quoteCount: number;
  };
}

/**
 * Storage abstraction so SQLite can later be swapped for PostgreSQL
 * without changing ingestor, scorer, or API code.
 */
export interface EventRepository {
  upsertNormalizedBatch(
    events: StoredEvent[],
    edges: StoredEdge[],
    hashtags: StoredHashtag[],
    statDeltas: StatDelta[],
  ): UpsertBatchResult;

  pruneExpired(nowSec: number, retentionDays: number): PruneResult;

  getRelayCursor(relayUrl: string): RelayCursor | null;
  upsertRelayCursor(cursor: RelayCursor): void;

  getEventAuthor(eventId: string): string | null;
  loadRecentEventAuthors(limit?: number): Map<string, string>;

  upsertProfiles(profiles: StoredProfile[]): number;

  getStorageSummary(nowSec: number): StorageSummary;
  getRecentStatBuckets(sinceTs: number): IngestStatBucket[];

  close(): void;
}
