import { extractFrontsForRegions } from '../src/core/fronts';
import { computeAuthorMetricsFromAggregates } from '../src/core/pagerank';
import {
  DEFAULT_MATH_PARAMS,
  WINDOW_SECONDS,
  type AuthorMetrics,
  type FrontSummary,
  type MathParams,
  type RegionFilter,
  type StoredEvent,
  type TimeWindow,
} from '../src/core/types';
import type { EventRepository } from './db/repository';

export const SHORT_PRESET_WINDOWS: TimeWindow[] = ['24h', '72h'];
export const LONG_PRESET_WINDOWS: TimeWindow[] = ['7d', '14d', 'all'];
export const ALL_PRESET_WINDOWS: TimeWindow[] = [...SHORT_PRESET_WINDOWS, ...LONG_PRESET_WINDOWS];
export const PRESET_REGIONS: RegionFilter[] = ['all', 'jp', 'global'];
export const PRESET_LIMIT = 50;

export function resolveDefaultParams(region: RegionFilter): MathParams {
  return {
    ...DEFAULT_MATH_PARAMS,
    sub_threshold: region === 'jp' ? 18 : DEFAULT_MATH_PARAMS.sub_threshold,
  };
}

export function cleanSnippet(text: string, maxLen: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > maxLen ? `${flat.slice(0, maxLen - 1)}…` : flat;
}

/**
 * Hydrate headline & secondary snippets ONLY for the winning top-N fronts
 * by fetching those few dozen event bodies from SQLite.
 */
export function hydrateFrontSnippets(repo: EventRepository, fronts: FrontSummary[]): void {
  const neededIds = new Set<string>();
  for (const f of fronts) {
    if (!f.snippet && f.topEventId) neededIds.add(f.topEventId);
    if (!f.secondarySnippet && f.secondaryEventId) neededIds.add(f.secondaryEventId);
  }
  if (neededIds.size === 0) return;

  const bodyById = new Map<string, string>();
  for (const ev of repo.getEventsByIds(Array.from(neededIds))) {
    bodyById.set(ev.id, ev.content);
  }

  for (const f of fronts) {
    if (!f.snippet && f.topEventId) {
      const content = bodyById.get(f.topEventId);
      if (content) f.snippet = cleanSnippet(content, 140);
    }
    if (!f.secondarySnippet && f.secondaryEventId) {
      const content = bodyById.get(f.secondaryEventId);
      if (content) f.secondarySnippet = cleanSnippet(content, 200);
    }
  }
}

export interface ComputedSnapshot {
  scope: 'short' | 'full';
  computedAt: number;
  computeMs: number;
  earliestTs: number | null;
  latestTs: number | null;
  totalEvents: number;
  totalEdges: number;
  authorMetrics?: AuthorMetrics[];
  presets: Record<string, FrontSummary[]>;
}

/**
 * Compute sybil-resistant 14-day Author PageRank (including SQL-aggregated reply delays)
 * and single-pass multi-region preset rankings without loading full event bodies into memory.
 */
export function computeScorerSnapshot(
  repo: EventRepository,
  options: {
    scope: 'short' | 'full';
    existingAuthorMetrics?: Map<string, AuthorMetrics>;
    nowSec?: number;
  },
): ComputedSnapshot {
  const t0 = performance.now();
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const summary = repo.getStorageSummary(nowSec);

  let authorMetricsMap: Map<string, AuthorMetrics>;
  let computedAuthors: AuthorMetrics[] | undefined;

  if (
    options.scope === 'full' ||
    !options.existingAuthorMetrics ||
    options.existingAuthorMetrics.size === 0
  ) {
    const agg = repo.getAuthorPairAggregates();
    const windowDays =
      agg.earliestTs !== null && agg.latestTs !== null
        ? Math.max(1, Math.min(14, Math.ceil((agg.latestTs - agg.earliestTs) / 86400)))
        : 1;
    authorMetricsMap = computeAuthorMetricsFromAggregates(
      {
        pairs: agg.pairs,
        postCountByAuthor: agg.postCountByAuthor,
        replyDelaysByAuthor: agg.replyDelaysByAuthor,
      },
      DEFAULT_MATH_PARAMS,
      nowSec,
      windowDays,
    );
    computedAuthors = Array.from(authorMetricsMap.values());
  } else {
    authorMetricsMap = options.existingAuthorMetrics;
  }

  const windows = options.scope === 'short' ? SHORT_PRESET_WINDOWS : ALL_PRESET_WINDOWS;
  // Use real wall-clock time so stale streams are never misrepresented as fresh "24h" activity
  const referenceTs = nowSec;

  let minNeededTs = 0;
  if (options.scope === 'short') {
    const widestSec = WINDOW_SECONDS['72h'] ?? 72 * 3600;
    minNeededTs = Math.max(0, referenceTs - widestSec);
  }

  const lightEvents: StoredEvent[] = repo.getLightweightEventsSince(minNeededTs);
  const lightEdges = repo.getEdgesSince(minNeededTs);

  // Also load any older parent events referenced by edges inside this window (lightweight, no content)
  const presentIds = new Set(lightEvents.map((e) => e.id));
  const missingOlderIds = new Set<string>();
  for (const ed of lightEdges) {
    if (!presentIds.has(ed.dst_event_id)) missingOlderIds.add(ed.dst_event_id);
  }
  if (missingOlderIds.size > 0 && minNeededTs > 0) {
    const olderParents = repo.getEventsByIds(Array.from(missingOlderIds));
    for (const p of olderParents) {
      lightEvents.push({ ...p, content: '' });
    }
  }

  const presets: Record<string, FrontSummary[]> = {};
  const allWinningFronts: FrontSummary[] = [];

  for (const win of windows) {
    const byRegion = extractFrontsForRegions(lightEvents, lightEdges, authorMetricsMap, {
      window: win,
      regions: PRESET_REGIONS,
      model: 'E',
      paramsForRegion: resolveDefaultParams,
      limit: PRESET_LIMIT,
      referenceTs,
    });
    for (const region of PRESET_REGIONS) {
      const fronts = byRegion[region];
      presets[`${region}:${win}`] = fronts;
      for (const f of fronts) allWinningFronts.push(f);
    }
  }

  hydrateFrontSnippets(repo, allWinningFronts);

  return {
    scope: options.scope,
    computedAt: nowSec,
    computeMs: Math.round(performance.now() - t0),
    earliestTs: summary.streamEarliestTs ?? summary.earliestTs,
    latestTs: summary.streamLatestTs ?? summary.latestTs,
    totalEvents: summary.totalEvents,
    totalEdges: summary.totalEdges,
    ...(computedAuthors ? { authorMetrics: computedAuthors } : {}),
    presets,
  };
}
