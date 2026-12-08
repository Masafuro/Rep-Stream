import React, { useEffect, useMemo, useState } from 'react';
import { ExternalLink, Plus, Radio, Trash2 } from 'lucide-react';
import type { RelayRegion } from '../config/relays';
import type { AuthorMetrics, IngestStatBucket, StoredProfile } from '../core/types';
import type { IngestorState } from '../nostr/ingestor';
import { db } from '../storage/db';
import {
  displayAuthorName,
  formatDelay,
  formatScore,
  njumpProfileUrl,
  pubkeyColor,
  shortHex,
} from '../utils/format';

interface AuthorDiagnosticsProps {
  mode: 'authors' | 'relays';
  authors: AuthorMetrics[];
  profiles: Map<string, StoredProfile>;
  ingestorState: IngestorState;
  onToggleRelay: (url: string, enabled: boolean) => void;
  onAddRelay: (url: string, region: RelayRegion) => void;
  onClearDb: () => void;
}

type AuthorSortKey = 'rep' | 'pr' | 'neff' | 'posts' | 'delay' | 'clustering';
type PlotMode = 'posts_vs_rep' | 'delay_vs_cluster';

export const AuthorDiagnostics: React.FC<AuthorDiagnosticsProps> = ({
  mode,
  authors,
  profiles,
  ingestorState,
  onToggleRelay,
  onAddRelay,
  onClearDb,
}) => {
  const [sortBy, setSortBy] = useState<AuthorSortKey>('rep');
  const [plotMode, setPlotMode] = useState<PlotMode>('posts_vs_rep');
  const [hoveredAuthor, setHoveredAuthor] = useState<AuthorMetrics | null>(null);
  const [statBuckets, setStatBuckets] = useState<IngestStatBucket[]>([]);
  const [newRelayUrl, setNewRelayUrl] = useState('');
  const [newRelayRegion, setNewRelayRegion] = useState<RelayRegion>('global');

  useEffect(() => {
    void db.ingest_stats
      .orderBy('bucket_ts')
      .reverse()
      .limit(24)
      .toArray()
      .then((rows) => setStatBuckets(rows.reverse()));
  }, [authors.length, ingestorState]);

  const sortedAuthors = useMemo(() => {
    const list = [...authors];
    list.sort((a, b) => {
      switch (sortBy) {
        case 'rep':
          return b.rep_score - a.rep_score;
        case 'pr':
          return b.pr_norm - a.pr_norm;
        case 'neff':
          return b.n_eff - a.n_eff;
        case 'posts':
          return b.post_count - a.post_count;
        case 'clustering':
          return b.clustering - a.clustering;
        case 'delay': {
          const da = a.med_reply_delay ?? Number.MAX_SAFE_INTEGER;
          const dbVal = b.med_reply_delay ?? Number.MAX_SAFE_INTEGER;
          return da - dbVal;
        }
      }
    });
    return list.slice(0, 100);
  }, [authors, sortBy]);

  // Scatter plot points
  const scatterData = useMemo(() => {
    const W = 520;
    const H = 260;
    const PAD = 38;

    if (plotMode === 'posts_vs_rep') {
      const valid = authors.filter((a) => a.post_count > 0);
      const maxX = Math.max(10, ...valid.map((a) => Math.log10(a.post_count + 1)));
      const maxY = Math.max(1, ...valid.map((a) => a.rep_score));
      const points = valid.map((a) => {
        const xVal = Math.log10(a.post_count + 1);
        const cx = PAD + (xVal / maxX) * (W - PAD * 2);
        const cy = H - PAD - (a.rep_score / maxY) * (H - PAD * 2);
        const suspect = a.post_count >= 10 && a.rep_score < 1.0;
        return { author: a, cx, cy, suspect };
      });
      return { W, H, PAD, points, xLabel: 'log10(投稿数 + 1)', yLabel: 'Rep(v)' };
    }

    const valid = authors.filter((a) => a.med_reply_delay !== null);
    const maxX = Math.max(2, ...valid.map((a) => Math.log10((a.med_reply_delay ?? 0) + 1)));
    const maxY = Math.max(0.15, ...valid.map((a) => a.clustering));
    const points = valid.map((a) => {
      const xVal = Math.log10((a.med_reply_delay ?? 0) + 1);
      const cx = PAD + (xVal / maxX) * (W - PAD * 2);
      const cy = H - PAD - (a.clustering / maxY) * (H - PAD * 2);
      const suspect = (a.med_reply_delay ?? 999) < 5 && a.clustering < 0.005;
      return { author: a, cx, cy, suspect };
    });
    return { W, H, PAD, points, xLabel: 'log10(中央返信遅延[秒] + 1)', yLabel: 'Clustering C(v)' };
  }, [authors, plotMode]);

  const hygieneTotals = useMemo(() => {
    let total = 0;
    let machine = 0;
    let isolated = 0;
    let reply = 0;
    let quote = 0;
    for (const b of statBuckets) {
      total += b.total_received;
      machine += b.machine_dropped;
      isolated += b.isolated_count;
      reply += b.reply_count;
      quote += b.quote_count;
    }
    const safeTotal = Math.max(1, total);
    return {
      total,
      machinePct: (machine / safeTotal) * 100,
      isolatedPct: (isolated / safeTotal) * 100,
      replyPct: (reply / safeTotal) * 100,
      quotePct: (quote / safeTotal) * 100,
    };
  }, [statBuckets]);

  const handleAddRelay = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newRelayUrl.trim().startsWith('wss://')) return;
    onAddRelay(newRelayUrl.trim(), newRelayRegion);
    setNewRelayUrl('');
  };

  return (
    <div className={`view-container ${mode === 'authors' ? 'diag-single' : 'diag-single'}`}>
      {mode === 'authors' && (
      <section className="diag-panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">著者・ボット構造診断</h2>
            <p className="panel-sub">
              連投スパム（高投稿・低Rep）や即レスボット（低遅延・clustering=0）が数理的に分離されているか検証
            </p>
          </div>
          <div className="segmented">
            <button
              className={`seg-btn ${plotMode === 'posts_vs_rep' ? 'active' : ''}`}
              onClick={() => setPlotMode('posts_vs_rep')}
            >
              投稿数 vs Rep
            </button>
            <button
              className={`seg-btn ${plotMode === 'delay_vs_cluster' ? 'active' : ''}`}
              onClick={() => setPlotMode('delay_vs_cluster')}
            >
              遅延 vs クラスタリング
            </button>
          </div>
        </div>

        <div className="scatter-box">
          <svg
            viewBox={`0 0 ${scatterData.W} ${scatterData.H}`}
            className="scatter-svg"
            role="img"
            aria-label="著者構造散布図"
          >
            {/* Axes */}
            <line
              x1={scatterData.PAD}
              y1={scatterData.H - scatterData.PAD}
              x2={scatterData.W - scatterData.PAD}
              y2={scatterData.H - scatterData.PAD}
              stroke="var(--border-strong)"
            />
            <line
              x1={scatterData.PAD}
              y1={scatterData.PAD}
              x2={scatterData.PAD}
              y2={scatterData.H - scatterData.PAD}
              stroke="var(--border-strong)"
            />
            <text
              x={scatterData.W / 2}
              y={scatterData.H - 8}
              fill="var(--text-2)"
              fontSize="11"
              textAnchor="middle"
            >
              {scatterData.xLabel}
            </text>
            <text
              x={14}
              y={scatterData.H / 2}
              fill="var(--text-2)"
              fontSize="11"
              textAnchor="middle"
              transform={`rotate(-90 14 ${scatterData.H / 2})`}
            >
              {scatterData.yLabel}
            </text>

            {scatterData.points.map((pt) => (
              <circle
                key={pt.author.pubkey}
                cx={pt.cx}
                cy={pt.cy}
                r={hoveredAuthor?.pubkey === pt.author.pubkey ? 6.5 : pt.suspect ? 4.5 : 3.8}
                fill={pt.suspect ? '#f43f5e' : '#38bdf8'}
                fillOpacity={0.78}
                stroke={hoveredAuthor?.pubkey === pt.author.pubkey ? '#ffffff' : 'none'}
                onMouseEnter={() => setHoveredAuthor(pt.author)}
              />
            ))}
          </svg>

          <div className="scatter-legend">
            <span>
              <span className="legend-dot dot-human" /> 通常 / 論客著者
            </span>
            <span>
              <span className="legend-dot dot-suspect" /> ボット・連投候補（高投稿低Rep / 即レス0クラスタ）
            </span>
            {hoveredAuthor && (
              <span className="hover-readout mono">
                {displayAuthorName(hoveredAuthor.pubkey, profiles.get(hoveredAuthor.pubkey))} | Rep{' '}
                {formatScore(hoveredAuthor.rep_score)} | 投稿 {hoveredAuthor.post_count} | C{' '}
                {hoveredAuthor.clustering.toFixed(3)} | 遅延{' '}
                {formatDelay(hoveredAuthor.med_reply_delay)}
              </span>
            )}
          </div>
        </div>

        <div className="table-toolbar">
          <span className="control-label">ソート</span>
          <div className="segmented">
            {(
              [
                ['rep', 'Rep(v)'],
                ['posts', '投稿数'],
                ['neff', 'N_eff'],
                ['pr', 'PR(N·π)'],
                ['clustering', 'Clustering'],
                ['delay', '即レス順'],
              ] as Array<[AuthorSortKey, string]>
            ).map(([k, lbl]) => (
              <button
                key={k}
                className={`seg-btn ${sortBy === k ? 'active' : ''}`}
                onClick={() => setSortBy(k)}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>

        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>著者</th>
                <th className="num">Rep(v)</th>
                <th className="num">PR</th>
                <th className="num">N_eff</th>
                <th className="num">in/out</th>
                <th className="num">C(v)</th>
                <th className="num">遅延</th>
                <th className="num">投稿</th>
              </tr>
            </thead>
            <tbody>
              {sortedAuthors.map((a) => {
                const prof = profiles.get(a.pubkey);
                const isBotLike =
                  (a.med_reply_delay !== null && a.med_reply_delay < 5 && a.clustering < 0.005) ||
                  (a.post_count >= 15 && a.rep_score < 0.8);
                return (
                  <tr
                    key={a.pubkey}
                    className={isBotLike ? 'row-suspect' : ''}
                    onMouseEnter={() => setHoveredAuthor(a)}
                  >
                    <td>
                      <div className="author-cell">
                        <span
                          className="author-dot"
                          style={{ backgroundColor: pubkeyColor(a.pubkey) }}
                        />
                        <span>{displayAuthorName(a.pubkey, prof)}</span>
                        <span className="muted mono">{shortHex(a.pubkey, 4, 2)}</span>
                        <a
                          href={njumpProfileUrl(a.pubkey)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="ext-link"
                        >
                          <ExternalLink size={11} />
                        </a>
                      </div>
                    </td>
                    <td className="num mono strong">{formatScore(a.rep_score)}</td>
                    <td className="num mono">{formatScore(a.pr_norm)}</td>
                    <td className="num mono">{a.n_eff.toFixed(2)}</td>
                    <td className="num mono">
                      {a.in_deg}/{a.out_deg}
                    </td>
                    <td className="num mono">{a.clustering.toFixed(3)}</td>
                    <td className="num mono">{formatDelay(a.med_reply_delay)}</td>
                    <td className="num mono">{a.post_count}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
      )}

      {mode === 'relays' && (
      <section className="diag-panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">
              <Radio size={15} /> リレー接続 ＆ 衛生メトリクス
            </h2>
            <p className="panel-sub">{ingestorState.statusMessage}</p>
          </div>
        </div>

        <div className="hygiene-cards">
          <div className="hygiene-card">
            <div className="hygiene-label">総受信（記録内）</div>
            <div className="hygiene-val mono">{hygieneTotals.total.toLocaleString()}</div>
          </div>
          <div className="hygiene-card">
            <div className="hygiene-label">機械ペイロード除外</div>
            <div className="hygiene-val mono warn">{hygieneTotals.machinePct.toFixed(1)}%</div>
          </div>
          <div className="hygiene-card">
            <div className="hygiene-label">孤立つぶやき率</div>
            <div className="hygiene-val mono">{hygieneTotals.isolatedPct.toFixed(1)}%</div>
          </div>
          <div className="hygiene-card">
            <div className="hygiene-label">返信(e) / 引用(q)</div>
            <div className="hygiene-val mono ok">
              {hygieneTotals.replyPct.toFixed(1)}% / {hygieneTotals.quotePct.toFixed(1)}%
            </div>
          </div>
        </div>

        <div className="relay-list">
          {ingestorState.relays.map((r) => (
            <div key={r.url} className="relay-row">
              <label className="relay-toggle">
                <input
                  type="checkbox"
                  checked={r.enabled}
                  onChange={(e) => onToggleRelay(r.url, e.target.checked)}
                />
                <span
                  className={`status-dot ${
                    r.state === 'open'
                      ? 'dot-ok'
                      : r.state === 'connecting' || r.state === 'reconnecting'
                        ? 'dot-warn'
                        : 'dot-idle'
                  }`}
                />
                <div>
                  <div className="relay-name">
                    {r.label} <span className="region-tag">{r.region.toUpperCase()}</span>
                  </div>
                  <div className="relay-url mono">{r.url}</div>
                </div>
              </label>
              <div className="relay-stats mono">
                <span>{r.state}</span>
                <span>{r.receivedCount.toLocaleString()} rx</span>
              </div>
            </div>
          ))}
        </div>

        <form className="add-relay-form" onSubmit={handleAddRelay}>
          <input
            type="text"
            placeholder="wss://relay.example.com"
            value={newRelayUrl}
            onChange={(e) => setNewRelayUrl(e.target.value)}
            className="text-input"
          />
          <select
            value={newRelayRegion}
            onChange={(e) => setNewRelayRegion(e.target.value as RelayRegion)}
            className="select-input"
          >
            <option value="global">Global</option>
            <option value="jp">JP</option>
          </select>
          <button type="submit" className="btn btn-sm">
            <Plus size={13} /> 追加
          </button>
        </form>

        <div className="danger-zone">
          <div className="danger-info">
            ローカル IndexedDB の蓄積データを初期化します（スナップショット保存後におすすめ）。
          </div>
          <button
            className="btn btn-sm btn-danger"
            onClick={() => {
              if (
                window.confirm(
                  'IndexedDB 内の全イベント・エッジ・プロフィールを削除しますか？',
                )
              ) {
                onClearDb();
              }
            }}
          >
            <Trash2 size={13} /> ローカル DB 初期化
          </button>
        </div>
      </section>
      )}
    </div>
  );
};
