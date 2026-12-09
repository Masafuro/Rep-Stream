import React, { useEffect, useRef, useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import { DEFAULT_RELAYS } from '../config/relays';
import {
  displayAuthorHandle,
  displayAuthorName,
  formatNip05,
  pubkeyColor,
  shortNpub,
} from '../utils/format';

interface AccountBarProps {
  onOpenLogin: () => void;
  onLoggedOut?: () => void;
}

export const AccountBar: React.FC<AccountBarProps> = ({ onOpenLogin, onLoggedOut }) => {
  const { session, profile, writeRelays, authorMetrics, logout } = useAuth();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  if (!session) {
    return (
      <div className="account-bar">
        <button type="button" className="classic-btn-blue" onClick={onOpenLogin}>
          ログイン
        </button>
      </div>
    );
  }

  const label = displayAuthorName(session.pubkey, profile ?? undefined);
  const formattedNip05 = formatNip05(profile?.nip05);
  const subHandle = displayAuthorHandle(session.pubkey, profile ?? undefined);
  const initial = Array.from(label)[0]?.toUpperCase() || 'N';
  const avatarBg = pubkeyColor(session.pubkey);
  const shortNpubText = `${session.npub.slice(0, 12)}…${session.npub.slice(-6)}`;
  const effectiveRelays =
    writeRelays.length > 0 ? writeRelays : DEFAULT_RELAYS.map((r) => r.url);

  const handleCopyNpub = async () => {
    try {
      await navigator.clipboard.writeText(session.npub);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleLogout = async () => {
    setOpen(false);
    await logout();
    onLoggedOut?.();
  };

  return (
    <div className="account-bar" ref={wrapRef}>
      <button
        type="button"
        className="account-trigger"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((v) => !v)}
      >
        {profile?.picture ? (
          <img
            src={profile.picture}
            alt=""
            className="account-avatar-img"
            referrerPolicy="no-referrer"
          />
        ) : (
          <span className="account-avatar-fallback" style={{ backgroundColor: avatarBg }}>
            {initial}
          </span>
        )}
        <span className="account-trigger-name">{label}</span>
        <span className="account-caret" aria-hidden="true">
          ▾
        </span>
      </button>

      {open && (
        <div className="account-popover" role="dialog" aria-label="Nostr アカウント情報">
          <div className="account-popover-header">
            {profile?.picture ? (
              <img
                src={profile.picture}
                alt=""
                className="account-avatar-lg"
                referrerPolicy="no-referrer"
              />
            ) : (
              <span className="account-avatar-lg-fallback" style={{ backgroundColor: avatarBg }}>
                {initial}
              </span>
            )}
            <div className="account-identity">
              <div className="account-display-name">{label}</div>
              {formattedNip05 ? (
                <div className="account-nip05">{formattedNip05}</div>
              ) : subHandle && subHandle.startsWith('@') ? (
                <div className="account-meta-sub">{subHandle}</div>
              ) : null}
              <div className="account-npub-row">
                <button
                  type="button"
                  className="account-npub-btn mono"
                  onClick={() => void handleCopyNpub()}
                  title="npub をコピー"
                >
                  {copied ? 'コピーしました' : shortNpubText}
                </button>
                <span className="account-method-badge">
                  {session.method === 'nip07' ? 'NIP-07' : 'NIP-46'}
                </span>
              </div>
            </div>
          </div>

          <div className="account-popover-section">
            <div className="account-section-label">14日間の参照格</div>
            {authorMetrics ? (
              <div className="account-section-value">
                <strong>Rep {authorMetrics.rep_score.toFixed(2)}</strong>
                <span className="account-meta-sub">
                  {' '}
                  （投稿 {authorMetrics.post_count}件 / 有効参照者{' '}
                  {authorMetrics.n_eff.toFixed(1)}）
                </span>
              </div>
            ) : (
              <div className="account-section-muted">
                過去14日の戦線データにまだ登場していません（{shortNpub(session.pubkey)}）
              </div>
            )}
          </div>

          <div className="account-popover-section">
            <div className="account-section-label">
              送信先リレー（{writeRelays.length > 0 ? 'NIP-65 取得済み' : '観測リレー既定'}・
              {effectiveRelays.length}本）
            </div>
            <ul className="account-relay-list mono">
              {effectiveRelays.slice(0, 4).map((url) => (
                <li key={url}>{url}</li>
              ))}
              {effectiveRelays.length > 4 && (
                <li className="account-section-muted">ほか {effectiveRelays.length - 4} 本</li>
              )}
            </ul>
          </div>

          <div className="account-popover-footer">
            <span className="account-session-note">
              {session.remember ? 'ログイン維持中' : 'このタブ限り'}
            </span>
            <button
              type="button"
              className="classic-btn classic-btn-sm"
              onClick={() => void handleLogout()}
            >
              ログアウト
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
