import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import type { StoredProfile } from '../core/types';
import {
  resolvePublishRelays,
  signAndPublishNote,
  type ComposeTarget,
  type PublishReport,
} from '../nostr/publisher';
import { displayAuthorName } from '../utils/format';

interface PostDockProps {
  target: ComposeTarget | null;
  profiles: Map<string, StoredProfile>;
  onClearTarget: () => void;
  onOpenLogin: () => void;
  onPublished: (report: PublishReport, target: ComposeTarget | null) => void;
}

export const PostDock: React.FC<PostDockProps> = ({
  target,
  profiles,
  onClearTarget,
  onOpenLogin,
  onPublished,
}) => {
  const { session, signer, profile, writeRelays } = useAuth();
  const [content, setContent] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [stage, setStage] = useState<'idle' | 'signing' | 'publishing'>('idle');
  const [errorText, setErrorText] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const publishRelays = useMemo(() => resolvePublishRelays(writeRelays), [writeRelays]);
  const isBusy = stage !== 'idle';
  const isOpen = expanded || target !== null || content.length > 0;

  // Automatically expand and focus when a reply/quote target is selected
  useEffect(() => {
    if (target) {
      setExpanded(true);
      setErrorText(null);
      requestAnimationFrame(() => {
        textareaRef.current?.focus();
      });
    }
  }, [target]);

  if (!session || !signer) {
    return (
      <div className="post-dock" role="region" aria-label="投稿バー">
        <div className="post-dock-inner post-dock-logged-out">
          <span className="post-dock-hint">Nostr に投稿するにはログインしてください</span>
          <button type="button" className="classic-btn-blue classic-btn-xs" onClick={onOpenLogin}>
            ログイン
          </button>
        </div>
      </div>
    );
  }

  const authorLabel = displayAuthorName(session.pubkey, profile ?? undefined);
  const targetAuthor = target
    ? displayAuthorName(target.event.pubkey, profiles.get(target.event.pubkey))
    : '';
  const targetSnippet = target
    ? target.event.content.replace(/\s+/g, ' ').trim().slice(0, 56)
    : '';

  const submitLabel =
    stage === 'signing'
      ? '署名中...'
      : stage === 'publishing'
        ? '送信中...'
        : target?.mode === 'reply'
          ? '返信'
          : target?.mode === 'quote'
            ? '引用投稿'
            : '投稿';

  const placeholderText =
    target?.mode === 'reply'
      ? `${targetAuthor} への返信を書く...`
      : target?.mode === 'quote'
        ? `${targetAuthor} の投稿を引用してコメントを書く...`
        : 'ポストを書く...';

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (isBusy || !content.trim()) return;

    setErrorText(null);
    const currentTarget = target;
    try {
      const report = await signAndPublishNote({
        signer,
        authorPubkey: session.pubkey,
        content,
        target: currentTarget,
        writeRelays,
        onStage: (s) => setStage(s),
      });
      setContent('');
      setExpanded(false);
      onClearTarget();
      onPublished(report, currentTarget);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : '送信に失敗しました。');
    } finally {
      setStage('idle');
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      void handleSubmit();
    } else if (e.key === 'Escape' && !isBusy && content.trim() === '') {
      setExpanded(false);
      if (target) onClearTarget();
      textareaRef.current?.blur();
    }
  };

  const handleCollapse = () => {
    if (isBusy) return;
    setExpanded(false);
    setErrorText(null);
    if (target) onClearTarget();
  };

  return (
    <div className={`post-dock ${isOpen ? 'expanded' : ''}`} role="region" aria-label="投稿フォーム">
      <div className="post-dock-inner">
        {target && (
          <div className="post-dock-context">
            <span className="post-dock-context-text">
              <strong>{target.mode === 'quote' ? '引用:' : '返信先:'}</strong> {targetAuthor}「
              {targetSnippet}
              {target.event.content.length > 56 ? '…' : ''}」
            </span>
            <button
              type="button"
              className="inline-action-link post-dock-clear"
              disabled={isBusy}
              onClick={onClearTarget}
            >
              × 解除
            </button>
          </div>
        )}

        <form className="post-dock-form" onSubmit={(e) => void handleSubmit(e)}>
          {!isOpen ? (
            <div className="post-dock-compact-row">
              <input
                type="text"
                className="classic-input post-dock-compact-input"
                placeholder="ポストを書く..."
                value={content}
                onFocus={() => {
                  setExpanded(true);
                  requestAnimationFrame(() => textareaRef.current?.focus());
                }}
                onChange={(e) => {
                  setContent(e.target.value);
                  setExpanded(true);
                }}
                aria-label="ポストを書く"
              />
              <button
                type="submit"
                className="classic-btn-blue classic-btn-xs"
                disabled={isBusy || !content.trim()}
              >
                投稿
              </button>
            </div>
          ) : (
            <>
              <textarea
                ref={textareaRef}
                className="classic-input post-dock-textarea"
                rows={3}
                placeholder={placeholderText}
                value={content}
                disabled={isBusy}
                onChange={(e) => setContent(e.target.value)}
                onKeyDown={handleKeyDown}
                aria-label={placeholderText}
              />

              {errorText && (
                <div className="post-dock-error" role="alert">
                  {errorText}
                </div>
              )}

              <div className="post-dock-meta-row">
                <span className="post-dock-meta">
                  {stage === 'signing'
                    ? '署名アプリで承認してください...'
                    : stage === 'publishing'
                      ? `${publishRelays.length} 本のリレーへ送信中...`
                      : `${authorLabel} · ${publishRelays.length}リレー · ${Array.from(content.trim()).length}文字 · Ctrl+Enter`}
                </span>
                <div className="post-dock-actions">
                  <button
                    type="button"
                    className="classic-btn classic-btn-sm"
                    disabled={isBusy}
                    onClick={handleCollapse}
                  >
                    閉じる
                  </button>
                  <button
                    type="submit"
                    className="classic-btn-blue classic-btn-xs"
                    disabled={isBusy || !content.trim()}
                  >
                    {submitLabel}
                  </button>
                </div>
              </div>
            </>
          )}
        </form>
      </div>
    </div>
  );
};
