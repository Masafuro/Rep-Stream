import type { AuthorMetrics, MathParams, StoredEdge, StoredEvent } from './types';

export const PAGERANK_DAMPING = 0.85;
export const PAGERANK_ITERATIONS = 35;
const MAX_VALID_REPLY_DELAY_SEC = 7 * 24 * 3600;
const CLUSTERING_DEGREE_CAP = 250;

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return (sorted[mid - 1] + sorted[mid]) / 2;
  }
  return sorted[mid];
}

/**
 * Deduplicate edges per (src_event_id, dst_event_id) so an event tagging the same
 * parent as both 'root' and 'reply' does not double-count as two replies.
 * Returns { hasReply, hasQuote, dstPubkey } per unique event pair.
 */
export function collapseEventPairEdges(
  edges: StoredEdge[],
  eventById: Map<string, StoredEvent>,
): Array<{
  src_event_id: string;
  dst_event_id: string;
  src_pubkey: string;
  dst_pubkey: string | null;
  isReply: boolean;
  isQuote: boolean;
  created_at: number;
}> {
  const byPair = new Map<
    string,
    {
      src_event_id: string;
      dst_event_id: string;
      src_pubkey: string;
      dst_pubkey: string | null;
      isReply: boolean;
      isQuote: boolean;
      created_at: number;
    }
  >();

  for (const edge of edges) {
    const pairKey = `${edge.src_event_id}:${edge.dst_event_id}`;
    const resolvedDst =
      edge.dst_pubkey ?? eventById.get(edge.dst_event_id)?.pubkey ?? null;
    const existing = byPair.get(pairKey);
    if (!existing) {
      byPair.set(pairKey, {
        src_event_id: edge.src_event_id,
        dst_event_id: edge.dst_event_id,
        src_pubkey: edge.src_pubkey,
        dst_pubkey: resolvedDst,
        isReply: edge.edge_type === 'reply' || edge.edge_type === 'root',
        isQuote: edge.edge_type === 'quote',
        created_at: edge.created_at,
      });
    } else {
      if (edge.edge_type === 'reply' || edge.edge_type === 'root') {
        existing.isReply = true;
      }
      if (edge.edge_type === 'quote') {
        existing.isQuote = true;
      }
      if (!existing.dst_pubkey && resolvedDst) {
        existing.dst_pubkey = resolvedDst;
      }
    }
  }

  return Array.from(byPair.values());
}

/**
 * Layer 2: Saturated Author Graph PageRank, Effective Referrers N_eff,
 * Local Clustering C(v), Median Reply Delay, and Author Reputation Rep(v).
 */
export function computeAuthorMetrics(
  events: StoredEvent[],
  edges: StoredEdge[],
  params: MathParams,
  nowSec: number,
  windowDays = 30,
): Map<string, AuthorMetrics> {
  const eventById = new Map<string, StoredEvent>();
  const postCountByAuthor = new Map<string, number>();
  const allAuthors = new Set<string>();

  for (const ev of events) {
    eventById.set(ev.id, ev);
    allAuthors.add(ev.pubkey);
    postCountByAuthor.set(ev.pubkey, (postCountByAuthor.get(ev.pubkey) ?? 0) + 1);
  }

  // Collapse per (src_event_id, dst_event_id) and aggregate cross-author counts
  const collapsed = collapseEventPairEdges(edges, eventById);

  // pairCounts: Map<srcPubkey, Map<dstPubkey, { e: number; q: number }>>
  const pairCounts = new Map<string, Map<string, { e: number; q: number }>>();
  const replyDelaysByAuthor = new Map<string, number[]>();

  for (const item of collapsed) {
    const u = item.src_pubkey;
    const v = item.dst_pubkey;
    allAuthors.add(u);
    if (v) allAuthors.add(v);

    if (!v || u === v) continue;

    let outMap = pairCounts.get(u);
    if (!outMap) {
      outMap = new Map();
      pairCounts.set(u, outMap);
    }
    let counts = outMap.get(v);
    if (!counts) {
      counts = { e: 0, q: 0 };
      outMap.set(v, counts);
    }
    if (item.isReply) counts.e += 1;
    if (item.isQuote) counts.q += 1;

    // Reply delay measurement when parent event exists
    if (item.isReply) {
      const dstEv = eventById.get(item.dst_event_id);
      if (dstEv) {
        const delay = item.created_at - dstEv.created_at;
        if (delay >= 0 && delay <= MAX_VALID_REPLY_DELAY_SEC) {
          let delays = replyDelaysByAuthor.get(u);
          if (!delays) {
            delays = [];
            replyDelaysByAuthor.set(u, delays);
          }
          delays.push(delay);
        }
      }
    }
  }

  const authors = Array.from(allAuthors);
  const N = authors.length;
  const result = new Map<string, AuthorMetrics>();
  if (N === 0) return result;

  const authorIndex = new Map<string, number>();
  for (let i = 0; i < N; i++) {
    authorIndex.set(authors[i], i);
  }

  // Build weighted directed adjacency and undirected neighbor sets
  const outEdges: Array<Array<{ to: number; w: number }>> = Array.from(
    { length: N },
    () => [],
  );
  const outWeightSum = new Float64Array(N);
  const inWeights: Array<number[]> = Array.from({ length: N }, () => []);
  const inDeg = new Int32Array(N);
  const outDeg = new Int32Array(N);
  const undirectedAdj: Array<Set<number>> = Array.from({ length: N }, () => new Set());

  for (const [u, outMap] of pairCounts.entries()) {
    const ui = authorIndex.get(u);
    if (ui === undefined) continue;
    for (const [v, { e, q }] of outMap.entries()) {
      const vi = authorIndex.get(v);
      if (vi === undefined || ui === vi) continue;
      const w = Math.log(1 + e + params.beta * q);
      if (w <= 0) continue;

      outEdges[ui].push({ to: vi, w });
      outWeightSum[ui] += w;
      inWeights[vi].push(w);
      outDeg[ui] += 1;
      inDeg[vi] += 1;
      undirectedAdj[ui].add(vi);
      undirectedAdj[vi].add(ui);
    }
  }

  // Power iteration PageRank (d = 0.85, 35 iterations)
  let pi = new Float64Array(N);
  let nextPi = new Float64Array(N);
  const initVal = 1 / N;
  pi.fill(initVal);

  const baseTeleport = (1 - PAGERANK_DAMPING) / N;

  for (let iter = 0; iter < PAGERANK_ITERATIONS; iter++) {
    nextPi.fill(baseTeleport);
    let danglingSum = 0;

    for (let u = 0; u < N; u++) {
      const sumW = outWeightSum[u];
      if (sumW <= 0) {
        danglingSum += pi[u];
      } else {
        const share = (PAGERANK_DAMPING * pi[u]) / sumW;
        const edgesU = outEdges[u];
        for (let j = 0; j < edgesU.length; j++) {
          const edge = edgesU[j];
          nextPi[edge.to] += share * edge.w;
        }
      }
    }

    if (danglingSum > 0) {
      const danglingShare = (PAGERANK_DAMPING * danglingSum) / N;
      for (let v = 0; v < N; v++) {
        nextPi[v] += danglingShare;
      }
    }

    const tmp = pi;
    pi = nextPi;
    nextPi = tmp;
  }

  // Compute N_eff, local clustering, median reply delay, and Rep(v)
  for (let i = 0; i < N; i++) {
    const pubkey = authors[i];
    const prNorm = N * pi[i];

    // Effective referrers N_eff = exp(-sum(p * ln(p)))
    const wList = inWeights[i];
    let nEff = 0;
    if (wList.length > 0) {
      let totalIn = 0;
      for (let j = 0; j < wList.length; j++) totalIn += wList[j];
      if (totalIn > 0) {
        let entropy = 0;
        for (let j = 0; j < wList.length; j++) {
          const p = wList[j] / totalIn;
          if (p > 0) entropy -= p * Math.log(p);
        }
        nEff = Math.exp(entropy);
      }
    }

    // Local clustering coefficient on undirected neighbor set
    const neighbors = Array.from(undirectedAdj[i]);
    let clustering = 0;
    const k = neighbors.length;
    if (k >= 2) {
      const sample = k > CLUSTERING_DEGREE_CAP ? neighbors.slice(0, CLUSTERING_DEGREE_CAP) : neighbors;
      const m = sample.length;
      let triangles = 0;
      for (let a = 0; a < m; a++) {
        const adjA = undirectedAdj[sample[a]];
        for (let b = a + 1; b < m; b++) {
          if (adjA.has(sample[b])) triangles += 1;
        }
      }
      clustering = (2 * triangles) / (m * (m - 1));
    }

    const delays = replyDelaysByAuthor.get(pubkey);
    const medReplyDelay = delays && delays.length > 0 ? Math.round(median(delays)) : null;

    // Optional structural bot damping eta_bot(v)
    let etaBot = 1.0;
    if (params.bot_damp) {
      const isInstantBot = medReplyDelay !== null && medReplyDelay < 5;
      const isZeroCluster = clustering < 0.005;
      if (isInstantBot && isZeroCluster) {
        etaBot = 0.15;
      } else if (isInstantBot) {
        etaBot = 0.4;
      } else if (inDeg[i] >= 3 && clustering === 0) {
        etaBot = 0.5;
      }
    }

    const repScore = prNorm * Math.log(1 + Math.max(0.25, nEff)) * etaBot;

    result.set(pubkey, {
      pubkey,
      pr_norm: prNorm,
      n_eff: nEff,
      rep_score: repScore,
      clustering,
      med_reply_delay: medReplyDelay,
      in_deg: inDeg[i],
      out_deg: outDeg[i],
      post_count: postCountByAuthor.get(pubkey) ?? 0,
      window_days: windowDays,
      computed_at: nowSec,
    });
  }

  return result;
}
