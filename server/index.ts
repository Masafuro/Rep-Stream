import fs from 'node:fs';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { isHex64 } from '../src/core/references';
import type { MathParams, ModelId, RegionFilter, TimeWindow } from '../src/core/types';
import { ServerBackfiller } from './backfiller';
import { loadServerConfig, type ServerConfig } from './config';
import type { AuthorSortKey, EventRepository } from './db/repository';
import { SqliteEventRepository } from './db/sqliteRepository';
import { ServerIngestor } from './ingestor';
import { resolveDefaultParams, ServerScorer } from './scorer';

const IMMUTABLE_ASSET_RE = /^\/assets\//;
const REVALIDATE_PWA_RE = /^\/(sw\.js|registerSW\.js|manifest\.webmanifest|workbox-.*\.js)$/;

const VALID_WINDOWS = new Set<TimeWindow>(['1h', '3h', '24h', '72h', '7d', '14d', '30d', 'all']);
const VALID_REGIONS = new Set<RegionFilter>(['all', 'global', 'jp']);
const VALID_MODELS = new Set<ModelId>(['A', 'B', 'D', 'E']);
const VALID_AUTHOR_SORTS = new Set<AuthorSortKey>(['rep', 'pr', 'neff', 'posts', 'delay']);

const BACKFILL_IP_WINDOW_MS = 60_000;
const BACKFILL_IP_MAX_PER_WINDOW = 6;
const BACKFILL_FRONT_COOLDOWN_MS = 60_000;

function parseClampedFloat(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number | null {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, n));
}

function parseBoolFlag(raw: string | undefined, fallback: boolean): boolean | null {
  if (raw === undefined || raw === '') return fallback;
  const lowered = raw.toLowerCase();
  if (lowered === '1' || lowered === 'true' || lowered === 'on') return true;
  if (lowered === '0' || lowered === 'false' || lowered === 'off') return false;
  return null;
}

const bytesToMb = (bytes: number) => Number((bytes / (1024 * 1024)).toFixed(2));

export function createApp(options: {
  config: ServerConfig;
  repo: EventRepository;
  ingestor: ServerIngestor;
  scorer: ServerScorer;
  backfiller: ServerBackfiller;
  startedAtSec: number;
}): Hono {
  const { config, repo, ingestor, scorer, backfiller, startedAtSec } = options;
  const app = new Hono();

  const ipTimestamps = new Map<string, number[]>();
  const frontCooldowns = new Map<string, number>();

  // Security headers on every response
  app.use('*', async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  });

  // Liveness check (process alive)
  app.get('/healthz', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.text('ok\n', 200);
  });

  // Readiness check (relay connectivity)
  app.get('/readyz', (c) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const uptimeSec = Math.max(0, nowSec - startedAtSec);
    const storage = repo.getStorageSummary(nowSec);
    const health = ingestor.computeHealth(uptimeSec, storage.recent30mReceived);
    c.header('Cache-Control', 'no-store');
    if (health === 'down') {
      return c.json({ status: 'down', health }, 503);
    }
    return c.json({ status: 'ok', health }, 200);
  });

  // Public read-only telemetry (no secrets, no filesystem paths, no env vars)
  app.get('/api/status', (c) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const uptimeSec = Math.max(0, nowSec - startedAtSec);
    const storage = repo.getStorageSummary(nowSec);
    const ingestStatus = ingestor.getStatus();
    const scorerStatus = scorer.getStatus();
    const health = ingestor.computeHealth(uptimeSec, storage.recent30mReceived);

    const calcRate = (num: number, den: number) =>
      den > 0 ? Number(((num / den) * 100).toFixed(2)) : 0;

    c.header('Cache-Control', 'no-store');
    return c.json({
      service: 'repstream',
      phase: 'v2',
      health,
      nowTs: nowSec,
      uptimeSec,
      policy: {
        retentionDays: config.retentionDays,
        isolatedStrategy: 'memory-ring-promote-on-ref',
        humanSpamGate: 'none (pure math + physical size cap)',
      },
      storage: {
        totalEvents: storage.totalEvents,
        streamEvents: storage.streamEvents,
        backfillEvents: storage.backfillEvents,
        totalEdges: storage.totalEdges,
        streamAuthors: storage.streamAuthors,
        totalAuthors: storage.totalAuthors,
        totalProfiles: storage.totalProfiles,
        streamEarliestTs: storage.streamEarliestTs,
        streamLatestTs: storage.streamLatestTs,
        earliestTs: storage.earliestTs,
        latestTs: storage.latestTs,
        dbMainMb: bytesToMb(storage.dbMainBytes),
        dbWalMb: bytesToMb(storage.dbWalBytes),
        dbSizeMb: bytesToMb(storage.dbSizeBytes),
      },
      scorer: scorerStatus,
      ingest: {
        running: ingestStatus.running,
        bootstrapping: ingestStatus.bootstrapping,
        isolatedBufferCount: ingestStatus.isolatedBufferCount,
        isolatedBufferCapacity: ingestStatus.isolatedBufferCapacity,
        promotedFromIsolatedCount: ingestStatus.promotedFromIsolatedCount,
        ingestSeq: ingestStatus.ingestSeq,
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

  // Ranked discourse fronts API
  app.get('/api/fronts', (c) => {
    c.header('Cache-Control', 'no-store');

    const rawWindow = (c.req.query('window') || '24h') as TimeWindow;
    if (!VALID_WINDOWS.has(rawWindow)) {
      return c.json({ error: 'Invalid window parameter' }, 400);
    }

    const rawRegion = (c.req.query('region') || 'all') as RegionFilter;
    if (!VALID_REGIONS.has(rawRegion)) {
      return c.json({ error: 'Invalid region parameter' }, 400);
    }

    const rawModel = (c.req.query('model') || 'E').toUpperCase() as ModelId;
    if (!VALID_MODELS.has(rawModel)) {
      return c.json({ error: 'Invalid model parameter' }, 400);
    }

    const rawLimit = c.req.query('limit');
    let limit = 50;
    if (rawLimit !== undefined && rawLimit !== '') {
      const parsed = Number.parseInt(rawLimit, 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        return c.json({ error: 'Invalid limit parameter' }, 400);
      }
      limit = Math.min(100, parsed);
    }

    const query = (c.req.query('q') || '').trim().slice(0, 120);

    const defaults = resolveDefaultParams(rawRegion);
    const beta = parseClampedFloat(c.req.query('beta'), defaults.beta, 0, 10);
    const gamma_b = parseClampedFloat(c.req.query('gamma_b'), defaults.gamma_b, 0, 10);
    const gamma_h = parseClampedFloat(c.req.query('gamma_h'), defaults.gamma_h, 0, 10);
    const gamma_q = parseClampedFloat(c.req.query('gamma_q'), defaults.gamma_q, 0, 10);
    const sub_threshold = parseClampedFloat(
      c.req.query('sub_threshold'),
      defaults.sub_threshold,
      0,
      200,
    );
    const alpha_s = parseClampedFloat(c.req.query('alpha_s'), defaults.alpha_s, 0, 5);
    const bot_damp = parseBoolFlag(c.req.query('bot_damp'), defaults.bot_damp);
    const quote_merge = parseBoolFlag(c.req.query('quote_merge'), defaults.quote_merge);

    if (
      beta === null ||
      gamma_b === null ||
      gamma_h === null ||
      gamma_q === null ||
      sub_threshold === null ||
      alpha_s === null ||
      bot_damp === null ||
      quote_merge === null
    ) {
      return c.json({ error: 'Invalid math tuning parameter' }, 400);
    }

    const params: MathParams = {
      beta,
      alpha_k: defaults.alpha_k,
      gamma_b,
      gamma_h,
      gamma_q,
      sub_threshold,
      alpha_s,
      bot_damp,
      quote_merge,
    };

    const result = scorer.queryFronts({
      window: rawWindow,
      region: rawRegion,
      model: rawModel,
      query,
      limit,
      params,
    });

    return c.json(result, 200);
  });

  // Single front / thread detail API
  app.get('/api/fronts/:id', (c) => {
    c.header('Cache-Control', 'no-store');
    const id = c.req.param('id').toLowerCase();
    if (!isHex64(id)) {
      return c.json({ error: 'Invalid event/front ID (expected 64-char hex)' }, 400);
    }

    const detail = scorer.getFrontDetail(id);
    if (!detail) {
      return c.json({ error: 'Front not found' }, 404);
    }
    return c.json(detail, 200);
  });

  // On-demand polite backfill for a specific front (503 when relays unavailable, rate-limited + cooldown)
  app.post('/api/fronts/:id/backfill', async (c) => {
    c.header('Cache-Control', 'no-store');
    const id = c.req.param('id').toLowerCase();
    if (!isHex64(id)) {
      return c.json({ error: 'Invalid event/front ID (expected 64-char hex)' }, 400);
    }

    // Fail transparently with 503 BEFORE consuming rate limit or cooldown when all relays are down
    if (!backfiller.hasHealthyRelays()) {
      return c.json(
        { error: 'Relays are currently unavailable. Please try again later.' },
        503,
      );
    }

    const nowMs = Date.now();
    const clientIp =
      c.req.header('cf-connecting-ip') ||
      c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
      'local';

    const recentHits = (ipTimestamps.get(clientIp) ?? []).filter(
      (ts) => nowMs - ts < BACKFILL_IP_WINDOW_MS,
    );
    if (recentHits.length >= BACKFILL_IP_MAX_PER_WINDOW) {
      return c.json({ error: 'Rate limit exceeded. Please wait before backfilling again.' }, 429);
    }

    const lastFrontTs = frontCooldowns.get(id) ?? 0;
    const remainingMs = BACKFILL_FRONT_COOLDOWN_MS - (nowMs - lastFrontTs);
    if (remainingMs > 0) {
      return c.json(
        {
          error: 'This front was recently backfilled.',
          retryAfterSec: Math.ceil(remainingMs / 1000),
        },
        429,
      );
    }

    const detail = scorer.getFrontDetail(id);
    if (!detail) {
      return c.json({ error: 'Front not found' }, 404);
    }

    recentHits.push(nowMs);
    ipTimestamps.set(clientIp, recentHits);
    frontCooldowns.set(id, nowMs);

    if (frontCooldowns.size > 1000) {
      for (const [k, ts] of frontCooldowns) {
        if (nowMs - ts >= BACKFILL_FRONT_COOLDOWN_MS) frontCooldowns.delete(k);
      }
    }
    if (ipTimestamps.size > 1000) {
      for (const [k, arr] of ipTimestamps) {
        if (arr.every((ts) => nowMs - ts >= BACKFILL_IP_WINDOW_MS)) ipTimestamps.delete(k);
      }
    }

    const pubkeys = new Set<string>(Object.keys(detail.profiles));
    for (const ev of detail.events) pubkeys.add(ev.pubkey);
    if (detail.front) {
      for (const pk of detail.front.authorPubkeys) pubkeys.add(pk);
    }

    const [foundEvents, foundProfiles] = await Promise.all([
      backfiller.backfillEvents(detail.missingParentIds, true),
      backfiller.backfillProfiles(Array.from(pubkeys)),
    ]);

    if (foundEvents > 0) {
      void scorer.scheduleCompute('short', true);
    } else if (foundProfiles > 0) {
      scorer.refreshProfiles();
    }

    const updated = scorer.getFrontDetail(id) ?? detail;
    return c.json(
      {
        foundEvents,
        foundProfiles,
        ...updated,
      },
      200,
    );
  });

  // Author diagnostics API
  app.get('/api/authors', (c) => {
    c.header('Cache-Control', 'no-store');
    const sort = (c.req.query('sort') || 'rep') as AuthorSortKey;
    if (!VALID_AUTHOR_SORTS.has(sort)) {
      return c.json({ error: 'Invalid sort parameter' }, 400);
    }

    const rawLimit = c.req.query('limit');
    let limit = 100;
    if (rawLimit !== undefined && rawLimit !== '') {
      const parsed = Number.parseInt(rawLimit, 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        return c.json({ error: 'Invalid limit parameter' }, 400);
      }
      limit = Math.min(200, parsed);
    }

    const authors = scorer.getTopAuthors(sort, limit);
    const profiles: Record<string, unknown> = {};
    for (const p of repo.getProfilesByPubkeys(authors.map((a) => a.pubkey))) {
      profiles[p.pubkey] = p;
    }

    return c.json({ authors, profiles }, 200);
  });

  // Single author Read-Only lookup (for showing own Rep(v) in account sheet)
  app.get('/api/authors/:pubkey', (c) => {
    c.header('Cache-Control', 'no-store');
    const pubkey = c.req.param('pubkey').toLowerCase();
    if (!isHex64(pubkey)) {
      return c.json({ error: 'Invalid pubkey (expected 64-char hex)' }, 400);
    }

    const metrics = repo.getAuthorMetric(pubkey);
    const profiles = repo.getProfilesByPubkeys([pubkey]);
    return c.json({
      pubkey,
      metrics,
      profile: profiles[0] ?? null,
    });
  });

  // Explicit 404 JSON for unknown /api/* routes (never fall back to index.html)
  app.all('/api/*', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({ error: 'Not Found' }, 404);
  });

  // Static frontend assets (Vite dist/)
  const staticRoot = path.relative(process.cwd(), config.staticDir) || '.';
  const indexHtmlPath = path.join(config.staticDir, 'index.html');

  app.use('*', async (c, next) => {
    await next();
    if (c.req.path.startsWith('/api/') || c.req.path === '/healthz' || c.req.path === '/readyz') {
      return;
    }
    if (IMMUTABLE_ASSET_RE.test(c.req.path)) {
      c.header('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (
      REVALIDATE_PWA_RE.test(c.req.path) ||
      c.req.path === '/' ||
      c.req.path === '/index.html'
    ) {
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
  let backfillerRef: ServerBackfiller | null = null;
  const scorer = new ServerScorer({
    repo,
    dbPath: config.dbPath,
    getChangeSeq: () => ingestor.getIngestSeq() + (backfillerRef?.getBackfillSeq() ?? 0),
  });
  const backfiller = new ServerBackfiller({ repo, ingestor, scorer });
  backfillerRef = backfiller;

  const app = createApp({ config, repo, ingestor, scorer, backfiller, startedAtSec });

  await ingestor.start();
  scorer.start();
  backfiller.start();

  const server = serve(
    {
      fetch: app.fetch,
      hostname: config.host,
      port: config.port,
    },
    (info) => {
      console.log(
        `[repstream] Server listening on http://${info.address}:${info.port} (phase=v2, retention=${config.retentionDays}d, relays=${config.relays.filter((r) => r.enabled).length})`,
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
        setTimeout(resolve, 5000).unref();
      });
      backfiller.stop();
      scorer.stop();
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
