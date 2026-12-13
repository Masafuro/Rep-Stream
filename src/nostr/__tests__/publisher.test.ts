import { describe, expect, it } from 'vitest';
import { decode } from 'nostr-tools/nip19';
import { extractReferences } from '../../core/references';
import type { StoredEvent } from '../../core/types';
import { buildNoteTemplate, resolvePublishRelays } from '../publisher';

const hex = (prefix: string) => prefix.padEnd(64, '0');

function makeEvent(id: string, pubkey: string, content: string): StoredEvent {
  return {
    id,
    pubkey,
    created_at: 1_760_000_000,
    content,
    clean_len: content.length,
    lang: 'JP',
    is_isolated: 0,
    has_reply: 0,
    has_quote: 0,
    relays: ['wss://yabu.me'],
    is_backfill: 0,
    ingested_at: 1_760_000_000,
  };
}

describe('Nostr publisher NIP-10 / NIP-18 template builder (M3.2)', () => {
  const me = hex('aaaa');
  const alice = hex('bbbb');
  const bob = hex('cccc');
  const rootId = hex('1111');
  const replyId = hex('2222');

  it('builds a new post with extracted #hashtags and no reference tags', () => {
    const tpl = buildNoteTemplate({
      content: 'Testing #Nostr and #分散グラフ today!',
      authorPubkey: me,
      nowSec: 1_760_000_100,
    });

    expect(tpl.kind).toBe(1);
    expect(tpl.content).toBe('Testing #Nostr and #分散グラフ today!');
    expect(tpl.tags).toEqual([
      ['t', 'nostr'],
      ['t', '分散グラフ'],
    ]);
  });

  it('builds NIP-10 marked root+reply tags when replying inside a thread and round-trips through extractReferences', () => {
    const parentEv = makeEvent(replyId, bob, 'Bob replied to Alice');
    const tpl = buildNoteTemplate({
      content: 'Replying to Bob inside Alice thread',
      authorPubkey: me,
      target: {
        mode: 'reply',
        event: parentEv,
        rootEventId: rootId,
        rootPubkey: alice,
      },
      nowSec: 1_760_000_200,
    });

    expect(tpl.tags).toContainEqual(['e', rootId, 'wss://yabu.me', 'root', alice]);
    expect(tpl.tags).toContainEqual(['e', replyId, 'wss://yabu.me', 'reply', bob]);
    expect(tpl.tags).toContainEqual(['p', alice]);
    expect(tpl.tags).toContainEqual(['p', bob]);
    expect(tpl.tags.filter((t) => t[0] === 'p' && t[1] === me)).toHaveLength(0);

    // Ensure RepStream's own reference parser reads the generated event cleanly
    const parsed = extractReferences({
      id: hex('9999'),
      pubkey: me,
      ...tpl,
    });
    expect(parsed.hasReply).toBe(true);
    expect(parsed.edges.map((e) => [e.dst_event_id, e.edge_type, e.dst_pubkey])).toEqual([
      [rootId, 'root', alice],
      [replyId, 'reply', bob],
    ]);
  });

  it('builds NIP-10 single root tag when replying directly to a root post', () => {
    const rootEv = makeEvent(rootId, alice, 'Alice original note');
    const tpl = buildNoteTemplate({
      content: 'Direct reply to root',
      authorPubkey: me,
      target: {
        mode: 'reply',
        event: rootEv,
        rootEventId: rootId,
        rootPubkey: alice,
      },
      nowSec: 1_760_000_250,
    });

    expect(tpl.tags).toContainEqual(['e', rootId, 'wss://yabu.me', 'root', alice]);
    expect(tpl.tags.filter((t) => t[0] === 'e')).toHaveLength(1);
    expect(tpl.tags).toContainEqual(['p', alice]);
  });

  it('builds NIP-18 q-tag + NIP-27 nostr:nevent1 URI for quotes', () => {
    const quotedEv = makeEvent(replyId, bob, 'Notable statement');
    const tpl = buildNoteTemplate({
      content: 'Quoting this point',
      authorPubkey: me,
      target: {
        mode: 'quote',
        event: quotedEv,
      },
      nowSec: 1_760_000_300,
    });

    expect(tpl.tags).toContainEqual(['q', replyId, 'wss://yabu.me', bob]);
    expect(tpl.tags).toContainEqual(['p', bob]);

    const match = tpl.content.match(/nostr:(nevent1[0-9a-z]+)/);
    expect(match).not.toBeNull();
    const decoded = decode(match![1]);
    expect(decoded.type).toBe('nevent');
    if (decoded.type === 'nevent') {
      expect(decoded.data.id).toBe(replyId);
      expect(decoded.data.author).toBe(bob);
    }

    const parsed = extractReferences({
      id: hex('8888'),
      pubkey: me,
      ...tpl,
    });
    expect(parsed.hasQuote).toBe(true);
    expect(parsed.edges).toHaveLength(1);
    expect(parsed.edges[0].edge_type).toBe('quote');
    expect(parsed.edges[0].dst_event_id).toBe(replyId);
    expect(parsed.edges[0].dst_pubkey).toBe(bob);
  });

  it('merges user NIP-65 write relays with RepStream observation relays cleanly', () => {
    const relays = resolvePublishRelays(['wss://custom.relay/', 'wss://yabu.me', 'http://bad']);
    expect(relays[0]).toBe('wss://custom.relay');
    expect(relays).toContain('wss://yabu.me');
    expect(relays).not.toContain('http://bad');
    expect(relays.length).toBeLessThanOrEqual(8);
  });
});
