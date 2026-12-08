import fs from 'node:fs';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { loadServerConfig, type ServerConfig } from './config';
import type { EventRepository } from './db/repository';
import { SqliteEventRepository } from './db/sqliteRepository';
import { ServerIngestor } from './ingestor';

const IMMUTABLE_ASSET_RE = /^\/assets\//;
const REVALIDATE_PWA_RE = /^\/(sw\.js|registerSW\.js|manifest\.webmanifest|workbox-.*\.js)$/;

export function createApp(options: {
  config: ServerConfig;
  repo: EventRepository;
  ingestor: ServerIngestor;
  startedAtSec: number;
}): Hono {
  const { config, repo, ingestor, startedAtSec } = options;
  const app = new Hono();

  // Security headers on every response
  app.use('*', async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  });

  // Health check
  app.get('/healthz', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.text('ok\n', 200);
  });

  // Public read-only telemetry (no secrets, no filesystem paths, no env vars)
  app.get('/api/status', (c) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const storage = repo.getStorageSummary(nowSec);
    const ingestStatus = ingestor.getStatus();

    const calcRate = (num: number, den: number) =>
      den > 0 ? Number(((num / den) * 100).toFixed(2)) : 0;

    c.header('Cache-Control', 'no-store');
    return c.json({
      service: 'repstream',
      phase: 'M1',
      nowTs: nowSec,
      uptimeSec: Math.max(0, nowSec - startedAtSec),
      policy: {
        retentionDays: config.retentionDays,
        isolatedStrategy: 'memory-ring-promote-on-ref',
        humanSpamGate: 'none (pure math)',
      },
      storage: {
        totalEvents: storage.totalEvents,
        totalEdges: storage.totalEdges,
        totalAuthors: storage.totalAuthors,
        totalProfiles: storage.totalProfiles,
        earliestTs: storage.earliestTs,
        latestTs: storage.latestTs,
        dbSizeMb: Number((storage.dbSizeBytes / (1024 * 1024)).toFixed(2)),
      },
      ingest: {
        running: ingestStatus.running,
        bootstrapping: ingestStatus.bootstrapping,
        isolatedBufferCount: ingestStatus.isolatedBufferCount,
        isolatedBufferCapacity: ingestStatus.isolatedBufferCapacity,
        promotedFromIsolatedCount: ingestStatus.promotedFromIsolatedCount,
        lastFlushAt: ingestStatus.lastFlushAt,
        lastPruneAt: ingestStatus.lastPruneAt,
        lastPruneResult: ingestStatus.lastPruneResult,
        recent1h: {
          ...storage.recent1h,
          machineDropRatePct: calcRate(
            storage.recent1h.machineDropped,
            storage.recent1h.totalReceived,
          ),
          isolatedRatePct: calcRate(
            storage.recent1h.isolatedCount,
            storage.recent1h.totalReceived,
          ),
        },
        recent24h: {
          ...storage.recent24h,
          machineDropRatePct: calcRate(
            storage.recent24h.machineDropped,
            storage.recent24h.totalReceived,
          ),
          isolatedRatePct: calcRate(
            storage.recent24h.isolatedCount,
            storage.recent24h.totalReceived,
          ),
        },
      },
      relays: ingestStatus.relays,
    });
  });

  // Explicit 404 JSON for unknown /api/* routes (never fall back to index.html)
  app.all('/api/*', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({ error: 'Not Found' }, 404);
  });

  // Static frontend assets (existing Vite dist/)
  const staticRoot = path.relative(process.cwd(), config.staticDir) || '.';
  const indexHtmlPath = path.join(config.staticDir, 'index.html');

  app.use('*', async (c, next) => {
    await next();
    if (c.req.path.startsWith('/api/') || c.req.path === '/healthz') return;
    if (IMMUTABLE_ASSET_RE.test(c.req.path)) {
      c.header('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (REVALIDATE_PWA_RE.test(c.req.path) || c.req.path === '/' || c.req.path === '/index.html') {
      c.header('Cache-Control', 'no-cache');
    }
  });

  app.use('*', serveStatic({ root: staticRoot }));

  // SPA fallback for client-side routes
  app.get('*', (c) => {
    c.header('Cache-Control', 'no-cache');
    if (fs.existsSync(indexHtmlPath)) {
      const html = fs.readFileSync(indexHtmlPath, 'utf-8');
      return c.html(html, 200);
    }
    return c.text('Frontend build not found', 404);
  });

  return app;
}

async function main() {
  const config = loadServerConfig();
  const startedAtSec = Math.floor(Date.now() / 1000);

  const repo = new SqliteEventRepository(config.dbPath);
  const ingestor = new ServerIngestor({
    repo,
    relays: config.relays,
    retentionDays: config.retentionDays,
    isolatedRingSize: config.isolatedRingSize,
  });

  const app = createApp({ config, repo, ingestor, startedAtSec });

  await ingestor.start();

  const server = serve(
    {
      fetch: app.fetch,
      hostname: config.host,
      port: config.port,
    },
    (info) => {
      console.log(
        `[repstream] Server listening on http://${info.address}:${info.port} (retention=${config.retentionDays}d, relays=${config.relays.filter((r) => r.enabled).length})`,
      );
    },
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[repstream] Received ${signal}, shutting down gracefully...`);

    try {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // Safety fallback so shutdown never hangs indefinitely
        setTimeout(resolve, 5000).unref();
      });
      await ingestor.stop();
      repo.close();
      console.log('[repstream] Graceful shutdown complete.');
      process.exit(0);
    } catch (err) {
      console.error('[repstream] Error during shutdown:', err);
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
}

// Only start HTTP server when executed directly (not imported by tests)
const isDirectRun =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('index.ts') || process.argv[1].endsWith('index.js'));

if (isDirectRun) {
  void main();
}
