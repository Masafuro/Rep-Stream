import React from 'react';
import type { ServerStatusResponse } from '../api/serverClient';
import { formatRelativeTime, formatSpanHours } from '../utils/format';

interface SettingsViewProps {
  serverStatus: ServerStatusResponse | null;
  theme: 'light' | 'dark';
  onBack: () => void;
  onRefreshStatus: () => void;
  onToggleTheme: () => void;
}

function formatUptime(sec: number): string {
  if (sec < 60) return `${sec}秒`;
  if (sec < 3600) return `${Math.floor(sec / 60)}分`;
  const h = Math.floor(sec / 3600);
  if (h < 48) return `${h}時間${Math.floor((sec % 3600) / 60)}分`;
  const d = Math.floor(h / 24);
  return `${d}日${h % 24}時間`;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  serverStatus,
  theme,
  onBack,
  onRefreshStatus,
  onToggleTheme,
}) => {
  const relays = serverStatus?.relays ?? [];
  const storage = serverStatus?.storage;
  const scorer = serverStatus?.scorer;
  const ingest = serverStatus?.ingest;
  const recent1h = ingest?.recent1h;
  const mem = serverStatus?.memory;
  const health = serverStatus?.health ?? 'degraded';

  const healthLabel =
    health === 'healthy'
      ? '正常稼働中'
      : health === 'degraded'
        ? '一部低下 (degraded)'
        : '収集停止中 (down)';

  return (
    <div className="settings-column">
      <div className="reader-topbar">
        <button className="inline-action-link" onClick={onBack}>
          ← 戻る
        </button>
        <span className="settings-heading">RepStream v3 サーバー状況・設定</span>
      </div>

      <section className="settings-section">
        <h3>
          オンメモリ・インデックス（Zero-Disk / 過去 {serverStatus?.policy.retentionDays ?? 14}{' '}
          日間）
          {serverStatus && (
            <span className={`health-pill health-pill-${health}`}>{healthLabel}</span>
          )}
        </h3>
        {storage ? (
          <>
            <p className="settings-meta">
              ホット議論: <strong>{storage.hotEvents.toLocaleString()}</strong> /{' '}
              {storage.hotEventsCap.toLocaleString()} 件（ピン留め{' '}
              {storage.pinnedEvents.toLocaleString()} / 補完親{' '}
              {storage.backfillEvents.toLocaleString()}） / エッジ:{' '}
              <strong>{storage.totalEdges.toLocaleString()}</strong> 本 / 14日著者ペア:{' '}
              <strong>{storage.dailyPairCount.toLocaleString()}</strong>
            </p>
            <p className="settings-meta">
              著者: <strong>{storage.streamAuthors.toLocaleString()}</strong> 人
              {scorer ? `（グラフ ${scorer.graphAuthors.toLocaleString()} 人）` : ''} / 時間幅:{' '}
              <strong>{formatSpanHours(storage.streamEarliestTs, storage.streamLatestTs)}</strong> /
              稼働: <strong>{formatUptime(serverStatus.uptimeSec)}</strong>
              {mem ? ` / RAM: ${mem.rssMb} MB (Heap ${mem.heapUsedMb} MB)` : ''}
              {scorer ? ` / 計算: ${scorer.lastComputeMs}ms` : ''}
            </p>
          </>
        ) : (
          <p className="settings-meta">ステータスを読み込んでいます...</p>
        )}

        {ingest && (
          <p className="settings-meta">
            待機リング: 孤立 {ingest.isolatedBufferCount.toLocaleString()} /{' '}
            {ingest.isolatedBufferCapacity.toLocaleString()} · 未接続片方向{' '}
            {ingest.unlinkedBufferCount.toLocaleString()} /{' '}
            {ingest.unlinkedBufferCapacity.toLocaleString()}
          </p>
        )}

        {recent1h && (
          <p className="settings-meta">
            直近1時間: ユニーク受信 <strong>{recent1h.totalReceived.toLocaleString()}</strong> 件
            （昇格 {recent1h.promotedCount.toLocaleString()} / 未接続保留{' '}
            {recent1h.unlinkedHeld.toLocaleString()} / 機械除外 {recent1h.machineDropRatePct}% /
            孤立 {recent1h.isolatedRatePct}% / 重複スキップ{' '}
            {recent1h.duplicateSkipped.toLocaleString()}）
          </p>
        )}
      </section>

      <section className="settings-section">
        <h3>サーバー接続リレー（Read-Only・自然淘汰 Layer 0）</h3>
        <div className="settings-relay-list">
          {relays.map((r) => (
            <div key={r.url} className="settings-relay-item">
              <div className="settings-relay-row">
                <span className="settings-relay-url mono">{r.url}</span>
                <span className="settings-relay-region">{r.region.toUpperCase()}</span>
                <span className={`ecology-badge ecology-${r.ecologyState}`}>
                  {r.ecologyState.toUpperCase()}
                </span>
                <span className={`settings-relay-state mono relay-state-${r.state}`}>
                  {r.state} ({r.receivedCount.toLocaleString()})
                </span>
              </div>
              <div className="settings-relay-sub">
                ノイズ率 {r.noiseRatePct.toFixed(1)}% · 有効議論率 {r.signalRatePct.toFixed(1)}%
                （n={r.rawSamples.toLocaleString()}） · 最終受信:{' '}
                {r.lastMessageAt ? formatRelativeTime(Math.floor(r.lastMessageAt / 1000)) : 'なし'}
                {r.quarantineCount > 0 ? ` · 隔離 ${r.quarantineCount}回` : ''}
                {r.reconnectCount > 0 ? ` · 再接続 ${r.reconnectCount}回` : ''}
                {r.lastError ? <span className="settings-relay-err"> · {r.lastError}</span> : null}
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="settings-section">
        <h3>表示設定・更新</h3>
        <div className="settings-btn-row">
          <button className="classic-btn classic-btn-sm" onClick={onRefreshStatus}>
            ステータスを再取得
          </button>
          <button className="classic-btn classic-btn-sm" onClick={onToggleTheme}>
            テーマ切替（現在: {theme === 'light' ? 'ライト' : 'ダーク'}）
          </button>
        </div>
      </section>
    </div>
  );
};
