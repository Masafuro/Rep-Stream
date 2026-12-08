import React, { useRef, useState } from 'react';
import type { ServerStatusResponse } from '../api/serverClient';
import type { RelayRegion } from '../config/relays';
import type { IngestorState } from '../nostr/ingestor';
import { formatSpanHours } from '../utils/format';

interface SettingsViewProps {
  serverMode?: boolean;
  serverStatus?: ServerStatusResponse | null;
  ingestorState: IngestorState;
  stats: {
    totalEvents: number;
    totalEdges: number;
    totalAuthors: number;
    earliestTs: number | null;
    latestTs: number | null;
  };
  theme: 'light' | 'dark';
  onBack: () => void;
  onToggleTheme: () => void;
  onToggleIngest: () => void;
  onToggleRelay: (url: string, enabled: boolean) => void;
  onAddRelay: (url: string, region: RelayRegion) => void;
  onDigJp: () => void;
  onDigAll: () => void;
  onExportSnapshot: () => void;
  onImportSnapshot: (file: File) => void;
  onClearDb: () => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  serverMode = false,
  serverStatus = null,
  ingestorState,
  stats,
  theme,
  onBack,
  onToggleTheme,
  onToggleIngest,
  onToggleRelay,
  onAddRelay,
  onDigJp,
  onDigAll,
  onExportSnapshot,
  onImportSnapshot,
  onClearDb,
}) => {
  const [newUrl, setNewUrl] = useState('');
  const [newRegion, setNewRegion] = useState<RelayRegion>('global');
  const fileRef = useRef<HTMLInputElement>(null);

  const handleAdd = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newUrl.trim().startsWith('wss://')) return;
    onAddRelay(newUrl.trim(), newRegion);
    setNewUrl('');
  };

  if (serverMode) {
    const relays = serverStatus?.relays ?? [];
    const recent1h = serverStatus?.ingest.recent1h;
    return (
      <div className="settings-column">
        <div className="reader-topbar">
          <button className="inline-action-link" onClick={onBack}>
            ← 戻る
          </button>
          <span className="settings-heading">RepStream サーバー状況・設定</span>
        </div>

        <section className="settings-section">
          <h3>常駐インデックス（過去 {serverStatus?.policy.retentionDays ?? 14} 日間）</h3>
          <p className="settings-meta">
            蓄積投稿: <strong>{stats.totalEvents.toLocaleString()}</strong> 件 / 参照エッジ:{' '}
            <strong>{stats.totalEdges.toLocaleString()}</strong> 件 / 著者:{' '}
            <strong>{stats.totalAuthors.toLocaleString()}</strong> 人 / 時間幅:{' '}
            <strong>{formatSpanHours(stats.earliestTs, stats.latestTs)}</strong>
            {serverStatus ? ` / DB: ${serverStatus.storage.dbSizeMb.toFixed(2)} MB` : ''}
          </p>
          {recent1h && (
            <p className="settings-meta">
              直近1時間: 受信 <strong>{recent1h.totalReceived.toLocaleString()}</strong> 件（機械除外{' '}
              {recent1h.machineDropRatePct}% / 孤立メモリ保持 {recent1h.isolatedRatePct}% / 返信{' '}
              {recent1h.replyCount.toLocaleString()} / 引用 {recent1h.quoteCount.toLocaleString()}）
            </p>
          )}
        </section>

        <section className="settings-section">
          <h3>サーバー接続リレー（Read-Only）</h3>
          <div className="settings-relay-list">
            {relays.map((r) => (
              <div key={r.url} className="settings-relay-row">
                <span className="settings-relay-url mono">{r.url}</span>
                <span className="settings-relay-region">{r.region.toUpperCase()}</span>
                <span className="settings-relay-state mono">
                  {r.state} ({r.receivedCount.toLocaleString()})
                </span>
              </div>
            ))}
          </div>
        </section>

        <section className="settings-section">
          <h3>表示設定</h3>
          <div className="settings-btn-row">
            <button className="classic-btn classic-btn-sm" onClick={onToggleTheme}>
              テーマ切替（現在: {theme === 'light' ? 'ライト' : 'ダーク'}）
            </button>
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="settings-column">
      <div className="reader-topbar">
        <button className="inline-action-link" onClick={onBack}>
          ← 戻る
        </button>
        <span className="settings-heading">RepStream 設定・ローカル蓄積</span>
      </div>

      <section className="settings-section">
        <h3>ローカルインデックス</h3>
        <p className="settings-meta">
          蓄積投稿: <strong>{stats.totalEvents.toLocaleString()}</strong> 件 / 参照エッジ:{' '}
          <strong>{stats.totalEdges.toLocaleString()}</strong> 件 / 時間幅:{' '}
          <strong>{formatSpanHours(stats.earliestTs, stats.latestTs)}</strong>
        </p>
        <div className="settings-btn-row">
          <button
            className="classic-btn classic-btn-sm"
            disabled={ingestorState.backfilling}
            onClick={onDigJp}
          >
            JP 過去ログを追加取得
          </button>
          <button
            className="classic-btn classic-btn-sm"
            disabled={ingestorState.backfilling}
            onClick={onDigAll}
          >
            全リレー過去ログを追加取得
          </button>
          <button className="classic-btn classic-btn-sm" onClick={onToggleIngest}>
            {ingestorState.running ? 'リアルタイム購読を停止' : 'リアルタイム購読を再開'}
          </button>
        </div>
      </section>

      <section className="settings-section">
        <h3>接続リレー</h3>
        <div className="settings-relay-list">
          {ingestorState.relays.map((r) => (
            <label key={r.url} className="settings-relay-row">
              <input
                type="checkbox"
                checked={r.enabled}
                onChange={(e) => onToggleRelay(r.url, e.target.checked)}
              />
              <span className="settings-relay-url mono">{r.url}</span>
              <span className="settings-relay-region">{r.region.toUpperCase()}</span>
              <span className="settings-relay-state mono">
                {r.state} ({r.receivedCount})
              </span>
            </label>
          ))}
        </div>

        <form className="settings-add-form" onSubmit={handleAdd}>
          <input
            type="text"
            className="classic-input classic-input-sm"
            placeholder="wss://relay.example.com"
            value={newUrl}
            onChange={(e) => setNewUrl(e.target.value)}
          />
          <select
            className="settings-select"
            value={newRegion}
            onChange={(e) => setNewRegion(e.target.value as RelayRegion)}
          >
            <option value="global">Global</option>
            <option value="jp">JP</option>
          </select>
          <button type="submit" className="classic-btn classic-btn-sm">
            追加
          </button>
        </form>
      </section>

      <section className="settings-section">
        <h3>表示 ＆ データ管理</h3>
        <div className="settings-btn-row">
          <button className="classic-btn classic-btn-sm" onClick={onToggleTheme}>
            テーマ切替（現在: {theme === 'light' ? 'ライト' : 'ダーク'}）
          </button>
          <button className="classic-btn classic-btn-sm" onClick={onExportSnapshot}>
            JSON 保存
          </button>
          <button
            className="classic-btn classic-btn-sm"
            onClick={() => fileRef.current?.click()}
          >
            JSON 読込
          </button>
          <button
            className="classic-btn classic-btn-sm btn-warn-text"
            onClick={() => {
              if (window.confirm('ローカル IndexedDB の蓄積データをすべて削除しますか？')) {
                onClearDb();
              }
            }}
          >
            ローカル DB 初期化
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) {
                onImportSnapshot(f);
                e.target.value = '';
              }
            }}
          />
        </div>
      </section>
    </div>
  );
};
