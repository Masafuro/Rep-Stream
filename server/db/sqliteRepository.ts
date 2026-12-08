import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type {
  IngestStatBucket,
  RelayCursor,
  StoredEdge,
  StoredEvent,
  StoredHashtag,
  StoredProfile,
} from '../../src/core/types';
import type {
  EventRepository,
  PruneResult,
  StatDelta,
  StorageSummary,
  UpsertBatchResult,
} from './repository';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS events (
  id           TEXT PRIMARY KEY,
  pubkey       TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  content      TEXT NOT NULL,
  clean_len    INTEGER NOT NULL,
  lang         TEXT NOT NULL,
  is_isolated  INTEGER NOT NULL,
  has_reply    INTEGER NOT NULL,
  has_quote    INTEGER NOT NULL,
  relays       TEXT NOT NULL,
  is_backfill  INTEGER NOT NULL DEFAULT 0,
  ingested_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at);
CREATE INDEX IF NOT EXISTS idx_events_pubkey  ON events(pubkey, created_at);
CREATE INDEX IF NOT EXISTS idx_events_lang_ts ON events(lang, created_at);

CREATE TABLE IF NOT EXISTS edges (
  key          TEXT PRIMARY KEY,
  src_event_id TEXT NOT NULL,
  dst_event_id TEXT NOT NULL,
  src_pubkey   TEXT NOT NULL,
  dst_pubkey   TEXT,
  edge_type    TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_edges_created ON edges(created_at);
CREATE INDEX IF NOT EXISTS idx_edges_dst     ON edges(dst_event_id);
CREATE INDEX IF NOT EXISTS idx_edges_src     ON edges(src_event_id);
CREATE INDEX IF NOT EXISTS idx_edges_authors ON edges(src_pubkey, dst_pubkey, created_at);

CREATE TABLE IF NOT EXISTS event_hashtags (
  key        TEXT PRIMARY KEY,
  event_id   TEXT NOT NULL,
  tag        TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hashtags_tag     ON event_hashtags(tag, created_at);
CREATE INDEX IF NOT EXISTS idx_hashtags_created ON event_hashtags(created_at);

CREATE TABLE IF NOT EXISTS profiles (
  pubkey       TEXT PRIMARY KEY,
  name         TEXT,
  display_name TEXT,
  picture      TEXT,
  nip05        TEXT,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS author_metrics (
  pubkey          TEXT PRIMARY KEY,
  pr_norm         REAL NOT NULL,
  n_eff           REAL NOT NULL,
  rep_score       REAL NOT NULL,
  clustering      REAL NOT NULL,
  med_reply_delay INTEGER,
  in_deg          INTEGER NOT NULL,
  out_deg         INTEGER NOT NULL,
  post_count      INTEGER NOT NULL,
  window_days     INTEGER NOT NULL,
  computed_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ingest_stats (
  bucket_ts       INTEGER PRIMARY KEY,
  total_received  INTEGER NOT NULL,
  machine_dropped INTEGER NOT NULL,
  isolated_count  INTEGER NOT NULL,
  reply_count     INTEGER NOT NULL,
  quote_count     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS relay_cursors (
  relay_url     TEXT PRIMARY KEY,
  newest_ts     INTEGER,
  oldest_ts     INTEGER,
  total_fetched INTEGER NOT NULL DEFAULT 0,
  updated_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS missing_cache (
  event_id   TEXT PRIMARY KEY,
  checked_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_missing_checked ON missing_cache(checked_at);
`;

interface ExistingEventRow {
  relays: string;
  is_isolated: number;
  has_reply: number;
  has_quote: number;
  is_backfill: number;
}

interface StatSumRow {
  total_received: number | null;
  machine_dropped: number | null;
  isolated_count: number | null;
  reply_count: number | null;
  quote_count: number | null;
}

function parseRelayList(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is string => typeof x === 'string');
    }
  } catch {
    // fallback for unexpected text
  }
  return [];
}

export class SqliteEventRepository implements EventRepository {
  private readonly db: Database.Database;
  private readonly dbPath: string;
  private closed = false;

  private readonly stmtGetExistingEvent: Database.Statement;
  private readonly stmtInsertEvent: Database.Statement;
  private readonly stmtUpdateExistingEvent: Database.Statement;
  private readonly stmtUpsertEdge: Database.Statement;
  private readonly stmtPatchEdgeDstPubkey: Database.Statement;
  private readonly stmtInsertHashtag: Database.Statement;
  private readonly stmtUpsertStat: Database.Statement;
  private readonly stmtGetCursor: Database.Statement;
  private readonly stmtUpsertCursor: Database.Statement;
  private readonly stmtGetAuthor: Database.Statement;
  private readonly stmtUpsertProfile: Database.Statement;

  private readonly txUpsertBatch: (
    events: StoredEvent[],
    edges: StoredEdge[],
    hashtags: StoredHashtag[],
    statDeltas: StatDelta[],
  ) => UpsertBatchResult;

  private readonly txPrune: (nowSec: number, retentionDays: number) => PruneResult;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }

    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('temp_store = MEMORY');
    this.db.pragma('cache_size = -32000'); // ~32 MiB page cache

    this.db.exec(SCHEMA_SQL);

    this.stmtGetExistingEvent = this.db.prepare(
      'SELECT relays, is_isolated, has_reply, has_quote, is_backfill FROM events WHERE id = ?',
    );
    this.stmtInsertEvent = this.db.prepare(`
      INSERT INTO events (
        id, pubkey, created_at, content, clean_len, lang,
        is_isolated, has_reply, has_quote, relays, is_backfill, ingested_at
      ) VALUES (
        @id, @pubkey, @created_at, @content, @clean_len, @lang,
        @is_isolated, @has_reply, @has_quote, @relays, @is_backfill, @ingested_at
      )
    `);
    this.stmtUpdateExistingEvent = this.db.prepare(`
      UPDATE events
      SET relays = @relays,
          is_isolated = @is_isolated,
          has_reply = @has_reply,
          has_quote = @has_quote,
          is_backfill = @is_backfill
      WHERE id = @id
    `);

    this.stmtUpsertEdge = this.db.prepare(`
      INSERT INTO edges (key, src_event_id, dst_event_id, src_pubkey, dst_pubkey, edge_type, created_at)
      VALUES (@key, @src_event_id, @dst_event_id, @src_pubkey, @dst_pubkey, @edge_type, @created_at)
      ON CONFLICT(key) DO UPDATE SET
        dst_pubkey = COALESCE(edges.dst_pubkey, excluded.dst_pubkey)
    `);
    this.stmtPatchEdgeDstPubkey = this.db.prepare(
      'UPDATE edges SET dst_pubkey = ? WHERE dst_event_id = ? AND dst_pubkey IS NULL',
    );

    this.stmtInsertHashtag = this.db.prepare(`
      INSERT OR IGNORE INTO event_hashtags (key, event_id, tag, created_at)
      VALUES (@key, @event_id, @tag, @created_at)
    `);

    this.stmtUpsertStat = this.db.prepare(`
      INSERT INTO ingest_stats (
        bucket_ts, total_received, machine_dropped, isolated_count, reply_count, quote_count
      ) VALUES (
        @bucket_ts, @total_received, @machine_dropped, @isolated_count, @reply_count, @quote_count
      )
      ON CONFLICT(bucket_ts) DO UPDATE SET
        total_received  = ingest_stats.total_received  + excluded.total_received,
        machine_dropped = ingest_stats.machine_dropped + excluded.machine_dropped,
        isolated_count  = ingest_stats.isolated_count  + excluded.isolated_count,
        reply_count     = ingest_stats.reply_count     + excluded.reply_count,
        quote_count     = ingest_stats.quote_count     + excluded.quote_count
    `);

    this.stmtGetCursor = this.db.prepare(
      'SELECT relay_url, newest_ts, oldest_ts, total_fetched, updated_at FROM relay_cursors WHERE relay_url = ?',
    );
    this.stmtUpsertCursor = this.db.prepare(`
      INSERT INTO relay_cursors (relay_url, newest_ts, oldest_ts, total_fetched, updated_at)
      VALUES (@relay_url, @newest_ts, @oldest_ts, @total_fetched, @updated_at)
      ON CONFLICT(relay_url) DO UPDATE SET
        newest_ts = CASE
          WHEN relay_cursors.newest_ts IS NULL THEN excluded.newest_ts
          WHEN excluded.newest_ts IS NULL THEN relay_cursors.newest_ts
          ELSE MAX(relay_cursors.newest_ts, excluded.newest_ts)
        END,
        oldest_ts = CASE
          WHEN relay_cursors.oldest_ts IS NULL THEN excluded.oldest_ts
          WHEN excluded.oldest_ts IS NULL THEN relay_cursors.oldest_ts
          ELSE MIN(relay_cursors.oldest_ts, excluded.oldest_ts)
        END,
        total_fetched = excluded.total_fetched,
        updated_at = excluded.updated_at
    `);

    this.stmtGetAuthor = this.db.prepare('SELECT pubkey FROM events WHERE id = ?');

    this.stmtUpsertProfile = this.db.prepare(`
      INSERT INTO profiles (pubkey, name, display_name, picture, nip05, updated_at)
      VALUES (@pubkey, @name, @display_name, @picture, @nip05, @updated_at)
      ON CONFLICT(pubkey) DO UPDATE SET
        name = COALESCE(excluded.name, profiles.name),
        display_name = COALESCE(excluded.display_name, profiles.display_name),
        picture = COALESCE(excluded.picture, profiles.picture),
        nip05 = COALESCE(excluded.nip05, profiles.nip05),
        updated_at = MAX(profiles.updated_at, excluded.updated_at)
    `);

    this.txUpsertBatch = this.db.transaction(
      (
        events: StoredEvent[],
        edges: StoredEdge[],
        hashtags: StoredHashtag[],
        statDeltas: StatDelta[],
      ): UpsertBatchResult => {
        let newEvents = 0;
        let newEdges = 0;
        let patchedEdgeTargets = 0;

        // Deduplicate events within the same batch before hitting SQLite
        const dedupedEvents = new Map<string, StoredEvent>();
        for (const ev of events) {
          const prev = dedupedEvents.get(ev.id);
          if (!prev) {
            dedupedEvents.set(ev.id, { ...ev, relays: [...ev.relays] });
          } else {
            const relaySet = new Set([...prev.relays, ...ev.relays]);
            dedupedEvents.set(ev.id, {
              ...prev,
              relays: Array.from(relaySet),
              is_isolated: prev.is_isolated === 0 || ev.is_isolated === 0 ? 0 : 1,
              has_reply: prev.has_reply === 1 || ev.has_reply === 1 ? 1 : 0,
              has_quote: prev.has_quote === 1 || ev.has_quote === 1 ? 1 : 0,
              is_backfill: prev.is_backfill === 0 || ev.is_backfill === 0 ? 0 : 1,
            });
          }
        }

        const incomingAuthors = new Map<string, string>();
        for (const ev of dedupedEvents.values()) {
          incomingAuthors.set(ev.id, ev.pubkey);
          const existing = this.stmtGetExistingEvent.get(ev.id) as ExistingEventRow | undefined;
          if (!existing) {
            this.stmtInsertEvent.run({
              ...ev,
              relays: JSON.stringify(Array.from(new Set(ev.relays))),
            });
            newEvents += 1;
          } else {
            const mergedRelays = Array.from(
              new Set([...parseRelayList(existing.relays), ...ev.relays]),
            );
            this.stmtUpdateExistingEvent.run({
              id: ev.id,
              relays: JSON.stringify(mergedRelays),
              is_isolated: existing.is_isolated === 0 || ev.is_isolated === 0 ? 0 : 1,
              has_reply: existing.has_reply === 1 || ev.has_reply === 1 ? 1 : 0,
              has_quote: existing.has_quote === 1 || ev.has_quote === 1 ? 1 : 0,
              is_backfill: existing.is_backfill === 0 || ev.is_backfill === 0 ? 0 : 1,
            });
          }
        }

        for (const edge of edges) {
          const resolvedDst =
            edge.dst_pubkey ?? incomingAuthors.get(edge.dst_event_id) ?? null;
          const info = this.stmtUpsertEdge.run({
            ...edge,
            dst_pubkey: resolvedDst,
          });
          if (info.changes > 0) {
            newEdges += 1;
          }
        }

        // Backfill dst_pubkey on previously stored edges whose target event just arrived
        for (const [eventId, pubkey] of incomingAuthors) {
          const info = this.stmtPatchEdgeDstPubkey.run(pubkey, eventId);
          patchedEdgeTargets += info.changes;
        }

        for (const tag of hashtags) {
          this.stmtInsertHashtag.run(tag);
        }

        // Aggregate stat deltas by bucket_ts inside batch
        if (statDeltas.length > 0) {
          const aggregated = new Map<number, StatDelta>();
          for (const d of statDeltas) {
            const cur = aggregated.get(d.bucket_ts);
            if (!cur) {
              aggregated.set(d.bucket_ts, { ...d });
            } else {
              cur.total_received += d.total_received;
              cur.machine_dropped += d.machine_dropped;
              cur.isolated_count += d.isolated_count;
              cur.reply_count += d.reply_count;
              cur.quote_count += d.quote_count;
            }
          }
          for (const delta of aggregated.values()) {
            this.stmtUpsertStat.run(delta);
          }
        }

        return { newEvents, newEdges, patchedEdgeTargets };
      },
    );

    const stmtPruneEdges = this.db.prepare('DELETE FROM edges WHERE created_at < ?');
    const stmtPruneHashtags = this.db.prepare('DELETE FROM event_hashtags WHERE created_at < ?');
    const stmtPruneEvents = this.db.prepare(`
      DELETE FROM events
      WHERE created_at < ?
        AND NOT EXISTS (
          SELECT 1 FROM edges WHERE edges.dst_event_id = events.id
        )
    `);
    const stmtPruneStats = this.db.prepare('DELETE FROM ingest_stats WHERE bucket_ts < ?');
    const stmtPruneMissing = this.db.prepare('DELETE FROM missing_cache WHERE checked_at < ?');

    this.txPrune = this.db.transaction((nowSec: number, retentionDays: number): PruneResult => {
      const cutoff = nowSec - retentionDays * 86400;
      const missingCutoff = nowSec - 24 * 3600;

      // Order matters: drop expired edges first so unreferenced old parents are pruned cleanly.
      const prunedEdges = stmtPruneEdges.run(cutoff).changes;
      const prunedHashtags = stmtPruneHashtags.run(cutoff).changes;
      const prunedEvents = stmtPruneEvents.run(cutoff).changes;
      const prunedStats = stmtPruneStats.run(cutoff).changes;
      const prunedMissing = stmtPruneMissing.run(missingCutoff).changes;

      return {
        prunedEvents,
        prunedEdges,
        prunedHashtags,
        prunedStats,
        prunedMissing,
      };
    });
  }

  upsertNormalizedBatch(
    events: StoredEvent[],
    edges: StoredEdge[],
    hashtags: StoredHashtag[],
    statDeltas: StatDelta[],
  ): UpsertBatchResult {
    if (
      events.length === 0 &&
      edges.length === 0 &&
      hashtags.length === 0 &&
      statDeltas.length === 0
    ) {
      return { newEvents: 0, newEdges: 0, patchedEdgeTargets: 0 };
    }
    return this.txUpsertBatch(events, edges, hashtags, statDeltas);
  }

  pruneExpired(nowSec: number, retentionDays: number): PruneResult {
    const result = this.txPrune(nowSec, retentionDays);
    this.db.pragma('optimize');
    return result;
  }

  getRelayCursor(relayUrl: string): RelayCursor | null {
    const row = this.stmtGetCursor.get(relayUrl) as RelayCursor | undefined;
    return row ?? null;
  }

  upsertRelayCursor(cursor: RelayCursor): void {
    this.stmtUpsertCursor.run(cursor);
  }

  getEventAuthor(eventId: string): string | null {
    const row = this.stmtGetAuthor.get(eventId) as { pubkey: string } | undefined;
    return row ? row.pubkey : null;
  }

  loadRecentEventAuthors(limit = 200_000): Map<string, string> {
    const rows = this.db
      .prepare('SELECT id, pubkey FROM events ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<{ id: string; pubkey: string }>;
    const map = new Map<string, string>();
    for (const row of rows) {
      map.set(row.id, row.pubkey);
    }
    return map;
  }

  upsertProfiles(profiles: StoredProfile[]): number {
    if (profiles.length === 0) return 0;
    const tx = this.db.transaction((list: StoredProfile[]) => {
      let changed = 0;
      for (const p of list) {
        const info = this.stmtUpsertProfile.run({
          pubkey: p.pubkey,
          name: p.name ?? null,
          display_name: p.display_name ?? null,
          picture: p.picture ?? null,
          nip05: p.nip05 ?? null,
          updated_at: p.updated_at,
        });
        changed += info.changes;
      }
      return changed;
    });
    return tx(profiles);
  }

  getStorageSummary(nowSec: number): StorageSummary {
    const evAgg = this.db
      .prepare(
        'SELECT COUNT(*) AS cnt, COUNT(DISTINCT pubkey) AS authors, MIN(created_at) AS min_ts, MAX(created_at) AS max_ts FROM events',
      )
      .get() as {
      cnt: number;
      authors: number;
      min_ts: number | null;
      max_ts: number | null;
    };

    const edgeCount = (
      this.db.prepare('SELECT COUNT(*) AS cnt FROM edges').get() as { cnt: number }
    ).cnt;

    const profileCount = (
      this.db.prepare('SELECT COUNT(*) AS cnt FROM profiles').get() as { cnt: number }
    ).cnt;

    const sumWindow = (sinceTs: number) => {
      const row = this.db
        .prepare(`
          SELECT
            SUM(total_received)  AS total_received,
            SUM(machine_dropped) AS machine_dropped,
            SUM(isolated_count)  AS isolated_count,
            SUM(reply_count)     AS reply_count,
            SUM(quote_count)     AS quote_count
          FROM ingest_stats
          WHERE bucket_ts >= ?
        `)
        .get(sinceTs) as StatSumRow;
      return {
        totalReceived: row.total_received ?? 0,
        machineDropped: row.machine_dropped ?? 0,
        isolatedCount: row.isolated_count ?? 0,
        replyCount: row.reply_count ?? 0,
        quoteCount: row.quote_count ?? 0,
      };
    };

    return {
      totalEvents: evAgg.cnt,
      totalEdges: edgeCount,
      totalAuthors: evAgg.authors,
      totalProfiles: profileCount,
      earliestTs: evAgg.min_ts,
      latestTs: evAgg.max_ts,
      dbSizeBytes: this.computeDbSizeBytes(),
      recent1h: sumWindow(nowSec - 3600),
      recent24h: sumWindow(nowSec - 24 * 3600),
    };
  }

  getRecentStatBuckets(sinceTs: number): IngestStatBucket[] {
    return this.db
      .prepare(
        'SELECT bucket_ts, total_received, machine_dropped, isolated_count, reply_count, quote_count FROM ingest_stats WHERE bucket_ts >= ? ORDER BY bucket_ts ASC',
      )
      .all(sinceTs) as IngestStatBucket[];
  }

  private computeDbSizeBytes(): number {
    if (this.dbPath === ':memory:') return 0;
    let total = 0;
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        total += fs.statSync(`${this.dbPath}${suffix}`).size;
      } catch {
        // file may not exist yet
      }
    }
    return total;
  }

  /** Exposed strictly for tests to inspect raw state */
  _getRawDbForTest(): Database.Database {
    return this.db;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      // ignore if read-only or in-memory
    }
    this.db.close();
  }
}
