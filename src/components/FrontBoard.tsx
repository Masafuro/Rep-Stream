import React, { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Globe, SlidersHorizontal } from 'lucide-react';
import { parseSearchTerms } from '../core/search';
import type {
  AuthorMetrics,
  FrontSummary,
  MathParams,
  ModelId,
  RegionFilter,
  StoredProfile,
  TimeWindow,
  TrendingTerm,
} from '../core/types';
import {
  displayAuthorName,
  formatRelativeTime,
  formatScore,
  formatSpanHours,
  pubkeyColor,
  shortHex,
} from '../utils/format';
import { TuningPanel } from './TuningPanel';

interface FrontBoardProps {
  query: string;
  fronts: FrontSummary[];
  trendingTerms: TrendingTerm[];
  prevRanks: Map<string, number>;
  profiles: Map<string, StoredProfile>;
  authorMetrics: Map<string, AuthorMetrics>;
  window: TimeWindow;
  region: RegionFilter;
  model: ModelId;
  params: MathParams;
  showTools: boolean;
  isComputing: boolean;
  backfilling: boolean;
  nip50Searching: boolean;
  statusMessage: string;
  stats: {
    totalEvents: number;
    totalEdges: number;
    totalAuthors: number;
    earliestTs: number | null;
    latestTs: number | null;
    computeMs: number;
  };
  onWindowChange: (w: TimeWindow) => void;
  onRegionChange: (r: RegionFilter) => void;
  onModelChange: (m: ModelId) => void;
  onParamsChange: (p: MathParams) => void;
  onSelectFront: (front: FrontSummary) => void;
  onQuickSearch: (term: string) => void;
  onNip50Search: () => void;
}

const WINDOWS: Array<{ id: TimeWindow; label: string }> = [
  { id: '1h', label: '1時間' },
  { id: '3h', label: '3時間' },
  { id: '24h', label: '24時間' },
  { id: '72h', label: '72時間' },
  { id: '7d', label: '7日' },
  { id: '30d', label: '30日' },
  { id: 'all', label: '全期間' },
];

const REGIONS: Array<{ id: RegionFilter; label: string }> = [
  { id: 'all', label: 'すべての圏域' },
  { id: 'global', label: 'Global' },
  { id: 'jp', label: '日本語 (JP)' },
];

const MODELS: Array<{ id: ModelId; label: string; short: string }> = [
  { id: 'E', label: 'Model E (言論戦争指数)', short: 'Model E' },
  { id: 'D', label: 'Model D (純グラフ)', short: 'Model D' },
  { id: 'B', label: 'Model B (素PR)', short: 'Model B' },
  { id: 'A', label: 'Model A (投稿数計量)', short: 'Model A' },
];

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function HighlightedText({ text, terms }: { text: string; terms: string[] }) {
  if (terms.length === 0) return <>{text}</>;
  const cleaned = terms
    .map((t) => (t.startsWith('#') && t.length > 1 ? t.slice(1) : t))
    .filter(Boolean);
  if (cleaned.length === 0) return <>{text}</>;

  const regex = new RegExp(`(${cleaned.map(escapeRegex).join('|')})`, 'gi');
  const parts = text.split(regex);
  return (
    <>
      {parts.map((part, idx) =>
        idx % 2 === 1 ? (
          <mark key={idx} className="serp-mark">
            {part}
          </mark>
        ) : (
          <React.Fragment key={idx}>{part}</React.Fragment>
        ),
      )}
    </>
  );
}

export const FrontBoard: React.FC<FrontBoardProps> = ({
  query,
  fronts,
  trendingTerms,
  prevRanks,
  profiles,
  authorMetrics,
  window,
  region,
  model,
  params,
  showTools,
  isComputing,
  backfilling,
  nip50Searching,
  statusMessage,
  stats,
  onWindowChange,
  onRegionChange,
  onModelChange,
  onParamsChange,
  onSelectFront,
  onQuickSearch,
  onNip50Search,
}) => {
  const [showSliders, setShowSliders] = useState(false);
  const terms = useMemo(() => parseSearchTerms(query), [query]);

  const maxFactors = useMemo(() => {
    let mRef = 1;
    let kCombat = 1;
    let gBattle = 1;
    let sDisc = 1;
    for (const f of fronts) {
      if (f.breakdown.m_ref > mRef) mRef = f.breakdown.m_ref;
      if (f.breakdown.k_combat > kCombat) kCombat = f.breakdown.k_combat;
      if (f.breakdown.g_battle > gBattle) gBattle = f.breakdown.g_battle;
      if (f.breakdown.s_discourse > sDisc) sDisc = f.breakdown.s_discourse;
    }
    return { mRef, kCombat, gBattle, sDisc };
  }, [fronts]);

  const currentModelLabel = MODELS.find((m) => m.id === model)?.label ?? model;

  return (
    <div className="serp-body">
      {/* Google-style Tools Drawer (hidden until "ツール" is toggled) */}
      {showTools && (
        <div className="g-tools-drawer">
          <div className="g-tools-row">
            <div className="g-tool-group">
              <span className="control-label">期間</span>
              <div className="segmented">
                {WINDOWS.map((w) => (
                  <button
                    key={w.id}
                    className={`seg-btn ${window === w.id ? 'active' : ''}`}
                    onClick={() => onWindowChange(w.id)}
                  >
                    {w.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="g-tool-group">
              <span className="control-label">圏域</span>
              <div className="segmented">
                {REGIONS.map((r) => (
                  <button
                    key={r.id}
                    className={`seg-btn ${region === r.id ? 'active' : ''}`}
                    onClick={() => onRegionChange(r.id)}
                  >
                    {r.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="g-tool-group">
              <span className="control-label">数理モデル</span>
              <div className="segmented">
                {MODELS.map((m) => (
                  <button
                    key={m.id}
                    className={`seg-btn ${model === m.id ? 'active' : ''}`}
                    onClick={() => onModelChange(m.id)}
                  >
                    {m.short}
                  </button>
                ))}
              </div>
            </div>

            <button
              className={`btn btn-sm ${showSliders ? 'btn-active' : ''}`}
              onClick={() => setShowSliders((v) => !v)}
            >
              <SlidersHorizontal size={13} /> 数理スライダー
            </button>
          </div>

          {showSliders && <TuningPanel params={params} onChange={onParamsChange} />}
        </div>
      )}

      {/* Classic Google Result Stats Line */}
      <div className="g-result-stats-row">
        <div className="g-result-stats">
          約 <strong>{fronts.length}</strong> 戦線 （{(stats.computeMs / 1000).toFixed(3)} 秒 ·{' '}
          {currentModelLabel} · 蓄積 {stats.totalEvents.toLocaleString()} 件）
          {query && (
            <span className="g-query-echo">
              「{query}」の検索結果
            </span>
          )}
          {isComputing && <span className="meta-pill">計算中...</span>}
          {backfilling && <span className="meta-pill pill-info">{statusMessage}</span>}
        </div>

        {query.trim().length > 0 && (
          <button
            className="btn btn-sm btn-active"
            disabled={nip50Searching}
            onClick={onNip50Search}
            title="ローカルDBに少ない話題を NIP-50 対応リレーから直接検索して取り込む"
          >
            <Globe size={13} className={nip50Searching ? 'spin' : ''} />
            {nip50Searching ? 'Nostr 全域を検索中...' : 'Nostr 全域から追加検索 (NIP-50)'}
          </button>
        )}
      </div>

      {/* Main SERP two-column layout: results left, subtle Knowledge Panel right */}
      <div className="g-serp-grid">
        <div className="g-serp-results">
          {fronts.length === 0 ? (
            <div className="g-empty-serp">
              <p className="g-empty-heading">
                {query
                  ? `「${query}」に一致する戦線は、現在のローカル蓄積データ内に見つかりませんでした。`
                  : backfilling
                    ? '公開リレーから参照ストリームを収集しています...'
                    : '現在の期間・圏域に一致する戦線がありません。'}
              </p>
              <ul className="g-empty-tips">
                {query && (
                  <li>
                    右上の <strong>「Nostr 全域から追加検索 (NIP-50)」</strong> を押すと、公開検索リレーから該当トピックと周辺スレッドを直接引き寄せられます。
                  </li>
                )}
                <li>
                  日本語圏の戦線を見る場合は、右上の <strong>「JP過去掘り」</strong> を押すか、「ツール」から期間を <strong>72時間 / 全期間</strong> に広げてください。
                </li>
                <li>別のキーワードや、右のトレンドワードから検索してみてください。</li>
              </ul>
            </div>
          ) : (
            fronts.map((front, index) => {
              const rank = index + 1;
              const prevRank = prevRanks.get(front.id);
              const delta = prevRank !== undefined ? prevRank - rank : null;
              const b = front.breakdown;
              const leadAuthor = front.authorPubkeys[0];
              const leadName = leadAuthor
                ? displayAuthorName(leadAuthor, profiles.get(leadAuthor))
                : 'unknown';

              const pct = (val: number, max: number) =>
                `${Math.min(100, Math.max(3, (val / Math.max(max, 1e-6)) * 100)).toFixed(0)}%`;

              const headlineText = front.snippet || '(テキストなし / メディア・URIのみ)';
              const bodyExcerpt =
                front.matchedSnippet && front.matchedSnippet !== front.snippet
                  ? front.matchedSnippet
                  : front.snippet;

              return (
                <article
                  key={front.id}
                  className="g-result-item"
                  onClick={() => onSelectFront(front)}
                >
                  {/* 1. Breadcrumb / Site line */}
                  <div className="g-result-cite-row">
                    <span
                      className="g-site-favicon"
                      style={{
                        backgroundColor: leadAuthor ? pubkeyColor(leadAuthor) : '#38bdf8',
                      }}
                    >
                      {rank}
                    </span>
                    <div className="g-site-meta">
                      <div className="g-site-name">
                        {leadName}
                        {front.authorPubkeys.length > 1 && (
                          <span className="g-site-others">
                            {' '}
                            ほか {front.authorPubkeys.length - 1}名
                          </span>
                        )}
                        <span className="g-lang-tag">{front.isJp ? 'JP' : front.dominantLang}</span>
                      </div>
                      <div className="g-cite-url mono">
                        nostr://front/{shortHex(front.id, 6, 4)} › 参戦 {b.author_count}人 (Keff{' '}
                        {b.k_eff.toFixed(1)}) · bidir {b.bidir_pairs} · nonHub {b.non_hub_pairs} ·
                        alt {b.max_alt_depth}
                        {b.quote_edges > 0 ? ` · q ${b.quote_edges}` : ''}
                      </div>
                    </div>

                    <div className="g-score-pill-wrap">
                      {delta !== null && delta !== 0 && (
                        <span className={`rank-delta ${delta > 0 ? 'up' : 'down'}`}>
                          {delta > 0 ? <ArrowUp size={11} /> : <ArrowDown size={11} />}
                          {Math.abs(delta)}
                        </span>
                      )}
                      <span
                        className="g-score-badge mono"
                        title={`M_ref:${formatScore(b.m_ref)} × K:${formatScore(b.k_combat)} × G:${formatScore(b.g_battle)} × S:${formatScore(b.s_discourse)}`}
                      >
                        {model === 'E' ? 'WarIndex' : `Model ${model}`} {formatScore(b.score)}
                      </span>
                    </div>
                  </div>

                  {/* 2. Blue Google-style title link */}
                  <h3 className="g-result-title">
                    <HighlightedText text={headlineText} terms={terms} />
                  </h3>

                  {/* 3. Snippet with highlighted search matches */}
                  <p className="g-result-snippet">
                    <span className="g-snippet-date">
                      {formatRelativeTime(front.latestTs)} —{' '}
                    </span>
                    {front.matchedPostCount ? (
                      <span className="g-hit-badge">戦線内 {front.matchedPostCount}件ヒット · </span>
                    ) : null}
                    <HighlightedText
                      text={bodyExcerpt || '(本文なし)'}
                      terms={terms}
                    />
                  </p>

                  {/* 4. Compact Sitelink-style metrics & 4-factor mini bars */}
                  <div className="g-result-foot">
                    <div className="g-result-tags">
                      <span>投稿 {b.post_count}</span>
                      <span>
                        実質中央 {Math.round(b.median_clean_len)}字 ({Math.round(b.rho_sub * 100)}%)
                      </span>
                      {b.missing_parent_ids.length > 0 && (
                        <span>欠損親 {b.missing_parent_ids.length}</span>
                      )}
                    </div>

                    <div className="g-mini-bars" title="左から M_ref / K_combat / G_battle / S_discourse">
                      <span className="g-mini-bar-item">
                        M
                        <span className="g-bar-track">
                          <span className="factor-fill fill-m" style={{ width: pct(b.m_ref, maxFactors.mRef) }} />
                        </span>
                      </span>
                      <span className="g-mini-bar-item">
                        K
                        <span className="g-bar-track">
                          <span className="factor-fill fill-k" style={{ width: pct(b.k_combat, maxFactors.kCombat) }} />
                        </span>
                      </span>
                      <span className="g-mini-bar-item">
                        G
                        <span className="g-bar-track">
                          <span className="factor-fill fill-g" style={{ width: pct(b.g_battle, maxFactors.gBattle) }} />
                        </span>
                      </span>
                      <span className="g-mini-bar-item">
                        S
                        <span className="g-bar-track">
                          <span className="factor-fill fill-s" style={{ width: pct(b.s_discourse, maxFactors.sDisc) }} />
                        </span>
                      </span>
                    </div>
                  </div>
                </article>
              );
            })
          )}
        </div>

        {/* Right: Google Knowledge-Panel-style Observatory Card */}
        <aside className="g-knowledge-panel">
          <div className="g-kp-card">
            <div className="g-kp-title">RepStream 観測インデックス</div>
            <div className="g-kp-sub">ローカル IndexedDB × 参照グラフ PageRank</div>

            <dl className="g-kp-stats">
              <div>
                <dt>蓄積イベント</dt>
                <dd className="mono">{stats.totalEvents.toLocaleString()}</dd>
              </div>
              <div>
                <dt>参照エッジ</dt>
                <dd className="mono">{stats.totalEdges.toLocaleString()}</dd>
              </div>
              <div>
                <dt>観測著者</dt>
                <dd className="mono">{stats.totalAuthors.toLocaleString()}</dd>
              </div>
              <div>
                <dt>データ時間幅</dt>
                <dd>{formatSpanHours(stats.earliestTs, stats.latestTs)}</dd>
              </div>
            </dl>

            <div className="g-kp-section">
              <div className="g-kp-label">圏域クイック切替</div>
              <div className="g-kp-chips">
                {REGIONS.map((r) => (
                  <button
                    key={r.id}
                    className={`g-kp-chip ${region === r.id ? 'active' : ''}`}
                    onClick={() => onRegionChange(r.id)}
                  >
                    {r.label}
                  </button>
                ))}
              </div>
            </div>

            {trendingTerms.length > 0 && (
              <div className="g-kp-section">
                <div className="g-kp-label">いま燃えている関連ワード</div>
                <div className="g-kp-chips">
                  {trendingTerms.map((t) => (
                    <button
                      key={t.term}
                      className={`g-kp-chip ${query.toLowerCase() === t.term.toLowerCase() ? 'active' : ''}`}
                      onClick={() => onQuickSearch(t.term)}
                    >
                      {t.term} ({t.frontCount})
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="g-kp-section">
              <div className="g-kp-label">上位論客 (Rep 順)</div>
              <div className="g-kp-authors">
                {Array.from(authorMetrics.values())
                  .sort((a, b) => b.rep_score - a.rep_score)
                  .slice(0, 5)
                  .map((a) => (
                    <button
                      key={a.pubkey}
                      className="g-kp-author-row"
                      onClick={() =>
                        onQuickSearch(displayAuthorName(a.pubkey, profiles.get(a.pubkey)))
                      }
                    >
                      <span
                        className="author-dot"
                        style={{ backgroundColor: pubkeyColor(a.pubkey) }}
                      />
                      <span className="g-kp-author-name">
                        {displayAuthorName(a.pubkey, profiles.get(a.pubkey))}
                      </span>
                      <span className="mono g-kp-author-rep">{a.rep_score.toFixed(1)}</span>
                    </button>
                  ))}
              </div>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
};
