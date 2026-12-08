import React, { useState } from 'react';
import { AccountBar } from './AccountBar';
import { RepStreamLogo } from './RepStreamLogo';

interface SearchHomeProps {
  initialQuery: string;
  totalEvents: number;
  backfilling: boolean;
  onSearch: (query: string) => void;
  onOpenSettings: () => void;
  onOpenLogin: () => void;
  onLoggedOut: () => void;
}

export const SearchHome: React.FC<SearchHomeProps> = ({
  initialQuery,
  totalEvents,
  backfilling,
  onSearch,
  onOpenSettings,
  onOpenLogin,
  onLoggedOut,
}) => {
  const [input, setInput] = useState(initialQuery);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSearch(input.trim());
  };

  return (
    <div className="home-page">
      <header className="home-topbar">
        <AccountBar onOpenLogin={onOpenLogin} onLoggedOut={onLoggedOut} />
      </header>

      <main className="home-center">
        <div className="home-logo-wrap">
          <RepStreamLogo size="lg" />
        </div>

        <form className="home-form" onSubmit={handleSubmit}>
          <input
            type="text"
            className="classic-input classic-input-lg"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            aria-label="検索"
            autoFocus
          />

          <div className="home-btn-row">
            <button type="submit" className="classic-btn">
              RepStream 検索
            </button>
            <button
              type="button"
              className="classic-btn"
              onClick={() => onSearch('')}
            >
              いまの話題を見る
            </button>
          </div>
        </form>
      </main>

      <footer className="minimal-footer">
        <span>
          {totalEvents > 0 ? `${totalEvents.toLocaleString()} 件の投稿をインデックス済み` : '接続中...'}
          {backfilling ? ' · 取得中' : ''}
        </span>
        <span className="footer-sep">·</span>
        <button className="text-link-btn" onClick={onOpenSettings}>
          設定
        </button>
      </footer>
    </div>
  );
};
