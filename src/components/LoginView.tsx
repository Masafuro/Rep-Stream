import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import type { PreparedNostrConnect } from '../auth/nip46';
import { RepStreamLogo } from './RepStreamLogo';

interface LoginViewProps {
  onSuccess: (displayLabel: string) => void;
  onCancel: () => void;
}

type Nip46Mode = 'qr' | 'bunker';

export const LoginView: React.FC<LoginViewProps> = ({ onSuccess, onCancel }) => {
  const {
    nip07Available,
    recheckNip07,
    loginWithNip07,
    loginWithBunker,
    prepareNostrConnect,
    completeNostrConnect,
  } = useAuth();

  const [remember, setRemember] = useState(false);
  const [nip46Mode, setNip46Mode] = useState<Nip46Mode>('qr');
  const [bunkerInput, setBunkerInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [statusText, setStatusText] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [authUrl, setAuthUrl] = useState<string | null>(null);

  const [preparedQr, setPreparedQr] = useState<PreparedNostrConnect | null>(null);
  const [qrState, setQrState] = useState<'idle' | 'waiting' | 'error'>('idle');
  const [copiedUri, setCopiedUri] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const rememberRef = useRef(remember);
  rememberRef.current = remember;

  const cancelPendingQr = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  }, []);

  const startQrFlow = useCallback(async () => {
    cancelPendingQr();
    setErrorText(null);
    setAuthUrl(null);
    setQrState('waiting');
    setStatusText('QR コードを生成しています...');

    try {
      const prepared = await prepareNostrConnect();
      setPreparedQr(prepared);
      setStatusText('Amber / nsec.app 等の署名アプリでスキャンして承認してください...');

      const controller = new AbortController();
      abortRef.current = controller;

      // 3-minute timeout so waiting never lingers forever
      const timeoutId = setTimeout(() => controller.abort(), 180_000);
      try {
        const result = await prepared.waitForApproval(controller.signal, (url) => {
          setAuthUrl(url);
          setStatusText('リモート署名器が認証ページの承認を求めています。');
        });
        clearTimeout(timeoutId);
        const session = completeNostrConnect(result, rememberRef.current);
        onSuccess(session.npub.slice(0, 14) + '…');
      } catch (err) {
        clearTimeout(timeoutId);
        if (controller.signal.aborted) {
          setQrState('error');
          setStatusText(null);
          setErrorText('QR 接続がタイムアウトまたはキャンセルされました。再生成してお試しください。');
        } else {
          setQrState('error');
          setStatusText(null);
          setErrorText(
            err instanceof Error
              ? err.message
              : 'リモート署名との接続に失敗しました。承認が拒否された可能性があります。',
          );
        }
      }
    } catch (err) {
      setQrState('error');
      setStatusText(null);
      setErrorText(err instanceof Error ? err.message : 'QR コードの生成に失敗しました。');
    }
  }, [cancelPendingQr, completeNostrConnect, onSuccess, prepareNostrConnect]);

  useEffect(() => {
    if (nip46Mode === 'qr') {
      void startQrFlow();
    } else {
      cancelPendingQr();
      setStatusText(null);
      setErrorText(null);
    }
    return () => {
      cancelPendingQr();
    };
  }, [nip46Mode, startQrFlow, cancelPendingQr]);

  const handleNip07Login = async () => {
    setBusy(true);
    setErrorText(null);
    setStatusText('拡張機能で承認してください...');
    try {
      const session = await loginWithNip07(remember);
      cancelPendingQr();
      onSuccess(session.npub.slice(0, 14) + '…');
    } catch (err) {
      setStatusText(null);
      setErrorText(
        err instanceof Error ? err.message : 'ブラウザ拡張機能でのログインに失敗しました。',
      );
    } finally {
      setBusy(false);
    }
  };

  const handleBunkerSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bunkerInput.trim() || busy) return;
    setBusy(true);
    setErrorText(null);
    setAuthUrl(null);
    setStatusText('リレー経由でリモート署名器へ接続中...（署名アプリ側で承認してください）');
    try {
      const session = await loginWithBunker(bunkerInput, remember, (url) => {
        setAuthUrl(url);
        setStatusText('リモート署名器が認証ページの承認を求めています。');
      });
      onSuccess(session.npub.slice(0, 14) + '…');
    } catch (err) {
      setStatusText(null);
      setErrorText(
        err instanceof Error ? err.message : 'bunker:// 接続に失敗しました。URL をご確認ください。',
      );
    } finally {
      setBusy(false);
    }
  };

  const handleCopyUri = async () => {
    if (!preparedQr) return;
    try {
      await navigator.clipboard.writeText(preparedQr.uri);
      setCopiedUri(true);
      setTimeout(() => setCopiedUri(false), 1800);
    } catch {
      // ignore
    }
  };

  return (
    <div className="login-page">
      <main className="login-center">
        <div className="login-brand">
          <RepStreamLogo size="sm" onClick={onCancel} />
          <h1 className="login-title">Nostr アカウントでログイン</h1>
          <p className="login-subtitle">喋れ！ポストしろ！ ── 外部署名アプリで安全に接続</p>
        </div>

        <div className="login-card">
          {/* Section 1: NIP-07 Browser Extension */}
          <div className="login-section">
            <button
              type="button"
              className="classic-btn-blue classic-btn-block"
              disabled={busy || !nip07Available}
              onClick={() => void handleNip07Login()}
            >
              ブラウザ拡張機能でログイン（NIP-07）
            </button>

            <div className="login-ext-status">
              {nip07Available ? (
                <span className="login-ext-ok">
                  ● 拡張機能を検出済み（nos2x / Alby / Nostore / Bunker46 等）
                </span>
              ) : (
                <span className="login-ext-missing">
                  拡張機能（nos2x / Alby / Nostore 等）が見つかりません。{' '}
                  <button
                    type="button"
                    className="inline-action-link"
                    onClick={() => void recheckNip07()}
                  >
                    再検出
                  </button>
                </span>
              )}
            </div>
          </div>

          <div className="login-divider">
            <span>または リモート署名（NIP-46）</span>
          </div>

          {/* Section 2: NIP-46 QR / Bunker */}
          <div className="login-section">
            <div className="login-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={nip46Mode === 'qr'}
                className={`filter-link ${nip46Mode === 'qr' ? 'active' : ''}`}
                onClick={() => setNip46Mode('qr')}
              >
                QRコードで接続
              </button>
              <span className="filter-divider">|</span>
              <button
                type="button"
                role="tab"
                aria-selected={nip46Mode === 'bunker'}
                className={`filter-link ${nip46Mode === 'bunker' ? 'active' : ''}`}
                onClick={() => setNip46Mode('bunker')}
              >
                bunker:// URL で接続
              </button>
            </div>

            {nip46Mode === 'qr' ? (
              <div className="login-qr-box">
                {preparedQr ? (
                  <>
                    <div className="login-qr-frame">
                      <img
                        src={preparedQr.qrDataUrl}
                        alt="Nostr Connect QR Code"
                        width={196}
                        height={196}
                      />
                    </div>
                    <div className="login-qr-actions">
                      <a href={preparedQr.uri} className="inline-action-link">
                        署名アプリで開く（スマホ）
                      </a>
                      <span className="footer-sep">·</span>
                      <button
                        type="button"
                        className="inline-action-link"
                        onClick={() => void handleCopyUri()}
                      >
                        {copiedUri ? 'コピー済み' : 'URI をコピー'}
                      </button>
                      <span className="footer-sep">·</span>
                      <button
                        type="button"
                        className="inline-action-link"
                        onClick={() => void startQrFlow()}
                      >
                        再生成
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="login-qr-placeholder">
                    {qrState === 'error' ? (
                      <button
                        type="button"
                        className="classic-btn classic-btn-sm"
                        onClick={() => void startQrFlow()}
                      >
                        QR コードを再生成
                      </button>
                    ) : (
                      'QR コード準備中...'
                    )}
                  </div>
                )}
              </div>
            ) : (
              <form className="login-bunker-form" onSubmit={(e) => void handleBunkerSubmit(e)}>
                <input
                  type="text"
                  className="classic-input classic-input-sm"
                  placeholder="bunker://... または user@nsec.app"
                  value={bunkerInput}
                  onChange={(e) => setBunkerInput(e.target.value)}
                  disabled={busy}
                  autoComplete="off"
                  spellCheck={false}
                />
                <button
                  type="submit"
                  className="classic-btn classic-btn-sm"
                  disabled={busy || !bunkerInput.trim()}
                >
                  {busy ? '接続中...' : '接続'}
                </button>
              </form>
            )}
          </div>

          {statusText && <p className="login-status-msg">{statusText}</p>}

          {authUrl && (
            <p className="login-auth-link">
              <a
                href={authUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-action-link"
              >
                リモート署名器の承認ページを開く ↗
              </a>
            </p>
          )}

          {errorText && (
            <p className="login-error-msg" role="alert">
              {errorText}
            </p>
          )}

          {/* Classic Google-style Stay signed in checkbox */}
          <label className="login-remember-row">
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />
            <span>ログイン状態を維持する（未チェック時はタブを閉じると解除）</span>
          </label>
        </div>

        <div className="login-footnotes">
          <p className="login-security-note">
            秘密鍵（nsec）はこのサイトに入力しません。署名は外部アプリでのみ行われます。
          </p>
          <button type="button" className="inline-action-link" onClick={onCancel}>
            ← ログインせずに閲覧へ戻る
          </button>
        </div>
      </main>
    </div>
  );
};
