import { describe, expect, it } from 'vitest';
import { extractFronts, extractFrontsForRegions } from '../../src/core/fronts';
import { computeAuthorMetrics } from '../../src/core/pagerank';
import { DEFAULT_MATH_PARAMS, type RawNostrEvent } from '../../src/core/types';
import { ServerBackfiller } from '../backfiller';
import type { ServerConfig } from '../config';
import { createApp } from '../index';
import { MAX_EVENT_CONTENT_CHARS, ServerIngestor } from '../ingestor';
import { resolveDefaultParams, ServerScorer } from '../scorer';
import { MemoryStore } from '../store/memoryStore';

const hex = (prefix: string) => prefix.padEnd(64, '0');

describe('RepStream v3 Zero-Disk Ingestor, Scorer, Backfiller & Hono APIs', () => {
  const setup = (relays: ServerConfig['relays'] = []) => {
    const store = new MemoryStore({ maxHotEvents: 15_000 });
    const ingestor = new ServerIngestor({
      store,
      relays,
      retentionDays: 14,
      isolatedRingSize: 1000,
      unlinkedRingSize: 1000,
    });
    const scorer = new ServerScorer({ store });
    const backfiller = new ServerBackfiller({ store, ingestor, scorer });

    const config: ServerConfig = {
      port: 3000,
      host: '127.0.0.1',
      relaysConfigPath: 'config/relays.json',
      staticDir: 'dist',
      retentionDays: 14,
      isolatedRingSize: 1000,
      unlinkedRingSize: 1000,
      maxHotEvents: 15_000,
      relays,
    };
    const app = createApp({
      config,
      store,
      ingestor,
      scorer,
      backfiller,
      startedAtSec: Math.floor(Date.now() / 1000) - 10,
    });
    return { store, ingestor, scorer, backfiller, app };
  };

  it('holds isolated and unlinked one-way spam in memory rings, promotes on ref, deduplicates, and caps size', () => {
    const { store, ingestor } = setup();
    const now = Math.floor(Date.now() / 1000);
    const parentId = hex('a101');
    const replyId = hex('b202');
    const hugeId = hex('c303');
    const authorA = hex('aaaa');
    const authorB = hex('bbbb');

    // Oversized event (>8192 chars) dropped
    ingestor.ingestRawEvent(
      {
        id: hugeId,
        pubkey: authorA,
        created_at: now - 40,
        kind: 1,
        tags: [['e', parentId, '', 'root']],
        content: 'x'.repeat(MAX_EVENT_CONTENT_CHARS + 50),
      },
      'wss://nos.lol',
    );

    // 500 unlinked one-way airdrop spam replies (unknown parent, no dst_pubkey hint) -> must NEVER enter hotEvents!
    for (let i = 0; i < 500; i++) {
      const n = i.toString(16).padStart(4, '0');
      const spamId = hex(`aa${n}`);
      const spamPk = hex(`bb${n}`);
      const fakeTarget = hex(`cc${n}`);
      ingestor.ingestRawEvent(
        {
          id: spamId,
          pubkey: spamPk,
          created_at: now - 35,
          kind: 1,
          tags: [
            ['e', fakeTarget, '', 'root'],
            ['t', 'airdrop'],
            ['t', 'eth'],
          ],
          content: 'Free ETH Airdrop claim now!',
        },
        'wss://relay.primal.net',
      );
    }
    expect(store.getHotEventCount()).toBe(0);
    expect(ingestor.getStatus().unlinkedBufferCount).toBe(500);

    // Standalone isolated post held in isolatedRing + duplicate from 2nd relay deduplicated
    const isolatedPost: RawNostrEvent = {
      id: parentId.toUpperCase(),
      pubkey: authorA.toUpperCase(),
      created_at: now - 30,
      kind: 1,
      tags: [],
      content: 'Initial standalone thought that sparks a real conversation.',
    };
    ingestor.ingestRawEvent(isolatedPost, 'wss://yabu.me');
    ingestor.ingestRawEvent(isolatedPost, 'wss://nos.lol');

    expect(store.getHotEventCount()).toBe(0);
    expect(store.getSummary(now).recent1h.isolatedCount).toBe(1);
    expect(store.getSummary(now).recent1h.duplicateSkipped).toBe(1);
    expect(store.getSummary(now).recent1h.oversizedDropped).toBe(1);
    expect(store.getSummary(now).recent1h.unlinkedHeld).toBe(500);

    // Genuine reply referencing the isolated post promotes BOTH into MemoryStore
    ingestor.ingestRawEvent(
      {
        id: replyId,
        pubkey: authorB,
        created_at: now - 5,
        kind: 1,
        tags: [['e', parentId, 'wss://yabu.me', 'root']],
        content: 'Counter-argument referencing the standalone post!',
      },
      'wss://yabu.me',
    );

    const summary = store.getSummary(now);
    expect(summary.hotEvents).toBe(2);
    expect(summary.totalEdges).toBe(1);
    expect(ingestor.getStatus().isolatedBufferCount).toBe(0);
    expect(ingestor.getStatus().promotedFromIsolatedCount).toBe(1);
  });

  it('matches browser core math, populates med_reply_delay, skips idle ticks, and serves all APIs cleanly', async () => {
    const { store, ingestor, scorer, app } = setup();
    const now = Math.floor(Date.now() / 1000);

    const a1 = hex('1111');
    const a2 = hex('2222');
    const a3 = hex('3333');
    const e1 = hex('e101');
    const e2 = hex('e202');
    const e3 = hex('e303');
    const e4 = hex('e404');

    const rawEvents: RawNostrEvent[] = [
      {
        id: e1,
        pubkey: a1,
        created_at: now - 300,
        kind: 1,
        tags: [],
        content: 'Decentralized reference graphs should replace opaque engagement feeds.',
      },
      {
        id: e2,
        pubkey: a2,
        created_at: now - 220,
        kind: 1,
        tags: [['e', e1, 'wss://nos.lol', 'root']],
        content: 'Counterpoint: latency and relay fragmentation make graph completeness hard.',
      },
      {
        id: e3,
        pubkey: a1,
        created_at: now - 140,
        kind: 1,
        tags: [
          ['e', e1, 'wss://nos.lol', 'root'],
          ['e', e2, 'wss://nos.lol', 'reply'],
        ],
        content: 'True, which is why a 14-day sliding window plus polite backfilling helps.',
      },
      {
        id: e4,
        pubkey: a3,
        created_at: now - 60,
        kind: 1,
        tags: [['q', e2, 'wss://nos.lol', a2]],
        content: 'Quoting this relay fragmentation argument because it affects Japanese relays too.',
      },
    ];

    for (const raw of rawEvents) {
      ingestor.ingestRawEvent(raw, 'wss://nos.lol');
    }
    scorer.recompute('full');

    // Dirty-flag idle skip
    expect(scorer.runScheduledTick(false)).toBe(false);
    expect(scorer.getStatus().skippedIdleTicks).toBe(1);

    // Exact parity with direct core math
    const allEvents = store.getAllHotEvents();
    const allEdges = store.getAllHotEdges();
    const directMetrics = computeAuthorMetrics(allEvents, allEdges, DEFAULT_MATH_PARAMS, now, 1);
    const multi = extractFrontsForRegions(allEvents, allEdges, directMetrics, {
      window: '24h',
      regions: ['all', 'jp', 'global'],
      model: 'E',
      paramsForRegion: resolveDefaultParams,
      limit: 50,
      referenceTs: now,
    });
    for (const reg of ['all', 'jp', 'global'] as const) {
      const single = extractFronts(allEvents, allEdges, directMetrics, {
        window: '24h',
        region: reg,
        model: 'E',
        params: resolveDefaultParams(reg),
        limit: 50,
        referenceTs: now,
      });
      expect(multi[reg].length).toBe(single.length);
      if (single.length > 0) {
        expect(multi[reg][0].id).toBe(single[0].id);
        expect(multi[reg][0].breakdown.score).toBeCloseTo(single[0].breakdown.score, 6);
      }
    }

    // med_reply_delay populated
    expect(store.getAuthorMetric(a2)?.med_reply_delay).toBe(80);
    expect(store.getAuthorMetric(a1)?.med_reply_delay).toBe(80);

    // Top 7d/14d front events automatically pinned
    expect(store.getSummary(now).pinnedEvents).toBe(4);

    // API checks
    const frontsRes = await app.request('/api/fronts?window=24h&region=all&model=E');
    expect(frontsRes.status).toBe(200);
    const frontsBody = (await frontsRes.json()) as {
      fronts: Array<{ id: string; breakdown: { score: number } }>;
    };
    expect(frontsBody.fronts).toHaveLength(1);
    expect(frontsBody.fronts[0].breakdown.score).toBeCloseTo(multi.all[0].breakdown.score, 6);

    // In-memory search works
    const searchRes = await app.request('/api/fronts?window=14d&q=fragmentation');
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as { fronts: unknown[] };
    expect(searchBody.fronts).toHaveLength(1);

    // Validation & detail
    expect((await app.request('/api/fronts?window=999y')).status).toBe(400);
    expect((await app.request('/api/fronts/not-hex')).status).toBe(400);
    expect((await app.request(`/api/fronts/${hex('ffff')}`)).status).toBe(404);

    const frontId = frontsBody.fronts[0].id;
    const detailRes = await app.request(`/api/fronts/${frontId}`);
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as { events: unknown[]; edges: unknown[] };
    expect(detailBody.events).toHaveLength(4);

    // Backfill cooldown
    const bf1 = await app.request(`/api/fronts/${frontId}/backfill`, {
      method: 'POST',
      headers: { 'cf-connecting-ip': '203.0.113.10' },
    });
    expect(bf1.status).toBe(200);
    const bf2 = await app.request(`/api/fronts/${frontId}/backfill`, {
      method: 'POST',
      headers: { 'cf-connecting-ip': '203.0.113.10' },
    });
    expect(bf2.status).toBe(429);

    // Authors endpoint including delay sort
    const authorsRes = await app.request('/api/authors?sort=delay&limit=10');
    expect(authorsRes.status).toBe(200);
    const authorsBody = (await authorsRes.json()) as {
      authors: Array<{ pubkey: string; med_reply_delay: number | null }>;
    };
    expect(authorsBody.authors.length).toBe(3);
    expect(authorsBody.authors[0].med_reply_delay).toBe(80);
  });

  it('returns 503 on /readyz and backfill when active relays are down, and exposes v3 telemetry', async () => {
    const { app } = setup([
      {
        url: 'wss://offline.invalid',
        label: 'offline',
        region: 'global',
        enabled: true,
        initialPages: 0,
        digPages: 0,
      },
    ]);

    expect((await app.request('/readyz')).status).toBe(503);
    const statusRes = await app.request('/api/status');
    expect(statusRes.status).toBe(200);
    const body = (await statusRes.json()) as {
      phase: string;
      storageMode: string;
      health: string;
      relays: Array<{ ecologyState: string }>;
    };
    expect(body.phase).toBe('v3');
    expect(body.storageMode).toContain('zero-disk');
    expect(body.health).toBe('down');
    expect(body.relays[0].ecologyState).toBe('active');

    // Backfill returns 503 without consuming cooldown
    expect((await app.request(`/api/fronts/${hex('e101')}/backfill`, { method: 'POST' })).status).toBe(503);
    expect((await app.request(`/api/fronts/${hex('e101')}/backfill`, { method: 'POST' })).status).toBe(503);

    // Healthz and unknown API 404
    const healthRes = await app.request('/healthz');
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect((await app.request('/api/does-not-exist')).status).toBe(404);
  });
});
