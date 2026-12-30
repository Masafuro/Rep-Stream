import { describe, expect, it } from 'vitest';
import { computeCleanLength, detectLanguage } from '../../../src/core/sanitize';
import type { StoredEdge, StoredEvent, StoredHashtag } from '../../../src/core/types';
import { MemoryStore } from '../memoryStore';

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

describe('MemoryStore (v3 M1)', () => {
  it('strictly enforces maxHotEvents hard cap while protecting pinned events first', () => {
    const store = new MemoryStore({ maxHotEvents: 50 });
    const now = 1_798_000_000;
    const au = hex('a1');

    // Insert 70 events (exceeds cap of 50)
    const pinnedId = hex('e000');
    for (let i = 0; i < 70; i++) {
      const id = hex(`e${String(i).padStart(3, '0')}`);
      store.upsertEventWithEdges(makeEvent(id, au, now + i, `Post number ${i}`), [], []);
      if (i === 0) {
        store.setPinnedEventIds(new Set([pinnedId]));
      }
    }

    expect(store.getHotEventCount()).toBe(50);
    // Oldest pinned event must survive eviction while older unpinned events are evicted
    expect(store.hasHotEvent(pinnedId)).toBe(true);
    expect(store.hasHotEvent(hex('e001'))).toBe(false);
    expect(store.hasHotEvent(hex('e069'))).toBe(true);
  });

  it('retains 72h unpinned and 14d pinned events, preserves referenced parents, and rolls 14d daily pairs', () => {
    const store = new MemoryStore();
    const now = 1_798_000_000;
    const day = 86400;

    const a1 = hex('aa1');
    const a2 = hex('bb2');
    const oldUnpinned = hex('old1');
    const oldPinned = hex('pin1');
    const recentChild = hex('rec1');
    const ancientParent = hex('anc1');

    store.upsertEventWithEdges(
      makeEvent(oldUnpinned, a1, now - 4 * day, 'Old unpinned >72h'),
      [],
      [],
    );
    store.upsertEventWithEdges(
      makeEvent(oldPinned, a1, now - 10 * day, 'Pinned 10d top front'),
      [],
      [],
    );
    store.upsertEventWithEdges(
      makeEvent(ancientParent, a1, now - 20 * day, 'Backfilled parent', { is_backfill: 1 }),
      [],
      [],
    );
    store.upsertEventWithEdges(
      makeEvent(recentChild, a2, now - 3600, 'Recent reply to ancient parent'),
      [makeEdge(recentChild, ancientParent, a2, a1, 'reply', now - 3600)],
      [],
    );
    store.setPinnedEventIds(new Set([oldPinned]));

    const res = store.prune(now, 14);
    expect(res.prunedHotEvents).toBe(1);
    expect(store.hasHotEvent(oldUnpinned)).toBe(false);
    expect(store.hasHotEvent(oldPinned)).toBe(true);
    expect(store.hasHotEvent(recentChild)).toBe(true);
    expect(store.hasHotEvent(ancientParent)).toBe(true); // protected by live edge

    // Stream span must exclude ancient backfilled parent
    const summary = store.getSummary(now);
    expect(summary.streamEarliestTs).toBe(now - 10 * day);
    expect(summary.backfillEvents).toBe(1);
  });

  it('patches late-arriving parent pubkeys, computes reply delays, and supports fast 1-2 char & #tag search', () => {
    const store = new MemoryStore();
    const now = 1_798_000_000;
    const pId = hex('p1');
    const cId = hex('c1');
    const a1 = hex('au1');
    const a2 = hex('au2');

    const tags: StoredHashtag[] = [{ key: `${cId}:nostr`, event_id: cId, tag: 'nostr', created_at: now - 40 }];
    // Child arrives first without dst_pubkey
    store.upsertEventWithEdges(
      makeEvent(cId, a2, now - 40, '冬は温泉に行きたい #nostr'),
      [makeEdge(cId, pId, a2, null, 'reply', now - 40)],
      tags,
    );
    // Parent arrives 60s earlier in created_at
    const patch = store.upsertEventWithEdges(
      makeEvent(pId, a1, now - 100, '元の投稿です'),
      [],
      [],
    );
    expect(patch.patchedTargets).toBe(1);

    const agg = store.getAuthorGraphAggregates();
    expect(agg.pairs).toHaveLength(1);
    expect(agg.pairs[0]).toEqual({
      src_pubkey: a2,
      dst_pubkey: a1,
      reply_count: 1,
      quote_count: 0,
    });
    expect(agg.replyDelaysByAuthor.get(a2)).toEqual([60]);

    // 2-char JP, 3+ char JP, #tag, and special chars all work cleanly in-memory
    expect(store.searchEventIdsByTerms(['温泉'], 0)).toEqual([cId]);
    expect(store.searchEventIdsByTerms(['#nostr'], 0)).toEqual([cId]);
    expect(store.searchEventIdsByTerms(['元の投稿'], 0)).toEqual([pId]);
    expect(store.searchEventIdsByTerms(['"quoted" * :'], 0)).toEqual([]);
  });
});
