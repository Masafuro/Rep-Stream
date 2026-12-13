import { describe, expect, it } from 'vitest';
import {
  computeCleanLength,
  detectLanguage,
  isMachinePayload,
  isValidTimestamp,
} from '../sanitize';
import { extractReferences } from '../references';
import { computeAuthorMetrics } from '../pagerank';
import { extractFronts } from '../fronts';
import { extractTrendingTerms, matchFrontWithQuery, parseSearchTerms } from '../search';
import {
  DEFAULT_MATH_PARAMS,
  type RawNostrEvent,
  type StoredEdge,
  type StoredEvent,
} from '../types';

const hex = (prefix: string) => prefix.padEnd(64, '0');

function makeStoredEvent(
  id: string,
  pubkey: string,
  createdAt: number,
  content: string,
  isIsolated: 0 | 1 = 0,
): StoredEvent {
  return {
    id,
    pubkey,
    created_at: createdAt,
    content,
    clean_len: computeCleanLength(content),
    lang: detectLanguage(content),
    is_isolated: isIsolated,
    has_reply: isIsolated ? 0 : 1,
    has_quote: 0,
    relays: ['wss://nos.lol'],
    is_backfill: 0,
    ingested_at: createdAt,
  };
}

function makeEdge(
  srcId: string,
  dstId: string,
  srcPub: string,
  dstPub: string,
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

describe('sanitize', () => {
  it('filters invalid timestamps', () => {
    const now = 1_750_000_000;
    expect(isValidTimestamp(now, now)).toBe(true);
    expect(isValidTimestamp(now + 299, now)).toBe(true);
    expect(isValidTimestamp(now + 301, now)).toBe(false);
    expect(isValidTimestamp(now - 31 * 86400, now)).toBe(false);
  });

  it('detects JSON and 40+ char Base64/Hex machine payloads without dropping human URLs', () => {
    expect(isMachinePayload('{"type":"zone_presence","id":123}')).toBe(true);
    expect(
      isMachinePayload(
        'YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXoxMjM0NTY3ODkwQUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=',
      ),
    ).toBe(true);
    expect(
      isMachinePayload(
        'ps2:U+u/IFyZaqqtSq+V72MAQw==:cWOUQtS2WbTHerW7dfQHum+hW/WpQVo6RoV1hV4GdtuS93n3OLtWXIZao8CMc0q0EmzvsExhU7vU15rhlFOdrROuW7y',
      ),
    ).toBe(true);
    expect(
      isMachinePayload(
        'Check out this essay on decentralization https://example.com/very-long-article-slug-that-exceeds-forty-characters-easily',
      ),
    ).toBe(false);
    expect(
      isMachinePayload('日本語の通常の投稿です。スペースがなくても機械ペイロードではありません。'),
    ).toBe(false);
  });

  it('detects language and computes clean_len excluding URLs, nostr URIs, and hashtags', () => {
    const jpText =
      '分散プロトコルの設計について議論しよう https://example.com/abc nostr:npub1abc #nostr #dev';
    expect(detectLanguage(jpText)).toBe('JP');
    expect(computeCleanLength(jpText)).toBe(19);

    expect(detectLanguage('Hello world #nostr')).toBe('LATIN');
    expect(detectLanguage('中文测试内容')).toBe('ZH');
    expect(detectLanguage('한국어 테스트')).toBe('KO');
    expect(detectLanguage('Привет мир')).toBe('RU');
  });
});

describe('references (NIP-10 / NIP-18)', () => {
  it('parses marked NIP-10 e-tags and NIP-18 q-tags', () => {
    const rootId = hex('aa1');
    const replyId = hex('aa2');
    const quoteId = hex('aa3');
    const authorA = hex('111');
    const authorB = hex('222');
    const authorC = hex('333');

    const raw: RawNostrEvent = {
      id: hex('bb1'),
      pubkey: authorA,
      created_at: 1_750_000_100,
      kind: 1,
      content: 'Substantive counter-argument referencing both reply and quote.',
      tags: [
        ['e', rootId, 'wss://nos.lol', 'root', authorB],
        ['e', replyId, 'wss://nos.lol', 'reply', authorC],
        ['q', quoteId, 'wss://nos.lol', authorB],
        ['t', 'Nostr'],
      ],
    };

    const res = extractReferences(raw);
    expect(res.hasReply).toBe(true);
    expect(res.hasQuote).toBe(true);
    expect(res.hashtags).toHaveLength(1);
    expect(res.hashtags[0].tag).toBe('nostr');
    expect(res.edges).toHaveLength(3);

    const byType = new Map(res.edges.map((e) => [e.edge_type, e]));
    expect(byType.get('root')?.dst_event_id).toBe(rootId);
    expect(byType.get('root')?.dst_pubkey).toBe(authorB);
    expect(byType.get('reply')?.dst_event_id).toBe(replyId);
    expect(byType.get('reply')?.dst_pubkey).toBe(authorC);
    expect(byType.get('quote')?.dst_event_id).toBe(quoteId);
    expect(byType.get('quote')?.dst_pubkey).toBe(authorB);
  });

  it('parses legacy positional NIP-10 e-tags', () => {
    const e1 = hex('c01');
    const e2 = hex('c02');
    const e3 = hex('c03');
    const raw: RawNostrEvent = {
      id: hex('c04'),
      pubkey: hex('111'),
      created_at: 1_750_000_100,
      kind: 1,
      content: 'Legacy client reply',
      tags: [
        ['e', e1],
        ['e', e2],
        ['e', e3],
      ],
    };

    const res = extractReferences(raw);
    expect(res.edges).toHaveLength(2);
    expect(res.edges.find((e) => e.edge_type === 'root')?.dst_event_id).toBe(e1);
    expect(res.edges.find((e) => e.edge_type === 'reply')?.dst_event_id).toBe(e3);
  });
});

describe('math engine (Model A/B/D/E comparison)', () => {
  it('ranks a real multi-author discourse war above self-thread, star scam, and GIF party under Model E', () => {
    const baseTs = 1_750_000_000;
    const events: StoredEvent[] = [];
    const edges: StoredEdge[] = [];

    // 1) Self-thread (1 author, 12 posts) -> Model A loves it, Model D/E score = 0
    const selfAuthor = hex('100');
    for (let i = 0; i < 12; i++) {
      const id = hex(`10${i.toString(16)}`);
      events.push(
        makeStoredEvent(
          id,
          selfAuthor,
          baseTs + i * 30,
          'Self monologue thread with many words about nothing in particular to inflate post count.',
        ),
      );
      if (i > 0) {
        const prev = hex(`10${(i - 1).toString(16)}`);
        edges.push(makeEdge(id, prev, selfAuthor, selfAuthor, 'reply', baseTs + i * 30));
      }
    }

    // 2) Star-shaped scam reply spam (1 scammer replying to 10 victims, bidir=0, alt=1)
    const scammer = hex('200');
    const scamRoot = hex('299');
    const victim0 = hex('201');
    events.push(
      makeStoredEvent(
        scamRoot,
        victim0,
        baseTs,
        'Discussing protocol upgrades and relay performance across distributed networks.',
      ),
    );
    for (let i = 1; i <= 8; i++) {
      const replyId = hex(`21${i}`);
      events.push(
        makeStoredEvent(
          replyId,
          scammer,
          baseTs + i * 5,
          'Claim your free ETH giveaway right now by visiting our amazing verified website!',
        ),
      );
      edges.push(makeEdge(replyId, scamRoot, scammer, victim0, 'reply', baseTs + i * 5));
    }

    // 3) GIF / emoji short party (4 authors, bidirectional, but short clean_len < 35)
    const gifAuthors = [hex('301'), hex('302'), hex('303'), hex('304')];
    const gifIds = [hex('311'), hex('312'), hex('313'), hex('314'), hex('315'), hex('316')];
    const gifBodies = [
      'gm! https://media.giphy.com/1.gif',
      'haha 🔥 https://media.giphy.com/2.gif',
      'lol 😂',
      'lets go 🚀',
      'nice! 👍',
      'gm gm ☀️',
    ];
    for (let i = 0; i < gifIds.length; i++) {
      const author = gifAuthors[i % gifAuthors.length];
      events.push(makeStoredEvent(gifIds[i], author, baseTs + i * 60, gifBodies[i]));
      if (i > 0) {
        const parentAuthor = gifAuthors[(i - 1) % gifAuthors.length];
        edges.push(makeEdge(gifIds[i], gifIds[i - 1], author, parentAuthor, 'reply', baseTs + i * 60));
      }
    }
    // Add mutual exchange between 301 & 302 and non-hub 303 & 304
    edges.push(makeEdge(gifIds[2], gifIds[0], gifAuthors[2], gifAuthors[0], 'reply', baseTs + 120));
    edges.push(makeEdge(gifIds[3], gifIds[2], gifAuthors[3], gifAuthors[2], 'reply', baseTs + 180));

    // 4) Real discourse war (4 substantive debaters, mutual exchanges, non-hub pairs, quote)
    const debaters = [hex('401'), hex('402'), hex('403'), hex('404')];
    const warIds = [hex('411'), hex('412'), hex('413'), hex('414'), hex('415'), hex('416')];
    const warBodies = [
      'Pure chronological timelines fail at scale because spam bots dominate volume without structural cost.',
      'Counterpoint: algorithmic ranking introduces centralized bias unless the graph formula is transparent and auditable.',
      'That is why open PageRank with pair-logarithmic saturation matters: anyone can verify the math locally.',
      'Even saturated PageRank can be gamed by concierge AI bots unless you measure non-hub mesh connectivity.',
      'Agreed, combining non-hub pairs with bidirectional reply geometry separates genuine debate from star-shaped broadcasts.',
      'Quoting this whole thread because the distinction between counting likes and computing graph topology is crucial.',
    ];
    for (let i = 0; i < warIds.length; i++) {
      const author = debaters[i % debaters.length];
      events.push(makeStoredEvent(warIds[i], author, baseTs + i * 120, warBodies[i]));
      if (i > 0) {
        const parentAuthor = debaters[(i - 1) % debaters.length];
        const edgeType = i === warIds.length - 1 ? 'quote' : 'reply';
        edges.push(
          makeEdge(warIds[i], warIds[i - 1], author, parentAuthor, edgeType, baseTs + i * 120),
        );
      }
    }
    // Mutual back-and-forth between debater 0 and 1, plus non-hub exchange 2 <-> 3
    edges.push(makeEdge(warIds[4], warIds[1], debaters[0], debaters[1], 'reply', baseTs + 480));
    edges.push(makeEdge(warIds[3], warIds[2], debaters[3], debaters[2], 'reply', baseTs + 360));
    edges.push(makeEdge(warIds[2], warIds[3], debaters[2], debaters[3], 'reply', baseTs + 400));

    const authorMetrics = computeAuthorMetrics(
      events,
      edges,
      DEFAULT_MATH_PARAMS,
      baseTs + 1000,
    );

    const frontsE = extractFronts(events, edges, authorMetrics, {
      window: 'all',
      region: 'all',
      model: 'E',
      params: DEFAULT_MATH_PARAMS,
    });

    const findFrontByEvent = (list: typeof frontsE, evId: string) =>
      list.find((f) => f.eventIds.includes(evId));

    const selfFront = findFrontByEvent(frontsE, hex('100'));
    const scamFront = findFrontByEvent(frontsE, scamRoot);
    const gifFront = findFrontByEvent(frontsE, gifIds[0]);
    const warFront = findFrontByEvent(frontsE, warIds[0]);

    expect(selfFront).toBeDefined();
    expect(scamFront).toBeDefined();
    expect(gifFront).toBeDefined();
    expect(warFront).toBeDefined();

    // Self-thread has 0 combat score under Model D and E
    expect(selfFront!.breakdown.scores.A).toBe(12);
    expect(selfFront!.breakdown.k_combat).toBe(0);
    expect(selfFront!.breakdown.scores.E).toBe(0);

    // Scam star thread has bidir=0, nonHub=0, alt=1
    expect(scamFront!.breakdown.bidir_pairs).toBe(0);
    expect(scamFront!.breakdown.non_hub_pairs).toBe(0);
    expect(scamFront!.breakdown.max_alt_depth).toBe(1);

    // Real discourse war is #1 under Model E, decisively beating GIF party and scam
    expect(frontsE[0].id).toBe(warFront!.id);
    expect(warFront!.breakdown.scores.E).toBeGreaterThan(gifFront!.breakdown.scores.E * 10);
    expect(warFront!.breakdown.scores.E).toBeGreaterThan(scamFront!.breakdown.scores.E * 10);
    expect(warFront!.breakdown.bidir_pairs).toBeGreaterThanOrEqual(1);
    expect(warFront!.breakdown.non_hub_pairs).toBeGreaterThanOrEqual(1);
    expect(warFront!.breakdown.quote_edges).toBe(1);
  });

  it('applies bot_damp to instant-reply zero-clustering bots', () => {
    const baseTs = 1_750_000_000;
    const bot = hex('900');
    const users = [hex('901'), hex('902'), hex('903')];
    const events: StoredEvent[] = [];
    const edges: StoredEdge[] = [];

    users.forEach((u, i) => {
      const askId = hex(`91${i}`);
      const ansId = hex(`92${i}`);
      events.push(makeStoredEvent(askId, u, baseTs + i * 100, 'Hey bot, answer my question please.'));
      // Bot replies within 2 seconds; users do not interact with each other -> clustering = 0
      events.push(makeStoredEvent(ansId, bot, baseTs + i * 100 + 2, 'Automated instant response!'));
      edges.push(makeEdge(ansId, askId, bot, u, 'reply', baseTs + i * 100 + 2));
      edges.push(makeEdge(askId, ansId, u, bot, 'reply', baseTs + i * 100 + 30));
    });

    const noDamp = computeAuthorMetrics(events, edges, { ...DEFAULT_MATH_PARAMS, bot_damp: false }, baseTs + 500);
    const withDamp = computeAuthorMetrics(events, edges, { ...DEFAULT_MATH_PARAMS, bot_damp: true }, baseTs + 500);

    const botNoDamp = noDamp.get(bot)!;
    const botWithDamp = withDamp.get(bot)!;

    expect(botNoDamp.clustering).toBe(0);
    expect(botNoDamp.med_reply_delay).toBe(2);
    expect(botWithDamp.rep_score).toBeLessThan(botNoDamp.rep_score * 0.25);
  });

  it('respects quote_merge toggle for weakly connected component merging', () => {
    const baseTs = 1_750_000_000;
    const a = hex('501');
    const b = hex('502');
    const c = hex('503');
    const d = hex('504');

    const events = [
      makeStoredEvent(hex('511'), a, baseTs, 'Thread one root post with substantial explanation text.'),
      makeStoredEvent(hex('512'), b, baseTs + 60, 'Thread one reply with substantial explanation text.'),
      makeStoredEvent(hex('521'), c, baseTs + 120, 'Thread two root post quoting thread one for discussion.'),
      makeStoredEvent(hex('522'), d, baseTs + 180, 'Thread two reply continuing the second discussion.'),
    ];
    const edges = [
      makeEdge(hex('512'), hex('511'), b, a, 'reply', baseTs + 60),
      makeEdge(hex('521'), hex('511'), c, a, 'quote', baseTs + 120),
      makeEdge(hex('522'), hex('521'), d, c, 'reply', baseTs + 180),
    ];

    const metrics = computeAuthorMetrics(events, edges, DEFAULT_MATH_PARAMS, baseTs + 300);
    const merged = extractFronts(events, edges, metrics, {
      window: 'all',
      region: 'all',
      model: 'E',
      params: { ...DEFAULT_MATH_PARAMS, quote_merge: true },
    });
    const split = extractFronts(events, edges, metrics, {
      window: 'all',
      region: 'all',
      model: 'E',
      params: { ...DEFAULT_MATH_PARAMS, quote_merge: false },
    });

    expect(merged).toHaveLength(1);
    expect(merged[0].eventIds).toHaveLength(4);
    expect(split).toHaveLength(2);
  });
});

describe('front search & trending terms', () => {
  it('matches fronts across multiple posts with AND semantics and builds focused excerpts', () => {
    const baseTs = 1_750_000_000;
    const events = [
      makeStoredEvent(
        hex('701'),
        hex('801'),
        baseTs,
        'Bitcoin scaling debates always come back to decentralization tradeoffs.',
      ),
      makeStoredEvent(
        hex('702'),
        hex('802'),
        baseTs + 60,
        'Yes, Lightning routing liquidity is the real bottleneck right now.',
      ),
    ];

    const terms = parseSearchTerms('bitcoin lightning');
    const hit = matchFrontWithQuery(events, terms);
    expect(hit.matched).toBe(true);
    expect(hit.matchedPostCount).toBe(2);
    expect(hit.matchedSnippet).toBeDefined();

    const miss = matchFrontWithQuery(events, parseSearchTerms('bitcoin ethereum'));
    expect(miss.matched).toBe(false);
  });

  it('extracts trending hashtags and terms appearing in multiple fronts', () => {
    const baseTs = 1_750_000_000;
    const f1 = [makeStoredEvent(hex('711'), hex('801'), baseTs, 'Discussing protocol design #nostr')];
    const f2 = [makeStoredEvent(hex('712'), hex('802'), baseTs, 'Another protocol thread #nostr')];
    const tags = new Map<string, string[]>([
      [hex('711'), ['nostr']],
      [hex('712'), ['nostr']],
    ]);

    const trending = extractTrendingTerms([f1, f2], tags, 5);
    expect(trending.some((t) => t.term === '#nostr')).toBe(true);
    expect(trending.some((t) => t.term === 'protocol')).toBe(true);
  });

  it('collapses 100-key disposable sybil reply swarm to zero Rep while preserving real bidirectional discourse', () => {
    const baseTs = 1_750_000_000;
    const humanA = hex('a001');
    const humanB = hex('a002');
    const humanC = hex('a003');
    const seoBot = hex('b001');

    const events: StoredEvent[] = [
      makeStoredEvent(hex('e001'), humanA, baseTs, 'Real human thesis on open protocols.'),
      makeStoredEvent(hex('e002'), humanB, baseTs + 60, 'Thoughtful reply to human A.'),
      makeStoredEvent(hex('e003'), humanA, baseTs + 120, 'Follow-up counterargument to human B.'),
      makeStoredEvent(hex('e004'), humanC, baseTs + 180, 'Third human joining the discussion.'),
      makeStoredEvent(hex('e005'), humanB, baseTs + 240, 'Responding to human C as well.'),
      makeStoredEvent(hex('s001'), seoBot, baseTs, '#SEO https://spam.example.com'),
    ];
    const edges: StoredEdge[] = [
      makeEdge(hex('e002'), hex('e001'), humanB, humanA, 'reply', baseTs + 60),
      makeEdge(hex('e003'), hex('e002'), humanA, humanB, 'reply', baseTs + 120),
      makeEdge(hex('e004'), hex('e002'), humanC, humanB, 'reply', baseTs + 180),
      makeEdge(hex('e005'), hex('e004'), humanB, humanC, 'reply', baseTs + 240),
    ];

    // 100 disposable sybil keys (inDeg=0, bidir=0) all reply to seoBot
    for (let i = 0; i < 100; i++) {
      const sybilPk = `c${i.toString(16).padStart(4, '0')}`.padEnd(64, '0');
      const sybilEv = `d${i.toString(16).padStart(4, '0')}`.padEnd(64, '0');
      events.push(
        makeStoredEvent(sybilEv, sybilPk, baseTs + 300 + i, 'ETH Airdrop Claim Now!'),
      );
      edges.push(makeEdge(sybilEv, hex('s001'), sybilPk, seoBot, 'reply', baseTs + 300 + i));
    }

    const metrics = computeAuthorMetrics(events, edges, DEFAULT_MATH_PARAMS, baseTs + 1000, 14);
    const repHumanA = metrics.get(humanA)?.rep_score ?? 0;
    const repHumanB = metrics.get(humanB)?.rep_score ?? 0;
    const repSeoBot = metrics.get(seoBot)?.rep_score ?? 0;

    expect(repHumanA).toBeGreaterThan(0.5);
    expect(repHumanB).toBeGreaterThan(0.5);
    expect(repSeoBot).toBe(0);
  });
});
