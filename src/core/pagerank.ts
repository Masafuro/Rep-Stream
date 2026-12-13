import type { AuthorMetrics, MathParams, StoredEdge, StoredEvent } from './types';

export const PAGERANK_DAMPING = 0.85;
export const PAGERANK_ITERATIONS = 35;
const MAX_VALID_REPLY_DELAY_SEC = 7 * 24 * 3600;
const CLUSTERING_DEGREE_CAP = 250;

export interface AuthorPairAggregate {
  src_pubkey: string;
  dst_pubkey: string;
  reply_count: number;
  quote_count: number;
}

export interface AuthorMetricsAggregateInput {
  pairs: AuthorPairAggregate[];
  postCountByAuthor: Map<string, number>;
  replyDelaysByAuthor?: Map<string, number[]>;
}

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
 */
export function collapseEventPairEdges(
  edges: StoredEdge[],
  eventById: Map<string, Pick<StoredEvent, 'pubkey'>>,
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
 * Layer 2 (v0.3 Sybil-resistant):
 * Saturated Author Graph PageRank with Bidirectional-Core Teleportation.
 *
 * Why core-weighted teleportation:
 * - Standard uniform teleportation gives (1-d)/N initial mass to every disposable sybil key
 *   (inDeg=0, bidirDeg=0). If 100 airdrop scam bots reply to 1 SEO bot, uniform PR inflates
 *   that bot's Rep(v).
 * - Weighting teleport & dangling redistribution by ln(1 + bidirDeg(v)) concentrates seed mass
 *   strictly on authors participating in genuine two-way discourse, collapsing zero-inDeg sybil
 *   swarms to 0 mass without any blacklist.
 * - On tiny graphs with no bidirectional pairs yet, falls back safely to inDeg>0 then uniform.
 */
export function computeAuthorMetricsFromAggregates(
  input: AuthorMetricsAggregateInput,
  params: MathParams,
  nowSec: number,
  windowDays = 14,
): Map<string, AuthorMetrics> {
  const { pairs, postCountByAuthor, replyDelaysByAuthor } = input;
  const allAuthors = new Set<string>();

  for (const pk of postCountByAuthor.keys()) {
    allAuthors.add(pk);
  }
  for (const p of pairs) {
    if (p.src_pubkey === p.dst_pubkey) continue;
    allAuthors.add(p.src_pubkey);
    allAuthors.add(p.dst_pubkey);
  }

  const authors = Array.from(allAuthors);
  const N = authors.length;
  const result = new Map<string, AuthorMetrics>();
  if (N === 0) return result;

  const authorIndex = new Map<string, number>();
  for (let i = 0; i < N; i++) {
    authorIndex.set(authors[i], i);
  }

  const outEdges: Array<Array<{ to: number; w: number }>> = Array.from(
    { length: N },
    () => [],
  );
  const outWeightSum = new Float64Array(N);
  const inEdges: Array<Array<{ from: number; w: number }>> = Array.from(
    { length: N },
    () => [],
  );
  const inDeg = new Int32Array(N);
  const outDeg = new Int32Array(N);
  const undirectedAdj: Array<Set<number>> = Array.from({ length: N }, () => new Set());
  const directedSet = new Set<string>();

  for (const p of pairs) {
    const ui = authorIndex.get(p.src_pubkey);
    const vi = authorIndex.get(p.dst_pubkey);
    if (ui === undefined || vi === undefined || ui === vi) continue;
    const w = Math.log(1 + p.reply_count + params.beta * p.quote_count);
    if (w <= 0) continue;

    outEdges[ui].push({ to: vi, w });
    outWeightSum[ui] += w;
    inEdges[vi].push({ from: ui, w });
    outDeg[ui] += 1;
    inDeg[vi] += 1;
    undirectedAdj[ui].add(vi);
    undirectedAdj[vi].add(ui);
    directedSet.add(`${ui}:${vi}`);
  }

  // Count bidirectional discourse partners per author for sybil-resistant teleportation
  const bidirDeg = new Int32Array(N);
  for (let u = 0; u < N; u++) {
    const edgesU = outEdges[u];
    for (let j = 0; j < edgesU.length; j++) {
      const v = edgesU[j].to;
      if (directedSet.has(`${v}:${u}`)) {
        bidirDeg[u] += 1;
      }
    }
  }

  const teleport = new Float64Array(N);
  let seedSum = 0;
  for (let i = 0; i < N; i++) {
    if (bidirDeg[i] > 0) {
      const s = Math.log(1 + bidirDeg[i]);
      teleport[i] = s;
      seedSum += s;
    }
  }

  // Safe fallbacks for tiny bootstrap graphs with zero bidirectional pairs
  if (seedSum <= 0) {
    for (let i = 0; i < N; i++) {
      if (inDeg[i] > 0) {
        teleport[i] = 1;
        seedSum += 1;
      }
    }
  }
  if (seedSum <= 0) {
    teleport.fill(1 / N);
  } else {
    for (let i = 0; i < N; i++) {
      teleport[i] /= seedSum;
    }
  }

  // Power iteration PageRank (d = 0.85, 35 iterations) with core teleport vector
  let pi = new Float64Array(teleport);
  let nextPi = new Float64Array(N);

  for (let iter = 0; iter < PAGERANK_ITERATIONS; iter++) {
    for (let i = 0; i < N; i++) {
      nextPi[i] = (1 - PAGERANK_DAMPING) * teleport[i];
    }
    let danglingSum = 0;

    for (let u = 0; u < N; u++) {
      const sumW = outWeightSum[u];
      if (sumW <= 0) {
        danglingSum += pi[u];
      } else if (pi[u] > 0) {
        const share = (PAGERANK_DAMPING * pi[u]) / sumW;
        const edgesU = outEdges[u];
        for (let j = 0; j < edgesU.length; j++) {
          const edge = edgesU[j];
          nextPi[edge.to] += share * edge.w;
        }
      }
    }

    if (danglingSum > 0) {
      const dFactor = PAGERANK_DAMPING * danglingSum;
      for (let v = 0; v < N; v++) {
        if (teleport[v] > 0) {
          nextPi[v] += dFactor * teleport[v];
        }
      }
    }

    const tmp = pi;
    pi = nextPi;
    nextPi = tmp;
  }

  // Normalize PR against active core size so Rep scale stays intuitive regardless of sybil count
  let activeNodes = 0;
  for (let i = 0; i < N; i++) {
    if (pi[i] > 1e-12) activeNodes += 1;
  }
  const normFactor = Math.max(1, activeNodes);

  for (let i = 0; i < N; i++) {
    const pubkey = authors[i];
    const prNorm = normFactor * pi[i];

    // Weight incoming referrers by their PR participation so 0-mass sybils cannot inflate N_eff
    const incoming = inEdges[i];
    let nEff = 0;
    if (incoming.length > 0) {
      let totalIn = 0;
      const effWeights: number[] = [];
      for (let j = 0; j < incoming.length; j++) {
        const ref = incoming[j];
        const senderMass = pi[ref.from];
        if (senderMass <= 1e-12) continue;
        const ew = ref.w * Math.min(2, normFactor * senderMass);
        if (ew > 0) {
          effWeights.push(ew);
          totalIn += ew;
        }
      }
      if (totalIn > 0) {
        let entropy = 0;
        for (let j = 0; j < effWeights.length; j++) {
          const p = effWeights[j] / totalIn;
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

    const delays = replyDelaysByAuthor?.get(pubkey);
    const medReplyDelay = delays && delays.length > 0 ? Math.round(median(delays)) : null;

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

/**
 * Convenience wrapper operating directly on in-memory events and edges
 * (used by browser PWA mode and unit tests).
 */
export function computeAuthorMetrics(
  events: StoredEvent[],
  edges: StoredEdge[],
  params: MathParams,
  nowSec: number,
  windowDays = 14,
): Map<string, AuthorMetrics> {
  const eventById = new Map<string, StoredEvent>();
  const postCountByAuthor = new Map<string, number>();

  for (const ev of events) {
    eventById.set(ev.id, ev);
    postCountByAuthor.set(ev.pubkey, (postCountByAuthor.get(ev.pubkey) ?? 0) + 1);
  }

  const collapsed = collapseEventPairEdges(edges, eventById);
  const pairMap = new Map<string, AuthorPairAggregate>();
  const replyDelaysByAuthor = new Map<string, number[]>();

  for (const item of collapsed) {
    const u = item.src_pubkey;
    const v = item.dst_pubkey;
    if (!v || u === v) continue;

    const key = `${u}->${v}`;
    let entry = pairMap.get(key);
    if (!entry) {
      entry = { src_pubkey: u, dst_pubkey: v, reply_count: 0, quote_count: 0 };
      pairMap.set(key, entry);
    }
    if (item.isReply) entry.reply_count += 1;
    if (item.isQuote) entry.quote_count += 1;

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

  return computeAuthorMetricsFromAggregates(
    {
      pairs: Array.from(pairMap.values()),
      postCountByAuthor,
      replyDelaysByAuthor,
    },
    params,
    nowSec,
    windowDays,
  );
}
