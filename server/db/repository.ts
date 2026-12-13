import type { AuthorPairAggregate } from '../../src/core/pagerank';
import type {
  AuthorMetrics,
  IngestStatBucket,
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
  reply_count: number;
  quote_count: number;
  duplicate_skipped?: number;
  oversized_dropped?: number;
}

export interface StatWindowSummary {
  totalReceived: number;
  machineDropped: number;
  isolatedCount: number;
  replyCount: number;
  quoteCount: number;
  duplicateSkipped: number;
  oversizedDropped: number;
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
  streamEvents: number;
  backfillEvents: number;
  totalEdges: number;
  streamAuthors: number;
  totalAuthors: number;
  totalProfiles: number;
  streamEarliestTs: number | null;
  streamLatestTs: number | null;
  earliestTs: number | null;
  latestTs: number | null;
  dbMainBytes: number;
  dbWalBytes: number;
  dbShmBytes: number;
  dbSizeBytes: number;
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
    relayCursors?: RelayCursor[],
  ): UpsertBatchResult;

  pruneExpired(nowSec: number, retentionDays: number): PruneResult;

  getRelayCursor(relayUrl: string): RelayCursor | null;
  upsertRelayCursor(cursor: RelayCursor): void;

  getEventAuthor(eventId: string): string | null;
  loadRecentEventAuthors(limit?: number): Map<string, string>;

  getAllEvents(): StoredEvent[];
  getAllEdges(): StoredEdge[];
  getAllHashtags(): StoredHashtag[];
  getAllProfiles(): StoredProfile[];
  getAuthorPairAggregates(): AuthorGraphAggregates;
  getLightweightEventsSince(minTs: number): StoredEvent[];
  getEdgesSince(minTs: number): StoredEdge[];
  searchEventIdsByTerms(terms: string[], minTs: number, limit?: number): string[];
  getEventsByIds(ids: string[]): StoredEvent[];
  getEdgesTouchingEventIds(ids: string[]): StoredEdge[];
  getHashtagsForEventIds(ids: string[]): StoredHashtag[];
  getProfilesByPubkeys(pubkeys: string[]): StoredProfile[];
  getStaleOrMissingProfilePubkeys(pubkeys: string[], nowSec: number, ttlSec: number): string[];

  filterUncachedMissingIds(eventIds: string[], nowSec: number, ttlSec: number): string[];
  markMissingChecked(eventIds: string[], nowSec: number): void;

  upsertProfiles(profiles: StoredProfile[]): number;
  replaceAuthorMetrics(metrics: AuthorMetrics[]): void;
  getAuthorMetric(pubkey: string): AuthorMetrics | null;
  getTopAuthors(sort: AuthorSortKey, limit: number): AuthorMetrics[];

  getStorageSummary(nowSec: number): StorageSummary;
  getRecentStatBuckets(sinceTs: number): IngestStatBucket[];

  close(): void;
}
