import React, { useEffect, useState } from 'react';
import type { RegionFilter, TimeWindow } from '../core/types';
import { AccountBar } from './AccountBar';
import { RepStreamLogo } from './RepStreamLogo';

interface SerpHeaderProps {
  query: string;
  region: RegionFilter;
  window: TimeWindow;
  resultCount: number;
  computeMs: number;
  showFilterBar: boolean;
  onGoHome: () => void;
  onSubmitQuery: (nextQuery: string) => void;
  onRegionChange: (r: RegionFilter) => void;
  onWindowChange: (w: TimeWindow) => void;
  onOpenLogin: () => void;
  onLoggedOut: () => void;
}

const REGIONS: Array<{ id: RegionFilter; label: string }> = [
  { id: 'all', label: 'すべて' },
  { id: 'jp', label: '日本語' },
  { id: 'global', label: 'Global' },
];

const WINDOWS: Array<{ id: TimeWindow; label: string }> = [
  { id: '24h', label: '24時間' },
  { id: '72h', label: '72時間' },
  { id: '7d', label: '1週間' },
  { id: '14d', label: '14日間' },
];

export const SerpHeader: React.FC<SerpHeaderProps> = ({
  query,
  region,
  window,
  resultCount,
  computeMs,
  showFilterBar,
  onGoHome,
  onSubmitQuery,
  onRegionChange,
  onWindowChange,
  onOpenLogin,
  onLoggedOut,
}) => {
  const [draft, setDraft] = useState(query);

  useEffect(() => {
    setDraft(query);
  }, [query]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSubmitQuery(draft.trim());
  };

  return (
    <header className="serp-header">
      <div className="serp-search-row">
        <RepStreamLogo size="sm" onClick={onGoHome} />
        <form className="serp-form" onSubmit={handleSubmit}>
          <input
            type="text"
            className="classic-input classic-input-sm"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            aria-label="検索"
          />
          <button type="submit" className="classic-btn classic-btn-sm">
            検索
          </button>
        </form>
        <div className="serp-account-wrap">
          <AccountBar onOpenLogin={onOpenLogin} onLoggedOut={onLoggedOut} />
        </div>
      </div>

      {showFilterBar && (
        <div className="serp-subbar">
          <div className="serp-filters">
            <span className="filter-group">
              {REGIONS.map((r) => (
                <button
                  key={r.id}
                  className={`filter-link ${region === r.id ? 'active' : ''}`}
                  onClick={() => onRegionChange(r.id)}
                >
                  {r.label}
                </button>
              ))}
            </span>
            <span className="filter-divider">|</span>
            <span className="filter-group">
              {WINDOWS.map((w) => (
                <button
                  key={w.id}
                  className={`filter-link ${window === w.id ? 'active' : ''}`}
                  onClick={() => onWindowChange(w.id)}
                >
                  {w.label}
                </button>
              ))}
            </span>
          </div>

          <div className="serp-count">
            約 {resultCount} 件 （{(computeMs / 1000).toFixed(2)} 秒）
          </div>
        </div>
      )}
    </header>
  );
};
