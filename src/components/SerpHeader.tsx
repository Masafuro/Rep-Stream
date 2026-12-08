import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  Download,
  History,
  Moon,
  Pause,
  Play,
  Radio,
  Search,
  SlidersHorizontal,
  Sun,
  Upload,
  Users,
  X,
} from 'lucide-react';
import type { IngestorState } from '../nostr/ingestor';
import { RepStreamLogo } from './RepStreamLogo';

export type SerpTab = 'fronts' | 'inspector' | 'diagnostics' | 'relays';

interface SerpHeaderProps {
  query: string;
  activeTab: SerpTab;
  hasSelectedFront: boolean;
  showTools: boolean;
  theme: 'light' | 'dark';
  ingestorState: IngestorState;
  onGoHome: () => void;
  onSubmitQuery: (nextQuery: string) => void;
  onSelectTab: (tab: SerpTab) => void;
  onToggleTools: () => void;
  onToggleTheme: () => void;
  onToggleIngest: () => void;
  onDigJp: () => void;
  onDigAll: () => void;
  onExportSnapshot: () => void;
  onImportSnapshot: (file: File) => void;
}

export const SerpHeader: React.FC<SerpHeaderProps> = ({
  query,
  activeTab,
  hasSelectedFront,
  showTools,
  theme,
  ingestorState,
  onGoHome,
  onSubmitQuery,
  onSelectTab,
  onToggleTools,
  onToggleTheme,
  onToggleIngest,
  onDigJp,
  onDigAll,
  onExportSnapshot,
  onImportSnapshot,
}) => {
  const [draft, setDraft] = useState(query);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setDraft(query);
  }, [query]);

  const openRelays = ingestorState.relays.filter((r) => r.state === 'open').length;
  const enabledRelays = ingestorState.relays.filter((r) => r.enabled).length;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSubmitQuery(draft.trim());
    if (activeTab !== 'fronts') {
      onSelectTab('fronts');
    }
  };

  return (
    <header className="g-serp-header">
      <div className="g-serp-toprow">
        <div className="g-serp-left">
          <RepStreamLogo size="sm" onClick={onGoHome} />
          <form className="g-serp-searchform" onSubmit={handleSubmit}>
            <div className="g-search-box g-search-box-sm">
              <input
                type="text"
                className="g-search-input"
                placeholder="戦線を検索（空で全戦線ランキング）..."
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
              />
              {draft && (
                <button
                  type="button"
                  className="g-clear-btn"
                  onClick={() => {
                    setDraft('');
                    onSubmitQuery('');
                  }}
                  aria-label="クリア"
                >
                  <X size={15} />
                </button>
              )}
              <button type="submit" className="g-search-submit-icon" aria-label="検索">
                <Search size={16} />
              </button>
            </div>
          </form>
        </div>

        <div className="g-serp-actions">
          <button
            className="btn btn-sm btn-jp"
            disabled={ingestorState.backfilling}
            onClick={onDigJp}
            title="日本語圏リレーからさらに過去4ページ分を掘る"
          >
            <History size={13} /> JP過去掘り
          </button>
          <button
            className="btn btn-sm"
            disabled={ingestorState.backfilling}
            onClick={onDigAll}
            title="全リレーからさらに過去2ページ分を掘る"
          >
            <History size={13} /> 全掘り
          </button>
          <button
            className={`btn btn-sm ${ingestorState.running ? 'btn-active' : ''}`}
            onClick={onToggleIngest}
            title={ingestorState.running ? 'リアルタイム購読を停止' : 'リアルタイム購読を再開'}
          >
            {ingestorState.running ? <Pause size={13} /> : <Play size={13} />}
            <span className="status-dot dot-inline" data-open={openRelays > 0 ? '1' : '0'} />
            {openRelays}/{enabledRelays}
          </button>
          <button
            className="g-icon-btn"
            onClick={onExportSnapshot}
            title="JSON スナップショット保存"
          >
            <Download size={15} />
          </button>
          <button
            className="g-icon-btn"
            onClick={() => fileInputRef.current?.click()}
            title="JSON スナップショット読込"
          >
            <Upload size={15} />
          </button>
          <button
            className="g-icon-btn"
            onClick={onToggleTheme}
            title={theme === 'light' ? 'ダークモードへ切替' : 'ライトモードへ切替'}
          >
            {theme === 'light' ? <Moon size={16} /> : <Sun size={16} />}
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
      </div>

      <div className="g-serp-tabrow">
        <nav className="g-tabs">
          <button
            className={`g-tab ${activeTab === 'fronts' ? 'active' : ''}`}
            onClick={() => onSelectTab('fronts')}
          >
            <Search size={13} /> 戦線
          </button>
          {hasSelectedFront && (
            <button
              className={`g-tab ${activeTab === 'inspector' ? 'active' : ''}`}
              onClick={() => onSelectTab('inspector')}
            >
              <Activity size={13} /> 参照グラフ詳細
            </button>
          )}
          <button
            className={`g-tab ${activeTab === 'diagnostics' ? 'active' : ''}`}
            onClick={() => onSelectTab('diagnostics')}
          >
            <Users size={13} /> 論客・ボット診断
          </button>
          <button
            className={`g-tab ${activeTab === 'relays' ? 'active' : ''}`}
            onClick={() => onSelectTab('relays')}
          >
            <Radio size={13} /> リレー・蓄積
          </button>
        </nav>

        {activeTab === 'fronts' && (
          <button
            className={`g-tools-btn ${showTools ? 'active' : ''}`}
            onClick={onToggleTools}
          >
            <SlidersHorizontal size={13} /> ツール
          </button>
        )}
      </div>
    </header>
  );
};
