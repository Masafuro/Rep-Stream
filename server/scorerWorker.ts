import { parentPort, workerData } from 'node:worker_threads';
import type { AuthorMetrics } from '../src/core/types';
import { SqliteEventRepository } from './db/sqliteRepository';
import { computeScorerSnapshot } from './scorerCompute';

interface WorkerInput {
  dbPath: string;
  scope: 'short' | 'full';
  existingAuthorMetrics?: AuthorMetrics[];
}

const data = workerData as WorkerInput;
let repo: SqliteEventRepository | null = null;

try {
  repo = new SqliteEventRepository(data.dbPath, { readonly: true });
  const existingMap = new Map<string, AuthorMetrics>();
  if (Array.isArray(data.existingAuthorMetrics)) {
    for (const m of data.existingAuthorMetrics) {
      existingMap.set(m.pubkey, m);
    }
  }

  const snapshot = computeScorerSnapshot(repo, {
    scope: data.scope,
    existingAuthorMetrics: existingMap,
  });

  parentPort?.postMessage({ ok: true, snapshot });
} catch (err) {
  parentPort?.postMessage({
    ok: false,
    error: err instanceof Error ? err.message : String(err),
  });
} finally {
  repo?.close();
}
