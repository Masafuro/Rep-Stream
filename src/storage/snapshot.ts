import type {
  IngestStatBucket,
  RelayCursor,
  StoredEdge,
  StoredEvent,
  StoredProfile,
} from '../core/types';
import { db } from './db';

export interface RepStreamSnapshot {
  version: 1;
  exported_at: number;
  events: StoredEvent[];
  edges: StoredEdge[];
  profiles: StoredProfile[];
  ingest_stats: IngestStatBucket[];
  relay_cursors: RelayCursor[];
}

export async function exportSnapshot(): Promise<RepStreamSnapshot> {
  const [events, edges, profiles, ingest_stats, relay_cursors] = await Promise.all([
    db.events.toArray(),
    db.edges.toArray(),
    db.profiles.toArray(),
    db.ingest_stats.toArray(),
    db.relay_cursors.toArray(),
  ]);

  return {
    version: 1,
    exported_at: Math.floor(Date.now() / 1000),
    events,
    edges,
    profiles,
    ingest_stats,
    relay_cursors,
  };
}

export async function downloadSnapshotFile(): Promise<number> {
  const snapshot = await exportSnapshot();
  const json = JSON.stringify(snapshot);
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const a = document.createElement('a');
  a.href = url;
  a.download = `repstream-snapshot-${ts}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  return snapshot.events.length;
}

export async function importSnapshotJson(
  jsonText: string,
  replaceExisting = false,
): Promise<{ events: number; edges: number; profiles: number }> {
  const parsed = JSON.parse(jsonText) as Partial<RepStreamSnapshot>;
  if (
    !parsed ||
    parsed.version !== 1 ||
    !Array.isArray(parsed.events) ||
    !Array.isArray(parsed.edges)
  ) {
    throw new Error('Invalid RepStream snapshot JSON format (expected version: 1).');
  }

  const events = parsed.events;
  const edges = parsed.edges;
  const profiles = Array.isArray(parsed.profiles) ? parsed.profiles : [];
  const stats = Array.isArray(parsed.ingest_stats) ? parsed.ingest_stats : [];
  const cursors = Array.isArray(parsed.relay_cursors) ? parsed.relay_cursors : [];

  await db.transaction(
    'rw',
    [db.events, db.edges, db.profiles, db.ingest_stats, db.relay_cursors],
    async () => {
      if (replaceExisting) {
        await Promise.all([
          db.events.clear(),
          db.edges.clear(),
          db.profiles.clear(),
          db.ingest_stats.clear(),
          db.relay_cursors.clear(),
        ]);
      }
      if (events.length > 0) await db.events.bulkPut(events);
      if (edges.length > 0) await db.edges.bulkPut(edges);
      if (profiles.length > 0) await db.profiles.bulkPut(profiles);
      if (stats.length > 0) await db.ingest_stats.bulkPut(stats);
      if (cursors.length > 0) await db.relay_cursors.bulkPut(cursors);
    },
  );

  return {
    events: events.length,
    edges: edges.length,
    profiles: profiles.length,
  };
}
