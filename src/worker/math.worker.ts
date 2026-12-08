import { extractFronts } from '../core/fronts';
import { computeAuthorMetrics } from '../core/pagerank';
import { extractTrendingTerms } from '../core/search';
import type {
  AuthorMetrics,
  FrontSummary,
  MathParams,
  ModelId,
  RegionFilter,
  StoredEdge,
  StoredEvent,
  StoredProfile,
  TimeWindow,
  TrendingTerm,
} from '../core/types';
import { db } from '../storage/db';

export interface WorkerComputeRequest {
  type?: 'compute';
  requestId: number;
  reloadFromDb: boolean;
  query: string;
  window: TimeWindow;
  region: RegionFilter;
  model: ModelId;
  params: MathParams;
  limit: number;
}

export interface WorkerGetThreadRequest {
  type: 'getThread';
  requestId: number;
  eventIds: string[];
  reloadFromDb?: boolean;
}

export type WorkerRequest = WorkerComputeRequest | WorkerGetThreadRequest;

export interface WorkerComputeResponse {
  type: 'compute';
  requestId: number;
  fronts: FrontSummary[];
  trendingTerms: TrendingTerm[];
  authors: AuthorMetrics[];
  stats: {
    totalEvents: number;
    totalEdges: number;
    totalAuthors: number;
    earliestTs: number | null;
    latestTs: number | null;
    computeMs: number;
    computedAt: number;
  };
}

export interface WorkerGetThreadResponse {
  type: 'getThread';
  requestId: number;
  events: StoredEvent[];
  edges: StoredEdge[];
}

export type WorkerResponse = WorkerComputeResponse | WorkerGetThreadResponse;

let cachedEvents: StoredEvent[] = [];
let cachedEdges: StoredEdge[] = [];
let cachedEventById = new Map<string, StoredEvent>();
let cachedHashtagsByEvent = new Map<string, string[]>();
let cachedProfiles = new Map<string, StoredProfile>();
let cachedAuthorMetrics = new Map<string, AuthorMetrics>();
let cachedAuthorKey = '';
let cachedEarliestTs: number | null = null;
let cachedLatestTs: number | null = null;

async function reloadCacheFromDb(): Promise<void> {
  const [events, edges, hashtags, profiles] = await Promise.all([
    db.events.toArray(),
    db.edges.toArray(),
    db.event_hashtags.toArray(),
    db.profiles.toArray(),
  ]);
  cachedEvents = events;
  cachedEdges = edges;

  const evMap = new Map<string, StoredEvent>();
  let minTs = Infinity;
  let maxTs = 0;
  for (const ev of events) {
    evMap.set(ev.id, ev);
    if (ev.created_at < minTs) minTs = ev.created_at;
    if (ev.created_at > maxTs) maxTs = ev.created_at;
  }
  cachedEventById = evMap;
  cachedEarliestTs = minTs < Infinity ? minTs : null;
  cachedLatestTs = maxTs > 0 ? maxTs : null;

  const tagMap = new Map<string, string[]>();
  for (const h of hashtags) {
    let arr = tagMap.get(h.event_id);
    if (!arr) {
      arr = [];
      tagMap.set(h.event_id, arr);
    }
    arr.push(h.tag);
  }
  cachedHashtagsByEvent = tagMap;

  const profMap = new Map<string, StoredProfile>();
  for (const p of profiles) profMap.set(p.pubkey, p);
  cachedProfiles = profMap;
}

async function handleGetThread(
  req: WorkerGetThreadRequest,
): Promise<WorkerGetThreadResponse> {
  if (req.reloadFromDb || cachedEvents.length === 0) {
    await reloadCacheFromDb();
  }

  const idSet = new Set(req.eventIds);
  const matchedEdges: StoredEdge[] = [];

  for (const edge of cachedEdges) {
    if (idSet.has(edge.src_event_id) || idSet.has(edge.dst_event_id)) {
      matchedEdges.push(edge);
      idSet.add(edge.src_event_id);
      idSet.add(edge.dst_event_id);
    }
  }

  const events: StoredEvent[] = [];
  for (const id of idSet) {
    const ev = cachedEventById.get(id);
    if (ev) events.push(ev);
  }
  events.sort((a, b) => a.created_at - b.created_at);

  return {
    type: 'getThread',
    requestId: req.requestId,
    events,
    edges: matchedEdges,
  };
}

async function handleCompute(req: WorkerComputeRequest): Promise<WorkerComputeResponse> {
  const t0 = performance.now();
  let dataReloaded = false;

  if (req.reloadFromDb || cachedEvents.length === 0) {
    await reloadCacheFromDb();
    dataReloaded = true;
  }

  const authorKey = `${req.params.beta}:${req.params.bot_damp ? 1 : 0}`;
  const nowSec = Math.floor(Date.now() / 1000);

  if (dataReloaded || authorKey !== cachedAuthorKey) {
    const windowDays =
      cachedEarliestTs && cachedLatestTs
        ? Math.max(1, Math.ceil((cachedLatestTs - cachedEarliestTs) / 86400))
        : 1;
    cachedAuthorMetrics = computeAuthorMetrics(
      cachedEvents,
      cachedEdges,
      req.params,
      nowSec,
      windowDays,
    );
    cachedAuthorKey = authorKey;
  }

  const fronts = extractFronts(cachedEvents, cachedEdges, cachedAuthorMetrics, {
    window: req.window,
    region: req.region,
    model: req.model,
    params: req.params,
    limit: req.limit,
    query: req.query,
    hashtagsByEvent: cachedHashtagsByEvent,
    profiles: cachedProfiles,
    referenceTs: cachedLatestTs ?? nowSec,
  });

  const sourceFronts =
    req.query.trim().length > 0
      ? extractFronts(cachedEvents, cachedEdges, cachedAuthorMetrics, {
          window: req.window,
          region: req.region,
          model: 'E',
          params: req.params,
          limit: 40,
          referenceTs: cachedLatestTs ?? nowSec,
        })
      : fronts.slice(0, 40);

  const frontEventLists = sourceFronts.map((f) =>
    f.eventIds
      .map((id) => cachedEventById.get(id))
      .filter((e): e is StoredEvent => Boolean(e)),
  );
  const trendingTerms = extractTrendingTerms(frontEventLists, cachedHashtagsByEvent, 8);

  const allAuthors = Array.from(cachedAuthorMetrics.values());
  const byRep = [...allAuthors].sort((a, b) => b.rep_score - a.rep_score).slice(0, 150);
  const byPosts = [...allAuthors].sort((a, b) => b.post_count - a.post_count).slice(0, 100);
  const mergedAuthorMap = new Map<string, AuthorMetrics>();
  for (const a of byRep) mergedAuthorMap.set(a.pubkey, a);
  for (const a of byPosts) mergedAuthorMap.set(a.pubkey, a);

  const computeMs = Math.round(performance.now() - t0);

  return {
    type: 'compute',
    requestId: req.requestId,
    fronts,
    trendingTerms,
    authors: Array.from(mergedAuthorMap.values()),
    stats: {
      totalEvents: cachedEvents.length,
      totalEdges: cachedEdges.length,
      totalAuthors: cachedAuthorMetrics.size,
      earliestTs: cachedEarliestTs,
      latestTs: cachedLatestTs,
      computeMs,
      computedAt: nowSec,
    },
  };
}

self.onmessage = (e: MessageEvent<WorkerRequest>) => {
  const msg = e.data;
  if (msg.type === 'getThread') {
    void handleGetThread(msg).then((res) => {
      self.postMessage(res);
    });
    return;
  }
  void handleCompute(msg).then((res) => {
    self.postMessage(res);
  });
};
