import { afterEach, describe, expect, it } from 'vitest';
import { extractFronts, extractFrontsForRegions } from '../../src/core/fronts';
import { computeAuthorMetrics } from '../../src/core/pagerank';
import { DEFAULT_MATH_PARAMS, type RawNostrEvent } from '../../src/core/types';
import { ServerBackfiller } from '../backfiller';
import type { ServerConfig } from '../config';
import { SqliteEventRepository } from '../db/sqliteRepository';
import { createApp } from '../index';
import { MAX_EVENT_CONTENT_CHARS, MAX_EVENT_HASHTAGS, ServerIngestor } from '../ingestor';
import { resolveDefaultParams, ServerScorer } from '../scorer';

const hex = (prefix: string) => prefix.padEnd(64, '0');

describe('ServerIngestor, ServerScorer, Backfiller & Hono APIs (v2)', () => {
  const repos: SqliteEventRepository[] = [];

  const setup = (relays: ServerConfig['relays'] = []) => {
    const repo = new SqliteEventRepository(':memory:');
    repos.push(repo);
    const ingestor = new ServerIngestor({
      repo,
      relays,
      retentionDays: 14,
      isolatedRingSize: 100,
    });
    let backfillerRef: ServerBackfiller | null = null;
    const scorer = new ServerScorer({
      repo,
      getChangeSeq: () => ingestor.getIngestSeq() + (backfillerRef?.getBackfillSeq() ?? 0),
    });
    const backfiller = new ServerBackfiller({ repo, ingestor, scorer });
    backfillerRef = backfiller;

    const config: ServerConfig = {
      port: 3000,
      host: '127.0.0.1',
      dataDir: '/tmp/unused',
      dbPath: ':memory:',
      relaysConfigPath: 'config/relays.json',
      staticDir: 'dist',
      retentionDays: 14,
      isolatedRingSize: 100,
      relays,
    };
    const app = createApp({
      config,
      repo,
      ingestor,
      scorer,
      backfiller,
      startedAtSec: Math.floor(Date.now() / 1000) - 10,
    });
    return { repo, ingestor, scorer, backfiller, app };
  };

  afterEach(() => {
    while (repos.length > 0) {
      repos.pop()?.close();
    }
  });

  it('keeps isolated posts in memory ring buffer, promotes on ref, deduplicates across relays, and enforces physical caps', () => {
    const { repo, ingestor } = setup();
    const now = Math.floor(Date.now() / 1000);
    const parentId = hex('a101');
    const replyId = hex('b202');
    const hugeId = hex('c303');
    const authorA = hex('aaaa');
    const authorB = hex('bbbb');

    // Oversized event (>8192 chars) must be dropped without entering SQLite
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

    const isolatedPost: RawNostrEvent = {
      id: parentId.toUpperCase(), // verify lowercase normalization
      pubkey: authorA.toUpperCase(),
      created_at: now - 30,
      kind: 1,
      tags: [],
      content: 'Initial standalone thought that might spark a debate later.',
    };
    ingestor.ingestRawEvent(isolatedPost, 'wss://yabu.me');
    // Duplicate delivery from second relay must be deduplicated in memory
    ingestor.ingestRawEvent(isolatedPost, 'wss://nos.lol');
    ingestor.flushNow();

    expect(repo.getStorageSummary(now).totalEvents).toBe(0);
    expect(repo.getStorageSummary(now).recent1h.isolatedCount).toBe(1);
    expect(repo.getStorageSummary(now).recent1h.duplicateSkipped).toBe(1);
    expect(repo.getStorageSummary(now).recent1h.oversizedDropped).toBe(1);
    expect(ingestor.getStatus().isolatedBufferCount).toBe(1);

    const manyTags: string[][] = [['e', parentId, 'wss://yabu.me', 'root']];
    for (let i = 0; i < 20; i++) manyTags.push(['t', `tag${i}`]);

    const replyPost: RawNostrEvent = {
      id: replyId,
      pubkey: authorB,
      created_at: now - 5,
      kind: 1,
      tags: manyTags,
      content: 'Counter-argument referencing the standalone post!',
    };
    ingestor.ingestRawEvent(replyPost, 'wss://yabu.me');
    ingestor.flushNow();

    const summary = repo.getStorageSummary(now);
    expect(summary.totalEvents).toBe(2);
    expect(summary.totalEdges).toBe(1);
    expect(repo.getAllHashtags()).toHaveLength(MAX_EVENT_HASHTAGS);
    expect(ingestor.getStatus().isolatedBufferCount).toBe(0);
    expect(ingestor.getStatus().promotedFromIsolatedCount).toBe(1);

    const edgeRow = repo
      ._getRawDbForTest()
      .prepare('SELECT dst_pubkey FROM edges WHERE src_event_id = ?')
      .get(replyId) as { dst_pubkey: string | null };
    expect(edgeRow.dst_pubkey).toBe(authorA);
  });

  it('matches browser core math, populates med_reply_delay, skips idle ticks, and enforces API validation', async () => {
    const { repo, ingestor, scorer, app } = setup();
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
    ingestor.flushNow();
    scorer.recompute('full');

    // Verify dirty-flag idle tick skips completely when ingestSeq has not advanced
    const ranIdle = await scorer.runScheduledTick(false);
    expect(ranIdle).toBe(false);
    expect(scorer.getStatus().skippedIdleTicks).toBe(1);

    // Verify single-pass extractFrontsForRegions parity against extractFronts
    const allEvents = repo.getAllEvents();
    const allEdges = repo.getAllEdges();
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

    // Verify med_reply_delay is populated in author_metrics (e2 replied to e1 after 80s)
    expect(repo.getAuthorMetric(a2)?.med_reply_delay).toBe(80);
    expect(repo.getAuthorMetric(a1)?.med_reply_delay).toBe(80);

    const frontsRes = await app.request('/api/fronts?window=24h&region=all&model=E');
    expect(frontsRes.status).toBe(200);
    expect(frontsRes.headers.get('cache-control')).toBe('no-store');
    const frontsBody = (await frontsRes.json()) as {
      fronts: Array<{ id: string; breakdown: { score: number; scores: Record<string, number> } }>;
    };
    expect(frontsBody.fronts).toHaveLength(1);
    expect(frontsBody.fronts[0].id).toBe(multi.all[0].id);
    expect(frontsBody.fronts[0].breakdown.score).toBeCloseTo(multi.all[0].breakdown.score, 6);

    // Search query works via External-Content FTS5
    const searchRes = await app.request('/api/fronts?window=14d&q=fragmentation');
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as { fronts: unknown[] };
    expect(searchBody.fronts).toHaveLength(1);

    // Invalid query parameters rejected with 400
    expect((await app.request('/api/fronts?window=999y')).status).toBe(400);
    expect((await app.request('/api/fronts?region=mars')).status).toBe(400);
    expect((await app.request('/api/fronts?model=Z')).status).toBe(400);
    expect((await app.request('/api/fronts?limit=0')).status).toBe(400);

    // Front detail endpoint
    const frontId = frontsBody.fronts[0].id;
    const detailRes = await app.request(`/api/fronts/${frontId}`);
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as { events: unknown[]; edges: unknown[] };
    expect(detailBody.events).toHaveLength(4);
    expect(detailBody.edges.length).toBeGreaterThanOrEqual(3);

    expect((await app.request('/api/fronts/not-hex')).status).toBe(400);
    expect((await app.request(`/api/fronts/${hex('ffff')}`)).status).toBe(404);

    // Backfill cooldown enforcement in offline/0-relay test mode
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
    expect((await app.request('/api/authors?sort=invalid')).status).toBe(400);

    // Single author lookup endpoint
    const singleAuthorRes = await app.request(`/api/authors/${a1}`);
    expect(singleAuthorRes.status).toBe(200);
    const singleAuthorBody = (await singleAuthorRes.json()) as {
      pubkey: string;
      metrics: { rep_score: number; med_reply_delay: number | null } | null;
    };
    expect(singleAuthorBody.pubkey).toBe(a1);
    expect(singleAuthorBody.metrics?.rep_score).toBeGreaterThan(0);
    expect(singleAuthorBody.metrics?.med_reply_delay).toBe(80);
    expect((await app.request('/api/authors/not-a-hex')).status).toBe(400);
  });

  it('returns 503 on /readyz and POST /api/fronts/:id/backfill when enabled relays are all disconnected', async () => {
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

    // Pool not started -> 0 open relays -> health=down -> /readyz=503
    const readyRes = await app.request('/readyz');
    expect(readyRes.status).toBe(503);

    const statusRes = await app.request('/api/status');
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as { phase: string; health: string };
    expect(statusBody.phase).toBe('v2');
    expect(statusBody.health).toBe('down');

    // Backfill must return 503 without consuming cooldown
    const bf1 = await app.request(`/api/fronts/${hex('e101')}/backfill`, { method: 'POST' });
    expect(bf1.status).toBe(503);
    const bf2 = await app.request(`/api/fronts/${hex('e101')}/backfill`, { method: 'POST' });
    expect(bf2.status).toBe(503);
  });

  it('serves /healthz, /readyz, /api/status with security headers and 404 JSON for unknown /api/*', async () => {
    const { app } = setup();

    const healthRes = await app.request('/healthz');
    expect(healthRes.status).toBe(200);
    expect(await healthRes.text()).toBe('ok\n');
    expect(healthRes.headers.get('cache-control')).toBe('no-store');
    expect(healthRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(healthRes.headers.get('x-frame-options')).toBe('DENY');

    const readyRes = await app.request('/readyz');
    expect(readyRes.status).toBe(200);

    const statusRes = await app.request('/api/status');
    expect(statusRes.status).toBe(200);
    const body = (await statusRes.json()) as Record<string, unknown>;
    expect(body.service).toBe('repstream');
    expect(body.phase).toBe('v2');
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('/tmp/unused');
    expect(serialized).not.toContain('TUNNEL_TOKEN');

    const unknownApi = await app.request('/api/does-not-exist');
    expect(unknownApi.status).toBe(404);
    expect(await unknownApi.json()).toEqual({ error: 'Not Found' });
  });
});
