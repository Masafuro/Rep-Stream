import { afterEach, describe, expect, it } from 'vitest';
import { extractFronts } from '../../src/core/fronts';
import { computeAuthorMetrics } from '../../src/core/pagerank';
import { DEFAULT_MATH_PARAMS, type RawNostrEvent } from '../../src/core/types';
import { ServerBackfiller } from '../backfiller';
import type { ServerConfig } from '../config';
import { SqliteEventRepository } from '../db/sqliteRepository';
import { createApp } from '../index';
import { ServerIngestor } from '../ingestor';
import { ServerScorer } from '../scorer';

const hex = (prefix: string) => prefix.padEnd(64, '0');

describe('ServerIngestor, ServerScorer & Hono APIs (M1.2 + M2)', () => {
  const repos: SqliteEventRepository[] = [];

  const setup = () => {
    const repo = new SqliteEventRepository(':memory:');
    repos.push(repo);
    const ingestor = new ServerIngestor({
      repo,
      relays: [],
      retentionDays: 14,
      isolatedRingSize: 100,
    });
    const scorer = new ServerScorer({ repo });
    const backfiller = new ServerBackfiller({ repo, ingestor, scorer });
    const config: ServerConfig = {
      port: 3000,
      host: '127.0.0.1',
      dataDir: '/tmp/unused',
      dbPath: ':memory:',
      relaysConfigPath: 'config/relays.json',
      staticDir: 'dist',
      retentionDays: 14,
      isolatedRingSize: 100,
      relays: [],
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

  it('keeps isolated posts in memory ring buffer and promotes parent to SQLite when referenced', () => {
    const { repo, ingestor } = setup();
    const now = Math.floor(Date.now() / 1000);
    const parentId = hex('a101');
    const replyId = hex('b202');
    const authorA = hex('aaaa');
    const authorB = hex('bbbb');

    const isolatedPost: RawNostrEvent = {
      id: parentId,
      pubkey: authorA,
      created_at: now - 30,
      kind: 1,
      tags: [],
      content: 'Initial standalone thought that might spark a debate later.',
    };
    ingestor.ingestRawEvent(isolatedPost, 'wss://yabu.me');
    ingestor.flushNow();

    expect(repo.getStorageSummary(now).totalEvents).toBe(0);
    expect(repo.getStorageSummary(now).recent1h.isolatedCount).toBe(1);
    expect(ingestor.getStatus().isolatedBufferCount).toBe(1);

    const replyPost: RawNostrEvent = {
      id: replyId,
      pubkey: authorB,
      created_at: now - 5,
      kind: 1,
      tags: [['e', parentId, 'wss://yabu.me', 'root']],
      content: 'Counter-argument referencing the standalone post!',
    };
    ingestor.ingestRawEvent(replyPost, 'wss://yabu.me');
    ingestor.flushNow();

    const summary = repo.getStorageSummary(now);
    expect(summary.totalEvents).toBe(2);
    expect(summary.totalEdges).toBe(1);
    expect(ingestor.getStatus().isolatedBufferCount).toBe(0);
    expect(ingestor.getStatus().promotedFromIsolatedCount).toBe(1);

    const edgeRow = repo
      ._getRawDbForTest()
      .prepare('SELECT dst_pubkey FROM edges WHERE src_event_id = ?')
      .get(replyId) as { dst_pubkey: string | null };
    expect(edgeRow.dst_pubkey).toBe(authorA);
  });

  it('matches browser core math scores and serves /api/fronts, /api/fronts/:id, /api/authors with strict validation & rate limits', async () => {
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
    scorer.recompute();

    // Verify exact parity with direct core math calculation
    const allEvents = repo.getAllEvents();
    const allEdges = repo.getAllEdges();
    const directMetrics = computeAuthorMetrics(allEvents, allEdges, DEFAULT_MATH_PARAMS, now, 1);
    const directFronts = extractFronts(allEvents, allEdges, directMetrics, {
      window: '24h',
      region: 'all',
      model: 'E',
      params: DEFAULT_MATH_PARAMS,
      limit: 50,
      referenceTs: now - 60,
    });

    const frontsRes = await app.request('/api/fronts?window=24h&region=all&model=E');
    expect(frontsRes.status).toBe(200);
    expect(frontsRes.headers.get('cache-control')).toBe('no-store');
    const frontsBody = (await frontsRes.json()) as {
      fronts: Array<{ id: string; breakdown: { score: number; scores: Record<string, number> } }>;
    };
    expect(frontsBody.fronts).toHaveLength(1);
    expect(frontsBody.fronts[0].id).toBe(directFronts[0].id);
    expect(frontsBody.fronts[0].breakdown.score).toBeCloseTo(directFronts[0].breakdown.score, 6);
    expect(frontsBody.fronts[0].breakdown.scores.A).toBe(directFronts[0].breakdown.scores.A);
    expect(frontsBody.fronts[0].breakdown.scores.D).toBeCloseTo(
      directFronts[0].breakdown.scores.D,
      6,
    );

    // Search query works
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
    expect(detailRes.headers.get('cache-control')).toBe('no-store');
    const detailBody = (await detailRes.json()) as { events: unknown[]; edges: unknown[] };
    expect(detailBody.events).toHaveLength(4);
    expect(detailBody.edges.length).toBeGreaterThanOrEqual(3);

    expect((await app.request('/api/fronts/not-hex')).status).toBe(400);
    expect((await app.request(`/api/fronts/${hex('ffff')}`)).status).toBe(404);

    // Backfill cooldown enforcement: first request succeeds (200), immediate repeat returns 429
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

    // Authors endpoint
    const authorsRes = await app.request('/api/authors?sort=rep&limit=10');
    expect(authorsRes.status).toBe(200);
    const authorsBody = (await authorsRes.json()) as { authors: unknown[] };
    expect(authorsBody.authors.length).toBe(3);
    expect((await app.request('/api/authors?sort=invalid')).status).toBe(400);

    // Single author lookup endpoint (for account sheet Rep(v))
    const singleAuthorRes = await app.request(`/api/authors/${a1}`);
    expect(singleAuthorRes.status).toBe(200);
    expect(singleAuthorRes.headers.get('cache-control')).toBe('no-store');
    const singleAuthorBody = (await singleAuthorRes.json()) as {
      pubkey: string;
      metrics: { rep_score: number } | null;
    };
    expect(singleAuthorBody.pubkey).toBe(a1);
    expect(singleAuthorBody.metrics?.rep_score).toBeGreaterThan(0);
    expect((await app.request('/api/authors/not-a-hex')).status).toBe(400);
  });

  it('serves /healthz, /api/status with security headers and no-store, and 404 JSON for unknown /api/*', async () => {
    const { app } = setup();

    const healthRes = await app.request('/healthz');
    expect(healthRes.status).toBe(200);
    expect(await healthRes.text()).toBe('ok\n');
    expect(healthRes.headers.get('cache-control')).toBe('no-store');
    expect(healthRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(healthRes.headers.get('x-frame-options')).toBe('DENY');

    const statusRes = await app.request('/api/status');
    expect(statusRes.status).toBe(200);
    expect(statusRes.headers.get('cache-control')).toBe('no-store');
    const body = (await statusRes.json()) as Record<string, unknown>;
    expect(body.service).toBe('repstream');
    expect(body.phase).toBe('M2');
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('/tmp/unused');
    expect(serialized).not.toContain('TUNNEL_TOKEN');

    const unknownApi = await app.request('/api/does-not-exist');
    expect(unknownApi.status).toBe(404);
    expect(await unknownApi.json()).toEqual({ error: 'Not Found' });
  });
});
