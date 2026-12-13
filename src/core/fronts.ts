import { collapseEventPairEdges, median, PAGERANK_DAMPING } from './pagerank';
import { matchFrontWithQuery, parseSearchTerms } from './search';
import type {
  AuthorMetrics,
  FrontSummary,
  LangCode,
  MathParams,
  ModelId,
  RegionFilter,
  StoredEdge,
  StoredEvent,
  StoredProfile,
  TimeWindow,
} from './types';
import { WINDOW_SECONDS } from './types';

class UnionFind {
  private parent = new Map<string, string>();

  find(x: string): string {
    let p = this.parent.get(x);
    if (!p) {
      this.parent.set(x, x);
      return x;
    }
    if (p !== x) {
      p = this.find(p);
      this.parent.set(x, p);
    }
    return p;
  }

  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) {
      this.parent.set(rb, ra);
    }
  }
}

/**
 * Model B baseline: Raw circular Post x Author PageRank (unweighted, unsaturation).
 */
function computeRawCircularPostPR(
  events: StoredEvent[],
  edges: StoredEdge[],
): Map<string, number> {
  const nodeIndex = new Map<string, number>();
  const getNode = (id: string): number => {
    let idx = nodeIndex.get(id);
    if (idx === undefined) {
      idx = nodeIndex.size;
      nodeIndex.set(id, idx);
    }
    return idx;
  };

  for (const ev of events) {
    getNode(`p:${ev.id}`);
    getNode(`a:${ev.pubkey}`);
  }
  for (const edge of edges) {
    getNode(`p:${edge.src_event_id}`);
    getNode(`p:${edge.dst_event_id}`);
    getNode(`a:${edge.src_pubkey}`);
    if (edge.dst_pubkey) getNode(`a:${edge.dst_pubkey}`);
  }

  const N = nodeIndex.size;
  const result = new Map<string, number>();
  if (N === 0) return result;

  const outAdj: number[][] = Array.from({ length: N }, () => []);
  for (const ev of events) {
    const pIdx = getNode(`p:${ev.id}`);
    const aIdx = getNode(`a:${ev.pubkey}`);
    outAdj[pIdx].push(aIdx);
    outAdj[aIdx].push(pIdx);
  }
  for (const edge of edges) {
    const srcIdx = getNode(`p:${edge.src_event_id}`);
    const dstIdx = getNode(`p:${edge.dst_event_id}`);
    outAdj[srcIdx].push(dstIdx);
  }

  let pr = new Float64Array(N);
  let nextPr = new Float64Array(N);
  pr.fill(1 / N);

  const iterations = 25;
  const base = (1 - PAGERANK_DAMPING) / N;

  for (let iter = 0; iter < iterations; iter++) {
    nextPr.fill(base);
    let dangling = 0;
    for (let u = 0; u < N; u++) {
      const deg = outAdj[u].length;
      if (deg === 0) {
        dangling += pr[u];
      } else {
        const share = (PAGERANK_DAMPING * pr[u]) / deg;
        const neighbors = outAdj[u];
        for (let j = 0; j < deg; j++) {
          nextPr[neighbors[j]] += share;
        }
      }
    }
    if (dangling > 0) {
      const share = (PAGERANK_DAMPING * dangling) / N;
      for (let v = 0; v < N; v++) nextPr[v] += share;
    }
    const tmp = pr;
    pr = nextPr;
    nextPr = tmp;
  }

  for (const ev of events) {
    const idx = nodeIndex.get(`p:${ev.id}`);
    if (idx !== undefined) {
      result.set(ev.id, N * pr[idx]);
    }
  }
  return result;
}

export interface ExtractFrontsOptions {
  window: TimeWindow;
  region: RegionFilter;
  model: ModelId;
  params: MathParams;
  limit?: number;
  /** Optional keyword / #hashtag query to filter fronts */
  query?: string;
  /** Optional event -> hashtags lookup for search matching */
  hashtagsByEvent?: Map<string, string[]>;
  /** Optional author profiles lookup for search matching */
  profiles?: Map<string, StoredProfile>;
  /** Reference timestamp in seconds (defaults to latest event created_at) */
  referenceTs?: number;
}

/**
 * Layer 3: Extract discourse fronts (weakly connected components) and compute
 * Model A / B / D / E scores with full 4-factor breakdowns.
 */
export function extractFronts(
  allEvents: StoredEvent[],
  allEdges: StoredEdge[],
  authorMetrics: Map<string, AuthorMetrics>,
  options: ExtractFrontsOptions,
): FrontSummary[] {
  if (allEvents.length === 0) return [];

  const allEventById = new Map<string, StoredEvent>();
  let latestGlobalTs = 0;
  for (const ev of allEvents) {
    allEventById.set(ev.id, ev);
    if (ev.created_at > latestGlobalTs) latestGlobalTs = ev.created_at;
  }

  const refTs = options.referenceTs ?? latestGlobalTs;
  const windowSec = WINDOW_SECONDS[options.window];
  const minTs = windowSec !== null ? refTs - windowSec : 0;

  // Filter edges and events in the active time window
  const windowEvents = allEvents.filter((ev) => ev.created_at >= minTs);
  const windowEventById = new Map<string, StoredEvent>();
  for (const ev of windowEvents) {
    windowEventById.set(ev.id, ev);
  }

  const windowEdges = allEdges.filter((e) => e.created_at >= minTs);
  const collapsedEdges = collapseEventPairEdges(windowEdges, allEventById);

  // Union-Find to form weakly connected components
  const uf = new UnionFind();
  for (const edge of collapsedEdges) {
    if (!options.params.quote_merge && !edge.isReply) {
      // Do not merge separate threads via quote-only edges when quote_merge=false
      uf.find(edge.src_event_id);
      continue;
    }
    uf.union(edge.src_event_id, edge.dst_event_id);
  }

  // Group present events and referenced missing parent IDs by component root
  const componentEvents = new Map<string, StoredEvent[]>();
  const componentMissingIds = new Map<string, Set<string>>();

  const addEventToComponent = (ev: StoredEvent) => {
    const root = uf.find(ev.id);
    let list = componentEvents.get(root);
    if (!list) {
      list = [];
      componentEvents.set(root, list);
    }
    list.push(ev);
  };

  // Include all window events that participate in at least one window edge
  const activeEventIds = new Set<string>();
  for (const edge of collapsedEdges) {
    activeEventIds.add(edge.src_event_id);
    activeEventIds.add(edge.dst_event_id);
  }

  for (const id of activeEventIds) {
    const ev = windowEventById.get(id) ?? allEventById.get(id);
    if (ev) {
      addEventToComponent(ev);
    } else {
      const root = uf.find(id);
      let missing = componentMissingIds.get(root);
      if (!missing) {
        missing = new Set();
        componentMissingIds.set(root, missing);
      }
      missing.add(id);
    }
  }

  // Group collapsed edges by component of src_event_id
  const componentEdges = new Map<string, typeof collapsedEdges>();
  for (const edge of collapsedEdges) {
    const root = uf.find(edge.src_event_id);
    let list = componentEdges.get(root);
    if (!list) {
      list = [];
      componentEdges.set(root, list);
    }
    list.push(edge);
  }

  // Compute Model B (raw circular Post x Author PR) lazily ONLY when Model B is requested
  const rawCircularPR =
    options.model === 'B'
      ? computeRawCircularPostPR(windowEvents, windowEdges)
      : new Map<string, number>();

  const { params } = options;
  const searchTerms = parseSearchTerms(options.query ?? '');
  const fronts: FrontSummary[] = [];

  for (const [compRoot, evList] of componentEvents.entries()) {
    const edgeList = componentEdges.get(compRoot) ?? [];
    if (evList.length < 2 && edgeList.length === 0) continue;

    // Sort events chronologically
    evList.sort((a, b) => a.created_at - b.created_at);

    // Keyword / #tag filter across all posts & authors in this front
    const searchMatch = matchFrontWithQuery(
      evList,
      searchTerms,
      options.hashtagsByEvent,
      options.profiles,
    );
    if (!searchMatch.matched) continue;

    // Author post counts & language distribution
    const authorPostCounts = new Map<string, number>();
    const langCounts = new Map<LangCode, number>();
    let jpCount = 0;
    let earliestTs = Infinity;
    let latestTs = 0;

    for (const ev of evList) {
      authorPostCounts.set(ev.pubkey, (authorPostCounts.get(ev.pubkey) ?? 0) + 1);
      langCounts.set(ev.lang, (langCounts.get(ev.lang) ?? 0) + 1);
      if (ev.lang === 'JP') jpCount += 1;
      if (ev.created_at < earliestTs) earliestTs = ev.created_at;
      if (ev.created_at > latestTs) latestTs = ev.created_at;
    }

    const postCount = evList.length;
    const isJp =
      jpCount >= 2 ||
      jpCount / postCount >= 0.25 ||
      (postCount <= 3 && jpCount >= 1);

    if (options.region === 'jp' && !isJp) continue;
    if (options.region === 'global' && isJp) continue;

    let dominantLang: LangCode = 'OTHER';
    let maxLangCount = 0;
    for (const [lang, cnt] of langCounts.entries()) {
      if (cnt > maxLangCount) {
        maxLangCount = cnt;
        dominantLang = lang;
      }
    }

    // Aggregate cross-author directed pairs inside this front
    const directedPairCounts = new Map<string, { u: string; v: string; e: number; q: number }>();
    const directedPairsSet = new Set<string>();
    const crossEdges: typeof collapsedEdges = [];
    let quoteEdgesCount = 0;

    for (const edge of edgeList) {
      const u = edge.src_pubkey;
      const v = edge.dst_pubkey;
      if (!v || u === v) continue;
      crossEdges.push(edge);

      const dirKey = `${u}->${v}`;
      directedPairsSet.add(dirKey);
      let entry = directedPairCounts.get(dirKey);
      if (!entry) {
        entry = { u, v, e: 0, q: 0 };
        directedPairCounts.set(dirKey, entry);
      }
      if (edge.isReply) entry.e += 1;
      if (edge.isQuote) {
        entry.q += 1;
        quoteEdgesCount += 1;
      }
    }

    // 1. M_ref(F) = sum_{(u->v), u!=v} ln(1 + e_uv + beta * q_uv) * Rep(u)
    let mRef = 0;
    for (const { u, e, q } of directedPairCounts.values()) {
      const repU = authorMetrics.get(u)?.rep_score ?? 0;
      mRef += Math.log(1 + e + params.beta * q) * repU;
    }

    // 2. K_eff(F) and K_combat(F)
    let kEntropy = 0;
    for (const cnt of authorPostCounts.values()) {
      const r = cnt / postCount;
      if (r > 0) kEntropy -= r * Math.log(r);
    }
    const kEff = Math.exp(kEntropy);
    const kCombat = Math.pow(Math.max(0, kEff - 1), params.alpha_k);

    // 3. Battle geometry G_battle(F)
    // B(F): bidirectional cross-author pairs (u->v AND v->u)
    const bidirSet = new Set<string>();
    for (const { u, v } of directedPairCounts.values()) {
      if (directedPairsSet.has(`${v}->${u}`)) {
        const undir = u < v ? `${u}|${v}` : `${v}|${u}`;
        bidirSet.add(undir);
      }
    }
    const bidirPairs = bidirSet.size;

    // U_nonHub(F): cross-author unordered pairs remaining after removing top-posting hub
    let hubAuthor = '';
    let maxAuthorPosts = -1;
    for (const [pubkey, cnt] of authorPostCounts.entries()) {
      if (cnt > maxAuthorPosts) {
        maxAuthorPosts = cnt;
        hubAuthor = pubkey;
      }
    }
    const nonHubPairsSet = new Set<string>();
    for (const { u, v } of directedPairCounts.values()) {
      if (u === hubAuthor || v === hubAuthor) continue;
      const undir = u < v ? `${u}|${v}` : `${v}|${u}`;
      nonHubPairsSet.add(undir);
    }
    const nonHubPairs = nonHubPairsSet.size;

    // L_alt(F): longest alternating cross-author chain length
    const parentsByEvent = new Map<string, Array<{ dstId: string; dstPubkey: string | null }>>();
    for (const edge of edgeList) {
      let arr = parentsByEvent.get(edge.src_event_id);
      if (!arr) {
        arr = [];
        parentsByEvent.set(edge.src_event_id, arr);
      }
      arr.push({ dstId: edge.dst_event_id, dstPubkey: edge.dst_pubkey });
    }

    const altDepth = new Map<string, number>();
    let maxAltDepth = 0;
    for (const ev of evList) {
      let best = 0;
      const parents = parentsByEvent.get(ev.id);
      if (parents) {
        for (const p of parents) {
          if (p.dstId === ev.id) continue;
          const parentEv = allEventById.get(p.dstId);
          const parentAuthor = parentEv?.pubkey ?? p.dstPubkey;
          if (!parentAuthor || parentAuthor === ev.pubkey) continue;
          // Guard against reversed timestamps / cycles
          if (parentEv && parentEv.created_at > ev.created_at) continue;
          const parentDepth = altDepth.get(p.dstId) ?? 0;
          if (parentDepth + 1 > best) {
            best = parentDepth + 1;
          }
        }
      }
      altDepth.set(ev.id, best);
      if (best > maxAltDepth) maxAltDepth = best;
    }

    const gBattle =
      (0.3 +
        params.gamma_b * bidirPairs +
        params.gamma_h * nonHubPairs +
        Math.log(1 + maxAltDepth)) *
      (1 + params.gamma_q * Math.log(1 + quoteEdgesCount));

    // 4. Discourse substance S_discourse(F)
    const cleanLens = evList.map((e) => e.clean_len);
    let subCount = 0;
    for (const len of cleanLens) {
      if (len >= params.sub_threshold) subCount += 1;
    }
    const rhoSub = subCount / postCount;
    const medianCleanLen = median(cleanLens);
    const sDiscourse = Math.pow(rhoSub, params.alpha_s) * Math.log(1 + medianCleanLen);

    // Compute all 4 model scores
    let modelB = 0;
    for (const ev of evList) {
      modelB += rawCircularPR.get(ev.id) ?? 0;
    }

    const modelA = postCount;
    const modelD = mRef * kCombat * gBattle;
    const modelE = modelD * sDiscourse;

    const scores: Record<ModelId, number> = {
      A: modelA,
      B: modelB,
      D: modelD,
      E: modelE,
    };

    // Representative / root event (prefer most referenced event inside component, fallback earliest)
    const inRefCount = new Map<string, number>();
    for (const edge of edgeList) {
      inRefCount.set(edge.dst_event_id, (inRefCount.get(edge.dst_event_id) ?? 0) + 1);
    }
    let topEvent = evList[0];
    let bestInRef = -1;
    for (const ev of evList) {
      const cnt = inRefCount.get(ev.id) ?? 0;
      if (cnt > bestInRef) {
        bestInRef = cnt;
        topEvent = ev;
      }
    }

    // Order participating authors by Rep(v) descending
    const authorPubkeys = Array.from(authorPostCounts.keys()).sort((a, b) => {
      const ra = authorMetrics.get(a)?.rep_score ?? 0;
      const rb = authorMetrics.get(b)?.rep_score ?? 0;
      return rb - ra;
    });

    const missingIds = Array.from(componentMissingIds.get(compRoot) ?? []);

    // Pick a secondary substantive post (different from topEvent) so SERP body complements the headline
    let secondaryEvent: StoredEvent | null = null;
    for (const ev of evList) {
      if (ev.id === topEvent.id) continue;
      if (!secondaryEvent || ev.clean_len > secondaryEvent.clean_len) {
        secondaryEvent = ev;
      }
    }

    const cleanFlat = (s: string, max: number) => {
      const flat = s.replace(/\s+/g, ' ').trim();
      return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
    };

    fronts.push({
      id: topEvent.id,
      eventIds: evList.map((e) => e.id),
      authorPubkeys,
      topEventId: topEvent.id,
      secondaryEventId: secondaryEvent?.id,
      snippet: topEvent.content ? cleanFlat(topEvent.content, 140) : '',
      secondarySnippet:
        secondaryEvent && secondaryEvent.content ? cleanFlat(secondaryEvent.content, 200) : undefined,
      matchedSnippet: searchMatch.matchedSnippet,
      matchedPostCount: searchMatch.matchedPostCount || undefined,
      latestTs,
      earliestTs,
      dominantLang,
      isJp,
      breakdown: {
        score: scores[options.model],
        scores,
        m_ref: mRef,
        k_eff: kEff,
        k_combat: kCombat,
        g_battle: gBattle,
        s_discourse: sDiscourse,
        bidir_pairs: bidirPairs,
        non_hub_pairs: nonHubPairs,
        max_alt_depth: maxAltDepth,
        quote_edges: quoteEdgesCount,
        rho_sub: rhoSub,
        median_clean_len: medianCleanLen,
        post_count: postCount,
        author_count: authorPubkeys.length,
        missing_parent_ids: missingIds,
      },
    });
  }

  fronts.sort((a, b) => b.breakdown.score - a.breakdown.score);
  const limit = options.limit ?? 50;
  return fronts.slice(0, limit);
}

export interface ExtractFrontsForRegionsOptions {
  window: TimeWindow;
  regions: RegionFilter[];
  model: ModelId;
  paramsForRegion: (region: RegionFilter) => MathParams;
  limit?: number;
  referenceTs?: number;
}

/**
 * Single-pass multi-region extraction for a given time window:
 * Runs collapseEventPairEdges + UnionFind + battle geometry ONCE per window,
 * then projects region-specific S_discourse (sub_threshold) and filters into each region bucket.
 */
export function extractFrontsForRegions(
  allEvents: StoredEvent[],
  allEdges: StoredEdge[],
  authorMetrics: Map<string, AuthorMetrics>,
  options: ExtractFrontsForRegionsOptions,
): Record<RegionFilter, FrontSummary[]> {
  const result: Record<RegionFilter, FrontSummary[]> = {
    all: [],
    jp: [],
    global: [],
  };
  if (allEvents.length === 0 || options.regions.length === 0) return result;

  // Base params (all graph/battle weights are shared across regions; only sub_threshold varies by region)
  const baseParams = options.paramsForRegion(options.regions[0]);
  const limit = options.limit ?? 50;

  const allEventById = new Map<string, StoredEvent>();
  let latestGlobalTs = 0;
  for (const ev of allEvents) {
    allEventById.set(ev.id, ev);
    if (ev.created_at > latestGlobalTs) latestGlobalTs = ev.created_at;
  }

  const refTs = options.referenceTs ?? latestGlobalTs;
  const windowSec = WINDOW_SECONDS[options.window];
  const minTs = windowSec !== null ? refTs - windowSec : 0;

  const windowEvents = allEvents.filter((ev) => ev.created_at >= minTs);
  const windowEventById = new Map<string, StoredEvent>();
  for (const ev of windowEvents) {
    windowEventById.set(ev.id, ev);
  }

  const windowEdges = allEdges.filter((e) => e.created_at >= minTs);
  const collapsedEdges = collapseEventPairEdges(windowEdges, allEventById);

  const uf = new UnionFind();
  for (const edge of collapsedEdges) {
    if (!baseParams.quote_merge && !edge.isReply) {
      uf.find(edge.src_event_id);
      continue;
    }
    uf.union(edge.src_event_id, edge.dst_event_id);
  }

  const componentEvents = new Map<string, StoredEvent[]>();
  const componentMissingIds = new Map<string, Set<string>>();

  const addEventToComponent = (ev: StoredEvent) => {
    const root = uf.find(ev.id);
    let list = componentEvents.get(root);
    if (!list) {
      list = [];
      componentEvents.set(root, list);
    }
    list.push(ev);
  };

  const activeEventIds = new Set<string>();
  for (const edge of collapsedEdges) {
    activeEventIds.add(edge.src_event_id);
    activeEventIds.add(edge.dst_event_id);
  }

  for (const id of activeEventIds) {
    const ev = windowEventById.get(id) ?? allEventById.get(id);
    if (ev) {
      addEventToComponent(ev);
    } else {
      const root = uf.find(id);
      let missing = componentMissingIds.get(root);
      if (!missing) {
        missing = new Set();
        componentMissingIds.set(root, missing);
      }
      missing.add(id);
    }
  }

  const componentEdges = new Map<string, typeof collapsedEdges>();
  for (const edge of collapsedEdges) {
    const root = uf.find(edge.src_event_id);
    let list = componentEdges.get(root);
    if (!list) {
      list = [];
      componentEdges.set(root, list);
    }
    list.push(edge);
  }

  const rawCircularPR =
    options.model === 'B'
      ? computeRawCircularPostPR(windowEvents, windowEdges)
      : new Map<string, number>();

  const regionParams = new Map<RegionFilter, MathParams>();
  for (const r of options.regions) {
    regionParams.set(r, options.paramsForRegion(r));
  }

  const cleanFlat = (s: string, max: number) => {
    const flat = s.replace(/\s+/g, ' ').trim();
    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
  };

  for (const [compRoot, evList] of componentEvents.entries()) {
    const edgeList = componentEdges.get(compRoot) ?? [];
    if (evList.length < 2 && edgeList.length === 0) continue;

    evList.sort((a, b) => a.created_at - b.created_at);

    const authorPostCounts = new Map<string, number>();
    const langCounts = new Map<LangCode, number>();
    let jpCount = 0;
    let earliestTs = Infinity;
    let latestTs = 0;

    for (const ev of evList) {
      authorPostCounts.set(ev.pubkey, (authorPostCounts.get(ev.pubkey) ?? 0) + 1);
      langCounts.set(ev.lang, (langCounts.get(ev.lang) ?? 0) + 1);
      if (ev.lang === 'JP') jpCount += 1;
      if (ev.created_at < earliestTs) earliestTs = ev.created_at;
      if (ev.created_at > latestTs) latestTs = ev.created_at;
    }

    const postCount = evList.length;
    const isJp =
      jpCount >= 2 ||
      jpCount / postCount >= 0.25 ||
      (postCount <= 3 && jpCount >= 1);

    const matchingRegions = options.regions.filter(
      (r) => r === 'all' || (r === 'jp' ? isJp : !isJp),
    );
    if (matchingRegions.length === 0) continue;

    let dominantLang: LangCode = 'OTHER';
    let maxLangCount = 0;
    for (const [lang, cnt] of langCounts.entries()) {
      if (cnt > maxLangCount) {
        maxLangCount = cnt;
        dominantLang = lang;
      }
    }

    const directedPairCounts = new Map<string, { u: string; v: string; e: number; q: number }>();
    const directedPairsSet = new Set<string>();
    let quoteEdgesCount = 0;

    for (const edge of edgeList) {
      const u = edge.src_pubkey;
      const v = edge.dst_pubkey;
      if (!v || u === v) continue;

      const dirKey = `${u}->${v}`;
      directedPairsSet.add(dirKey);
      let entry = directedPairCounts.get(dirKey);
      if (!entry) {
        entry = { u, v, e: 0, q: 0 };
        directedPairCounts.set(dirKey, entry);
      }
      if (edge.isReply) entry.e += 1;
      if (edge.isQuote) {
        entry.q += 1;
        quoteEdgesCount += 1;
      }
    }

    let mRef = 0;
    for (const { u, e, q } of directedPairCounts.values()) {
      const repU = authorMetrics.get(u)?.rep_score ?? 0;
      mRef += Math.log(1 + e + baseParams.beta * q) * repU;
    }

    let kEntropy = 0;
    for (const cnt of authorPostCounts.values()) {
      const r = cnt / postCount;
      if (r > 0) kEntropy -= r * Math.log(r);
    }
    const kEff = Math.exp(kEntropy);
    const kCombat = Math.pow(Math.max(0, kEff - 1), baseParams.alpha_k);

    const bidirSet = new Set<string>();
    for (const { u, v } of directedPairCounts.values()) {
      if (directedPairsSet.has(`${v}->${u}`)) {
        const undir = u < v ? `${u}|${v}` : `${v}|${u}`;
        bidirSet.add(undir);
      }
    }
    const bidirPairs = bidirSet.size;

    let hubAuthor = '';
    let maxAuthorPosts = -1;
    for (const [pubkey, cnt] of authorPostCounts.entries()) {
      if (cnt > maxAuthorPosts) {
        maxAuthorPosts = cnt;
        hubAuthor = pubkey;
      }
    }
    const nonHubPairsSet = new Set<string>();
    for (const { u, v } of directedPairCounts.values()) {
      if (u === hubAuthor || v === hubAuthor) continue;
      const undir = u < v ? `${u}|${v}` : `${v}|${u}`;
      nonHubPairsSet.add(undir);
    }
    const nonHubPairs = nonHubPairsSet.size;

    const parentsByEvent = new Map<string, Array<{ dstId: string; dstPubkey: string | null }>>();
    for (const edge of edgeList) {
      let arr = parentsByEvent.get(edge.src_event_id);
      if (!arr) {
        arr = [];
        parentsByEvent.set(edge.src_event_id, arr);
      }
      arr.push({ dstId: edge.dst_event_id, dstPubkey: edge.dst_pubkey });
    }

    const altDepth = new Map<string, number>();
    let maxAltDepth = 0;
    for (const ev of evList) {
      let best = 0;
      const parents = parentsByEvent.get(ev.id);
      if (parents) {
        for (const p of parents) {
          if (p.dstId === ev.id) continue;
          const parentEv = allEventById.get(p.dstId);
          const parentAuthor = parentEv?.pubkey ?? p.dstPubkey;
          if (!parentAuthor || parentAuthor === ev.pubkey) continue;
          if (parentEv && parentEv.created_at > ev.created_at) continue;
          const parentDepth = altDepth.get(p.dstId) ?? 0;
          if (parentDepth + 1 > best) best = parentDepth + 1;
        }
      }
      altDepth.set(ev.id, best);
      if (best > maxAltDepth) maxAltDepth = best;
    }

    const gBattle =
      (0.3 +
        baseParams.gamma_b * bidirPairs +
        baseParams.gamma_h * nonHubPairs +
        Math.log(1 + maxAltDepth)) *
      (1 + baseParams.gamma_q * Math.log(1 + quoteEdgesCount));

    const cleanLens = evList.map((e) => e.clean_len);
    const medianCleanLen = median(cleanLens);

    let modelB = 0;
    for (const ev of evList) {
      modelB += rawCircularPR.get(ev.id) ?? 0;
    }
    const modelA = postCount;
    const modelD = mRef * kCombat * gBattle;

    const inRefCount = new Map<string, number>();
    for (const edge of edgeList) {
      inRefCount.set(edge.dst_event_id, (inRefCount.get(edge.dst_event_id) ?? 0) + 1);
    }
    let topEvent = evList[0];
    let bestInRef = -1;
    for (const ev of evList) {
      const cnt = inRefCount.get(ev.id) ?? 0;
      if (cnt > bestInRef) {
        bestInRef = cnt;
        topEvent = ev;
      }
    }

    const authorPubkeys = Array.from(authorPostCounts.keys()).sort((a, b) => {
      const ra = authorMetrics.get(a)?.rep_score ?? 0;
      const rb = authorMetrics.get(b)?.rep_score ?? 0;
      return rb - ra;
    });

    const missingIds = Array.from(componentMissingIds.get(compRoot) ?? []);

    let secondaryEvent: StoredEvent | null = null;
    for (const ev of evList) {
      if (ev.id === topEvent.id) continue;
      if (!secondaryEvent || ev.clean_len > secondaryEvent.clean_len) {
        secondaryEvent = ev;
      }
    }

    const eventIds = evList.map((e) => e.id);
    const snippet = topEvent.content ? cleanFlat(topEvent.content, 140) : '';
    const secondarySnippet =
      secondaryEvent && secondaryEvent.content ? cleanFlat(secondaryEvent.content, 200) : undefined;

    for (const region of matchingRegions) {
      const rParams = regionParams.get(region)!;
      let subCount = 0;
      for (const len of cleanLens) {
        if (len >= rParams.sub_threshold) subCount += 1;
      }
      const rhoSub = subCount / postCount;
      const sDiscourse = Math.pow(rhoSub, rParams.alpha_s) * Math.log(1 + medianCleanLen);
      const modelE = modelD * sDiscourse;
      const scores: Record<ModelId, number> = {
        A: modelA,
        B: modelB,
        D: modelD,
        E: modelE,
      };

      result[region].push({
        id: topEvent.id,
        eventIds,
        authorPubkeys,
        topEventId: topEvent.id,
        secondaryEventId: secondaryEvent?.id,
        snippet,
        secondarySnippet,
        latestTs,
        earliestTs,
        dominantLang,
        isJp,
        breakdown: {
          score: scores[options.model],
          scores,
          m_ref: mRef,
          k_eff: kEff,
          k_combat: kCombat,
          g_battle: gBattle,
          s_discourse: sDiscourse,
          bidir_pairs: bidirPairs,
          non_hub_pairs: nonHubPairs,
          max_alt_depth: maxAltDepth,
          quote_edges: quoteEdgesCount,
          rho_sub: rhoSub,
          median_clean_len: medianCleanLen,
          post_count: postCount,
          author_count: authorPubkeys.length,
          missing_parent_ids: missingIds,
        },
      });
    }
  }

  for (const region of options.regions) {
    result[region].sort((a, b) => b.breakdown.score - a.breakdown.score);
    result[region] = result[region].slice(0, limit);
  }

  return result;
}
