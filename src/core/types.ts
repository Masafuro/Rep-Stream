export type LangCode = 'JP' | 'ZH' | 'RU' | 'AR' | 'KO' | 'LATIN' | 'OTHER';

export type EdgeType = 'reply' | 'root' | 'quote';

export type ModelId = 'A' | 'B' | 'D' | 'E';

export type TimeWindow = '1h' | '3h' | '24h' | '72h' | '7d' | '14d' | '30d' | 'all';

export type RegionFilter = 'all' | 'global' | 'jp';

export interface RawNostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig?: string;
}

export interface StoredEvent {
  id: string;
  pubkey: string;
  created_at: number;
  content: string;
  clean_len: number;
  lang: LangCode;
  is_isolated: 0 | 1;
  has_reply: 0 | 1;
  has_quote: 0 | 1;
  relays: string[];
  is_backfill: 0 | 1;
  ingested_at: number;
}

export interface StoredEdge {
  /** Composite key: `${src_event_id}:${dst_event_id}:${edge_type}` */
  key: string;
  src_event_id: string;
  dst_event_id: string;
  src_pubkey: string;
  dst_pubkey: string | null;
  edge_type: EdgeType;
  created_at: number;
}

export interface StoredHashtag {
  /** Composite key: `${event_id}:${tag}` */
  key: string;
  event_id: string;
  tag: string;
  created_at: number;
}

export interface StoredProfile {
  pubkey: string;
  name?: string;
  display_name?: string;
  picture?: string;
  nip05?: string;
  updated_at: number;
}

export interface AuthorMetrics {
  pubkey: string;
  pr_norm: number;
  n_eff: number;
  rep_score: number;
  clustering: number;
  med_reply_delay: number | null;
  in_deg: number;
  out_deg: number;
  post_count: number;
  window_days: number;
  computed_at: number;
}

export interface IngestStatBucket {
  /** 5-minute aligned UNIX timestamp (seconds) */
  bucket_ts: number;
  total_received: number;
  machine_dropped: number;
  isolated_count: number;
  reply_count: number;
  quote_count: number;
}

export interface RelayCursor {
  relay_url: string;
  newest_ts: number | null;
  oldest_ts: number | null;
  total_fetched: number;
  updated_at: number;
}

export interface MathParams {
  beta: number;
  alpha_k: number;
  gamma_b: number;
  gamma_h: number;
  gamma_q: number;
  sub_threshold: number;
  alpha_s: number;
  bot_damp: boolean;
  quote_merge: boolean;
}

export const DEFAULT_MATH_PARAMS: MathParams = {
  beta: 2.5,
  alpha_k: 0.85,
  gamma_b: 1.4,
  gamma_h: 0.8,
  gamma_q: 0.5,
  sub_threshold: 35,
  alpha_s: 1.5,
  bot_damp: false,
  quote_merge: true,
};

export interface FrontScoreBreakdown {
  score: number;
  scores: Record<ModelId, number>;
  m_ref: number;
  k_eff: number;
  k_combat: number;
  g_battle: number;
  s_discourse: number;
  bidir_pairs: number;
  non_hub_pairs: number;
  max_alt_depth: number;
  quote_edges: number;
  rho_sub: number;
  median_clean_len: number;
  post_count: number;
  author_count: number;
  missing_parent_ids: string[];
}

export interface FrontSummary {
  id: string;
  eventIds: string[];
  authorPubkeys: string[];
  topEventId: string;
  secondaryEventId?: string;
  /** Primary headline text (lead / most referenced post) */
  snippet: string;
  /** Secondary excerpt from another substantive post in the front (for non-duplicate SERP body) */
  secondarySnippet?: string;
  /** Matched post excerpt when a search query is active */
  matchedSnippet?: string;
  /** Number of posts in this front matching the search query */
  matchedPostCount?: number;
  latestTs: number;
  earliestTs: number;
  dominantLang: LangCode;
  isJp: boolean;
  breakdown: FrontScoreBreakdown;
}

export interface TrendingTerm {
  term: string;
  frontCount: number;
}

export const WINDOW_SECONDS: Record<TimeWindow, number | null> = {
  '1h': 3600,
  '3h': 3 * 3600,
  '24h': 24 * 3600,
  '72h': 72 * 3600,
  '7d': 7 * 24 * 3600,
  '14d': 14 * 24 * 3600,
  '30d': 30 * 24 * 3600,
  all: null,
};
