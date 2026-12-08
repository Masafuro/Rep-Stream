import React, { useRef, useState } from 'react';
import {
  Download,
  Flame,
  History,
  Moon,
  Search,
  Sun,
  Upload,
  X,
} from 'lucide-react';
import type { TrendingTerm } from '../core/types';
import type { IngestorState } from '../nostr/ingestor';
import { formatSpanHours } from '../utils/format';
import { RepStreamLogo } from './RepStreamLogo';

interface SearchHomeProps {
  initialQuery: string;
  trendingTerms: TrendingTerm[];
  ingestorState: IngestorState;
  stats: {
    totalEvents: number;
    totalEdges: number;
    totalAuthors: number;
    earliestTs: number | null;
    latestTs: number | null;
  };
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onSearch: (query: string) => void;
  onOpenDiagnostics: () => void;
  onOpenRelays: () => void;
  onDigJp: () => void;
  onDigAll: () => void;
  onExportSnapshot: () => void;
  onImportSnapshot: (file: File) => void;
}

export const SearchHome: React.FC<SearchHomeProps> = ({
  initialQuery,
  trendingTerms,
  ingestorState,
  stats,
  theme,
  onToggleTheme,
  onSearch,
  onOpenDiagnostics,
  onOpenRelays,
  onDigJp,
  onDigAll,
  onExportSnapshot,
  onImportSnapshot,
}) => {
  const [input, setInput] = useState(initialQuery);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const openRelays = ingestorState.relays.filter((r) => r.state === 'open').length;
  const enabledRelays = ingestorState.relays.filter((r) => r.enabled).length;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSearch(input.trim());
  };

  return (
    <div className="g-home-shell">
      <header className="g-home-topbar">
        <button className="g-top-link" onClick={onOpenDiagnostics}>
          論客・ボット診断
        </button>
        <button className="g-top-link" onClick={onOpenRelays}>
          リレー ({openRelays}/{enabledRelays})
        </button>
        <button
          className="g-icon-btn"
          onClick={onToggleTheme}
          title={theme === 'light' ? 'ダークモードへ切替' : 'ライトモードへ切替'}
        >
          {theme === 'light' ? <Moon size={16} /> : <Sun size={16} />}
        </button>
      </header>

      <main className="g-home-center">
        <div className="g-home-brand">
          <RepStreamLogo size="lg" />
          <p className="g-home-tagline">
            Post-Google · 時系列なし・いいねなし・LLMなしの参照グラフ言論戦争検索
          </p>
        </div>

        <form className="g-search-form" onSubmit={handleSubmit}>
          <div className="g-search-box g-search-box-lg">
            <Search size={18} className="g-search-icon" />
            <input
              type="text"
              className="g-search-input"
              placeholder="キーワード・#タグ・著者名で「燃えている戦線」を検索..."
              value={input}
              onChange={(e) => setInput(e.target.value)}
              autoFocus
            />
            {input && (
              <button
                type="button"
                className="g-clear-btn"
                onClick={() => setInput('')}
                aria-label="クリア"
              >
                <X size={16} />
              </button>
            )}
          </div>

          <div className="g-home-buttons">
            <button type="submit" className="g-btn-primary">
              戦線を検索
            </button>
            <button
              type="button"
              className="g-btn-secondary"
              onClick={() => onSearch('')}
            >
              <Flame size={14} /> いま燃えている戦線を見る
            </button>
          </div>
        </form>

        {trendingTerms.length > 0 && (
          <div className="g-trending-wrap">
            <span className="g-trending-label">いま戦線が立っているワード:</span>
            <div className="g-trending-chips">
              {trendingTerms.map((t) => (
                <button
                  key={t.term}
                  type="button"
                  className="g-trend-chip"
                  onClick={() => onSearch(t.term)}
                >
                  {t.term}
                  <span className="g-trend-cnt">{t.frontCount}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {ingestorState.backfilling && (
          <div className="g-home-status">
            <span className="status-dot dot-warn" />
            {ingestorState.statusMessage}
          </div>
        )}
      </main>

      <footer className="g-home-footer">
        <div className="g-footer-left">
          <span className="g-footer-item">
            <span
              className={`status-dot ${
                openRelays > 0 ? 'dot-ok' : ingestorState.running ? 'dot-warn' : 'dot-idle'
              }`}
            />
            Nostr Relays {openRelays}/{enabledRelays}
          </span>
          <span className="g-footer-item mono">
            蓄積 {stats.totalEvents.toLocaleString()} 件 / {stats.totalEdges.toLocaleString()} edges
          </span>
          <span className="g-footer-item">
            時間幅 {formatSpanHours(stats.earliestTs, stats.latestTs)}
          </span>
        </div>

        <div className="g-footer-right">
          <button
            className="g-footer-link"
            disabled={ingestorState.backfilling}
            onClick={onDigJp}
          >
            <History size={12} /> JP過去掘り
          </button>
          <button
            className="g-footer-link"
            disabled={ingestorState.backfilling}
            onClick={onDigAll}
          >
            <History size={12} /> 全リレー掘り
          </button>
          <button className="g-footer-link" onClick={onExportSnapshot}>
            <Download size={12} /> JSON保存
          </button>
          <button
            className="g-footer-link"
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={12} /> JSON読込
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="application/json,.json"
            style={{ display: 'none' }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) {
                onImportSnapshot(file);
                e.target.value = '';
              }
            }}
          />
        </div>
      </footer>
    </div>
  );
};
