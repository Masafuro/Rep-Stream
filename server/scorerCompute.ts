import { extractFrontsForRegions } from '../src/core/fronts';
import { computeAuthorMetricsFromAggregates } from '../src/core/pagerank';
import {
  DEFAULT_MATH_PARAMS,
  type AuthorMetrics,
  type FrontSummary,
  type MathParams,
  type RegionFilter,
  type TimeWindow,
} from '../src/core/types';
import type { MemoryStore } from './store/memoryStore';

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

export interface ComputedSnapshot {
  scope: 'short' | 'full';
  computedAt: number;
  computeMs: number;
  earliestTs: number | null;
  latestTs: number | null;
  totalEvents: number;
  totalEdges: number;
  presets: Record<string, FrontSummary[]>;
}

/**
 * Single-thread, sub-50ms in-memory snapshot computation:
 * - Layer 2: 14-day Author PageRank + reply delays from compact `dailyPairs`
 * - Layer 3: Single-pass multi-region front extraction over bounded `hotEvents` (<=15k)
 * - Automatically pins top 7d/14d front event IDs in MemoryStore so winning long-range threads survive past 72h
 */
export function computeScorerSnapshot(
  store: MemoryStore,
  options: {
    scope: 'short' | 'full';
    nowSec?: number;
  },
): ComputedSnapshot {
  const t0 = performance.now();
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);

  let authorMetricsMap: Map<string, AuthorMetrics> = store.getAuthorMetricsMap();

  if (options.scope === 'full' || authorMetricsMap.size === 0) {
    const agg = store.getAuthorGraphAggregates();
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
    store.replaceAuthorMetrics(authorMetricsMap);
  }

  const windows = options.scope === 'short' ? SHORT_PRESET_WINDOWS : ALL_PRESET_WINDOWS;
  const hotEvents = store.getAllHotEvents();
  const hotEdges = store.getAllHotEdges();

  const presets: Record<string, FrontSummary[]> = {};
  for (const win of windows) {
    const byRegion = extractFrontsForRegions(hotEvents, hotEdges, authorMetricsMap, {
      window: win,
      regions: PRESET_REGIONS,
      model: 'E',
      paramsForRegion: resolveDefaultParams,
      limit: PRESET_LIMIT,
      referenceTs: nowSec,
    });
    for (const region of PRESET_REGIONS) {
      presets[`${region}:${win}`] = byRegion[region];
    }
  }

  // On full recompute, pin event IDs of winning 7d/14d fronts so they are protected past 72h up to 14d
  if (options.scope === 'full') {
    const pinnedIds = new Set<string>();
    for (const win of ['7d', '14d'] as const) {
      for (const region of PRESET_REGIONS) {
        const list = presets[`${region}:${win}`] ?? [];
        for (const front of list) {
          for (const eid of front.eventIds) pinnedIds.add(eid);
        }
      }
    }
    store.setPinnedEventIds(pinnedIds);
  }

  const summary = store.getSummary(nowSec);

  return {
    scope: options.scope,
    computedAt: nowSec,
    computeMs: Math.round(performance.now() - t0),
    earliestTs: summary.streamEarliestTs,
    latestTs: summary.streamLatestTs,
    totalEvents: summary.hotEvents,
    totalEdges: summary.totalEdges,
    presets,
  };
}
