import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_RETENTION_DAYS,
  DEFAULT_RETENTION_SEC,
  computeCleanLength,
  detectLanguage,
  isMachinePayload,
  isValidTimestamp,
} from '../../../src/core/sanitize';
import type { StoredEdge, StoredEvent, StoredHashtag } from '../../../src/core/types';
import { SqliteEventRepository } from '../sqliteRepository';

const hex = (prefix: string) => prefix.padEnd(64, '0');

function makeEvent(
  id: string,
  pubkey: string,
  createdAt: number,
  content: string,
  overrides: Partial<StoredEvent> = {},
): StoredEvent {
  return {
    id,
    pubkey,
    created_at: createdAt,
    content,
    clean_len: computeCleanLength(content),
    lang: detectLanguage(content),
    is_isolated: 0,
    has_reply: 1,
    has_quote: 0,
    relays: ['wss://nos.lol'],
    is_backfill: 0,
    ingested_at: createdAt,
    ...overrides,
  };
}

function makeEdge(
  srcId: string,
  dstId: string,
  srcPub: string,
  dstPub: string | null,
  type: 'reply' | 'root' | 'quote',
  createdAt: number,
): StoredEdge {
  return {
    key: `${srcId}:${dstId}:${type}`,
    src_event_id: srcId,
    dst_event_id: dstId,
    src_pubkey: srcPub,
    dst_pubkey: dstPub,
    edge_type: type,
    created_at: createdAt,
  };
}

describe('SqliteEventRepository (M1.1)', () => {
  const repos: SqliteEventRepository[] = [];

  const createRepo = () => {
    const repo = new SqliteEventRepository(':memory:');
    repos.push(repo);
    return repo;
  };

  afterEach(() => {
    while (repos.length > 0) {
      repos.pop()?.close();
    }
  });

  it('merges duplicate relays across and within micro-batches', () => {
    const repo = createRepo();
    const now = 1_760_000_000;
    const evId = hex('ev1');
    const author = hex('au1');

    // Same event arriving twice in the same batch from two different relays
    const res1 = repo.upsertNormalizedBatch(
      [
        makeEvent(evId, author, now, 'Hello discourse', {
          relays: ['wss://nos.lol'],
          is_isolated: 1,
          has_reply: 0,
        }),
        makeEvent(evId, author, now, 'Hello discourse', {
          relays: ['wss://yabu.me'],
          is_isolated: 0,
          has_reply: 1,
        }),
      ],
      [],
      [],
      [],
    );
    expect(res1.newEvents).toBe(1);

    // Same event arriving again in a subsequent batch from a third relay
    const res2 = repo.upsertNormalizedBatch(
      [
        makeEvent(evId, author, now, 'Hello discourse', {
          relays: ['wss://r.kojira.io'],
          has_quote: 1,
        }),
      ],
      [],
      [],
      [],
    );
    expect(res2.newEvents).toBe(0);

    const row = repo
      ._getRawDbForTest()
      .prepare('SELECT relays, is_isolated, has_reply, has_quote FROM events WHERE id = ?')
      .get(evId) as {
      relays: string;
      is_isolated: number;
      has_reply: number;
      has_quote: number;
    };

    expect(JSON.parse(row.relays).sort()).toEqual([
      'wss://nos.lol',
      'wss://r.kojira.io',
      'wss://yabu.me',
    ]);
    expect(row.is_isolated).toBe(0);
    expect(row.has_reply).toBe(1);
    expect(row.has_quote).toBe(1);
  });

  it('backfills edges.dst_pubkey when the referenced parent arrives later', () => {
    const repo = createRepo();
    const now = 1_760_000_000;
    const parentId = hex('parent1');
    const childId = hex('child1');
    const parentAuthor = hex('authp');
    const childAuthor = hex('authc');

    // Child arrives before parent, so dst_pubkey is initially null
    repo.upsertNormalizedBatch(
      [makeEvent(childId, childAuthor, now, 'Replying to missing parent')],
      [makeEdge(childId, parentId, childAuthor, null, 'reply', now)],
      [],
      [],
    );

    const before = repo
      ._getRawDbForTest()
      .prepare('SELECT dst_pubkey FROM edges WHERE src_event_id = ?')
      .get(childId) as { dst_pubkey: string | null };
    expect(before.dst_pubkey).toBeNull();

    // Parent arrives in a later batch
    const patchRes = repo.upsertNormalizedBatch(
      [makeEvent(parentId, parentAuthor, now - 60, 'Original parent post', { is_backfill: 1 })],
      [],
      [],
      [],
    );
    expect(patchRes.patchedEdgeTargets).toBe(1);

    const after = repo
      ._getRawDbForTest()
      .prepare('SELECT dst_pubkey FROM edges WHERE src_event_id = ?')
      .get(childId) as { dst_pubkey: string | null };
    expect(after.dst_pubkey).toBe(parentAuthor);
  });

  it('enforces 14-day sliding window while preserving older parent posts referenced by active edges', () => {
    const repo = createRepo();
    const now = 1_760_000_000;
    const day = 86400;

    const expiredUnrefId = hex('old1');
    const referencedOldParentId = hex('oldparent');
    const activeChildId = hex('child2');
    const authorA = hex('aaa');
    const authorB = hex('bbb');

    const oldTag: StoredHashtag = {
      key: `${expiredUnrefId}:nostr`,
      event_id: expiredUnrefId,
      tag: 'nostr',
      created_at: now - 15 * day,
    };

    repo.upsertNormalizedBatch(
      [
        // 15 days old and unreferenced -> must be pruned
        makeEvent(expiredUnrefId, authorA, now - 15 * day, 'Expired old post'),
        // 20 days old backfilled parent, referenced by a 2-day-old active child -> must survive
        makeEvent(referencedOldParentId, authorA, now - 20 * day, 'Old origin post', {
          is_backfill: 1,
        }),
        // 2 days old active reply -> must survive
        makeEvent(activeChildId, authorB, now - 2 * day, 'Quoting an older origin post'),
      ],
      [
        // Expired edge (15 days old) -> must be pruned
        makeEdge(expiredUnrefId, hex('gone'), authorA, authorB, 'reply', now - 15 * day),
        // Active edge (2 days old) referencing the 20-day-old parent -> must survive
        makeEdge(activeChildId, referencedOldParentId, authorB, authorA, 'quote', now - 2 * day),
      ],
      [oldTag],
      [
        {
          bucket_ts: now - 15 * day,
          total_received: 50,
          machine_dropped: 5,
          isolated_count: 30,
          reply_count: 14,
          quote_count: 1,
        },
        {
          bucket_ts: now - 300,
          total_received: 20,
          machine_dropped: 2,
          isolated_count: 10,
          reply_count: 7,
          quote_count: 1,
        },
      ],
    );

    // First prune at `now`: 15d items gone, 20d referenced parent survives
    const p1 = repo.pruneExpired(now, DEFAULT_RETENTION_DAYS);
    expect(p1.prunedEdges).toBe(1);
    expect(p1.prunedHashtags).toBe(1);
    expect(p1.prunedEvents).toBe(1);
    expect(p1.prunedStats).toBe(1);

    const remainingIds1 = (
      repo._getRawDbForTest().prepare('SELECT id FROM events ORDER BY id').all() as Array<{
        id: string;
      }>
    ).map((r) => r.id);
    expect(remainingIds1).toEqual([activeChildId, referencedOldParentId].sort());

    // Advance time by 13 days so the active edge is now 15 days old (> 14d):
    // both the edge, child, and now-unreferenced old parent must be pruned cleanly.
    const p2 = repo.pruneExpired(now + 13 * day, DEFAULT_RETENTION_DAYS);
    expect(p2.prunedEdges).toBe(1);
    expect(p2.prunedEvents).toBe(2);

    const remainingIds2 = repo._getRawDbForTest().prepare('SELECT id FROM events').all();
    expect(remainingIds2).toHaveLength(0);
  });

  it('respects 14-day timestamp gate and keeps human spam/bursts while dropping only machine payloads', () => {
    const now = 1_760_000_000;
    expect(isValidTimestamp(now - 13 * 86400, now, DEFAULT_RETENTION_SEC)).toBe(true);
    expect(isValidTimestamp(now - 15 * 86400, now, DEFAULT_RETENTION_SEC)).toBe(false);
    expect(isValidTimestamp(now + 301, now, DEFAULT_RETENTION_SEC)).toBe(false);

    // Machine payload dropped
    expect(isMachinePayload('{"op":"ping","seq":42}')).toBe(true);
    // Spam / repetitive / long human-like text is NOT blocked at ingest gate (left to math engine)
    expect(isMachinePayload('ETH GIVEAWAY SEND NOW!!! '.repeat(100))).toBe(false);
    expect(isMachinePayload('おはよう！'.repeat(500))).toBe(false);
  });

  it('tracks relay cursors and aggregates storage summary accurately', () => {
    const repo = createRepo();
    const now = 1_760_000_000;

    repo.upsertRelayCursor({
      relay_url: 'wss://yabu.me',
      newest_ts: now - 100,
      oldest_ts: now - 1000,
      total_fetched: 500,
      updated_at: now,
    });
    repo.upsertRelayCursor({
      relay_url: 'wss://yabu.me',
      newest_ts: now,
      oldest_ts: now - 500,
      total_fetched: 800,
      updated_at: now + 10,
    });

    const cursor = repo.getRelayCursor('wss://yabu.me');
    expect(cursor?.newest_ts).toBe(now);
    expect(cursor?.oldest_ts).toBe(now - 1000);
    expect(cursor?.total_fetched).toBe(800);

    repo.upsertNormalizedBatch(
      [makeEvent(hex('e10'), hex('a10'), now - 120, 'Substantive debate note')],
      [makeEdge(hex('e10'), hex('e09'), hex('a10'), hex('a09'), 'reply', now - 120)],
      [],
      [
        {
          bucket_ts: Math.floor((now - 120) / 300) * 300,
          total_received: 100,
          machine_dropped: 18,
          isolated_count: 68,
          reply_count: 12,
          quote_count: 2,
        },
      ],
    );

    const summary = repo.getStorageSummary(now);
    expect(summary.totalEvents).toBe(1);
    expect(summary.totalEdges).toBe(1);
    expect(summary.totalAuthors).toBe(1);
    expect(summary.recent1h.totalReceived).toBe(100);
    expect(summary.recent1h.machineDropped).toBe(18);
    expect(summary.recent1h.isolatedCount).toBe(68);
  });

  it('maintains FTS5 trigram index on insert and 14-day prune, handles 1-2 char & special-char queries safely', () => {
    const repo = createRepo();
    const now = 1_760_000_000;
    const day = 86400;

    const eRecent = hex('f101');
    const eShortJp = hex('f102');
    const eOld = hex('f103');
    const au = hex('a001');

    repo.upsertNormalizedBatch(
      [
        makeEvent(eRecent, au, now - 60, 'Nostr クライアントの設計について "引用" と *記号* を議論'),
        makeEvent(eShortJp, au, now - 120, '冬は温泉に行きたいですね #travel'),
        makeEvent(eOld, au, now - 16 * day, 'クライアントの古い期限切れ投稿'),
      ],
      [],
      [{ key: `${eShortJp}:travel`, event_id: eShortJp, tag: 'travel', created_at: now - 120 }],
      [],
    );

    // 3+ char Japanese term via FTS5 trigram
    expect(repo.searchEventIdsByTerms(['クライアント'], now - 30 * day)).toEqual([eRecent, eOld]);
    // 1-2 char fallback via LIKE
    expect(repo.searchEventIdsByTerms(['温泉'], now - 30 * day)).toEqual([eShortJp]);
    // Hashtag indexed search
    expect(repo.searchEventIdsByTerms(['#travel'], now - 30 * day)).toEqual([eShortJp]);
    // Quotes / FTS operators / wildcards must never throw syntax errors
    expect(() =>
      repo.searchEventIdsByTerms(['"引用"', 'AND * OR :', '100%_test'], now - 30 * day),
    ).not.toThrow();

    // After 14-day prune, expired row must also be gone from events_fts
    const pruned = repo.pruneExpired(now, DEFAULT_RETENTION_DAYS);
    expect(pruned.prunedEvents).toBe(1);
    expect(repo.searchEventIdsByTerms(['クライアント'], 0)).toEqual([eRecent]);

    // External-content FTS5 integrity check must pass cleanly after insert + prune
    expect(() => repo.verifyFtsIntegrity()).not.toThrow();

    const ftsRemaining = (
      repo._getRawDbForTest().prepare('SELECT COUNT(*) AS cnt FROM events_fts').get() as {
        cnt: number;
      }
    ).cnt;
    expect(ftsRemaining).toBe(2);
  });

  it('separates stream span from ancient backfilled parents and computes reply delays in SQL', () => {
    const repo = createRepo();
    const now = 1_760_000_000;
    const day = 86400;
    const oldParent = hex('oldp');
    const recentA = hex('reca');
    const recentB = hex('recb');
    const au1 = hex('au01');
    const au2 = hex('au02');

    repo.upsertNormalizedBatch(
      [
        makeEvent(oldParent, au1, now - 500 * day, 'Ancient backfilled root', { is_backfill: 1 }),
        makeEvent(recentA, au1, now - 200, 'Fresh stream post', { is_backfill: 0 }),
        makeEvent(recentB, au2, now - 140, 'Reply 60 seconds later', { is_backfill: 0 }),
      ],
      [
        makeEdge(recentB, recentA, au2, au1, 'reply', now - 140),
        makeEdge(recentB, recentA, au2, au1, 'root', now - 140),
        makeEdge(recentA, oldParent, au1, au1, 'quote', now - 200),
      ],
      [],
      [
        {
          bucket_ts: Math.floor((now - 140) / 300) * 300,
          total_received: 5,
          machine_dropped: 1,
          isolated_count: 1,
          reply_count: 2,
          quote_count: 1,
          duplicate_skipped: 3,
          oversized_dropped: 1,
        },
      ],
      [
        {
          relay_url: 'wss://nos.lol',
          newest_ts: now - 140,
          oldest_ts: now - 200,
          total_fetched: 2,
          updated_at: now,
        },
      ],
    );

    const summary = repo.getStorageSummary(now);
    expect(summary.streamEvents).toBe(2);
    expect(summary.backfillEvents).toBe(1);
    expect(summary.streamEarliestTs).toBe(now - 200);
    expect(summary.earliestTs).toBe(now - 200);
    expect(summary.recent1h.duplicateSkipped).toBe(3);
    expect(summary.recent1h.oversizedDropped).toBe(1);
    expect(repo.getRelayCursor('wss://nos.lol')?.total_fetched).toBe(2);

    const agg = repo.getAuthorPairAggregates();
    expect(agg.earliestTs).toBe(now - 200);
    expect(agg.latestTs).toBe(now - 140);
    expect(agg.replyDelaysByAuthor.get(au2)).toEqual([60]);
    expect(() => repo.verifyFtsIntegrity()).not.toThrow();
  });
});
