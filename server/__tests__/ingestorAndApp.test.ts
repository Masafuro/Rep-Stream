import { afterEach, describe, expect, it } from 'vitest';
import type { RawNostrEvent } from '../../src/core/types';
import { SqliteEventRepository } from '../db/sqliteRepository';
import { ServerIngestor } from '../ingestor';
import { createApp } from '../index';
import type { ServerConfig } from '../config';

const hex = (prefix: string) => prefix.padEnd(64, '0');

describe('ServerIngestor & Hono App (M1.2)', () => {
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
      startedAtSec: Math.floor(Date.now() / 1000) - 10,
    });
    return { repo, ingestor, app };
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

    // Isolated post must NOT be written to SQLite yet, only buffered in memory
    expect(repo.getStorageSummary(now).totalEvents).toBe(0);
    expect(repo.getStorageSummary(now).recent1h.isolatedCount).toBe(1);
    expect(ingestor.getStatus().isolatedBufferCount).toBe(1);

    // Another author replies to the isolated post -> parent must be promoted to SQLite alongside the reply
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

    // Edge dst_pubkey must be resolved automatically from the promoted parent
    const edgeRow = repo
      ._getRawDbForTest()
      .prepare('SELECT dst_pubkey FROM edges WHERE src_event_id = ?')
      .get(replyId) as { dst_pubkey: string | null };
    expect(edgeRow.dst_pubkey).toBe(authorA);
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
    expect(body.phase).toBe('M1');
    // Must not leak local paths or secrets
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('/tmp/unused');
    expect(serialized).not.toContain('TUNNEL_TOKEN');

    const unknownApi = await app.request('/api/does-not-exist');
    expect(unknownApi.status).toBe(404);
    expect(await unknownApi.json()).toEqual({ error: 'Not Found' });
  });
});
