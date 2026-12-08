import React, { useMemo } from 'react';
import { parseSearchTerms } from '../core/search';
import type { FrontSummary, StoredProfile } from '../core/types';
import { displayAuthorName, formatRelativeTime, shortHex } from '../utils/format';

interface FrontBoardProps {
  query: string;
  fronts: FrontSummary[];
  profiles: Map<string, StoredProfile>;
  serverMode?: boolean;
  backfilling: boolean;
  nip50Searching: boolean;
  onSelectFront: (front: FrontSummary) => void;
  onRefresh?: () => void;
  onNip50Search: () => void;
  onDigJp: () => void;
  onDigAll: () => void;
  onOpenSettings: () => void;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function BoldMatches({ text, terms }: { text: string; terms: string[] }) {
  if (terms.length === 0) return <>{text}</>;
  const cleaned = terms
    .map((t) => (t.startsWith('#') && t.length > 1 ? t.slice(1) : t))
    .filter(Boolean);
  if (cleaned.length === 0) return <>{text}</>;

  const regex = new RegExp(`(${cleaned.map(escapeRegex).join('|')})`, 'gi');
  const parts = text.split(regex);
  return (
    <>
      {parts.map((part, idx) =>
        idx % 2 === 1 ? (
          <strong key={idx} className="serp-bold">
            {part}
          </strong>
        ) : (
          <React.Fragment key={idx}>{part}</React.Fragment>
        ),
      )}
    </>
  );
}

export const FrontBoard: React.FC<FrontBoardProps> = ({
  query,
  fronts,
  profiles,
  serverMode = false,
  backfilling,
  nip50Searching,
  onSelectFront,
  onRefresh,
  onNip50Search,
  onDigJp,
  onDigAll,
  onOpenSettings,
}) => {
  const terms = useMemo(() => parseSearchTerms(query), [query]);

  return (
    <div className="serp-column">
      {fronts.length === 0 ? (
        <div className="serp-empty">
          <p>
            {query
              ? `「${query}」に一致する議論は見つかりませんでした。`
              : backfilling
                ? '公開リレーからデータを取得しています...'
                : '該当する議論がまだありません。'}
          </p>
          <p className="serp-empty-sub">
            {serverMode ? (
              <>
                {query
                  ? '別のキーワードや広い時間範囲（72時間・1週間・14日間）でお試しください。'
                  : '常駐サーバーが 24 時間収集を続けています。少し時間をおくか、時間範囲を広げてご覧ください。'}
              </>
            ) : query ? (
              <>
                <button
                  className="inline-action-link"
                  disabled={nip50Searching}
                  onClick={onNip50Search}
                >
                  {nip50Searching ? 'Nostr 全域を検索中...' : 'Nostr 全域から追加検索する'}
                </button>
                {' '}か、別のキーワードでお試しください。
              </>
            ) : (
              <>
                <button
                  className="inline-action-link"
                  disabled={backfilling}
                  onClick={onDigJp}
                >
                  日本語の過去ログを取得
                </button>
                {' / '}
                <button
                  className="inline-action-link"
                  disabled={backfilling}
                  onClick={onDigAll}
                >
                  全域の過去ログを取得
                </button>
              </>
            )}
          </p>
        </div>
      ) : (
        <ol className="serp-list">
          {fronts.map((front) => {
            const leadAuthor = front.authorPubkeys[0];
            const leadName = leadAuthor
              ? displayAuthorName(leadAuthor, profiles.get(leadAuthor))
              : 'unknown';
            const others = front.authorPubkeys.length - 1;

            const headline = front.snippet || '(テキストなし)';
            const body =
              query && front.matchedSnippet
                ? front.matchedSnippet
                : front.secondarySnippet || front.snippet || '';

            return (
              <li key={front.id} className="serp-item">
                <a
                  href={`#thread/${front.id}`}
                  className="serp-title-link"
                  onClick={(e) => {
                    e.preventDefault();
                    onSelectFront(front);
                  }}
                >
                  <BoldMatches text={headline} terms={terms} />
                </a>

                {body && body !== headline && (
                  <p className="serp-snippet">
                    <BoldMatches text={body} terms={terms} />
                  </p>
                )}

                <div className="serp-green-line">
                  nostr://{shortHex(front.id, 6, 4)} - {leadName}
                  {others > 0 ? ` ほか${others}人` : ''}・{front.breakdown.post_count}件の応酬 -{' '}
                  {formatRelativeTime(front.latestTs)}
                </div>
              </li>
            );
          })}
        </ol>
      )}

      <div className="serp-bottom-actions">
        {serverMode ? (
          <>
            {onRefresh && (
              <>
                <button className="inline-action-link" onClick={onRefresh}>
                  最新の集計を再読込
                </button>
                <span className="footer-sep">·</span>
              </>
            )}
            <button className="inline-action-link" onClick={onOpenSettings}>
              サーバー状況・設定
            </button>
          </>
        ) : (
          <>
            {query.trim().length > 0 && (
              <>
                <button
                  className="inline-action-link"
                  disabled={nip50Searching}
                  onClick={onNip50Search}
                >
                  {nip50Searching ? 'Nostr 全域を検索中...' : 'Nostr 全域から追加検索'}
                </button>
                <span className="footer-sep">·</span>
              </>
            )}
            <button
              className="inline-action-link"
              disabled={backfilling}
              onClick={onDigJp}
            >
              {backfilling ? '取得中...' : 'さらに過去を取得 (JP)'}
            </button>
            <span className="footer-sep">·</span>
            <button
              className="inline-action-link"
              disabled={backfilling}
              onClick={onDigAll}
            >
              さらに過去を取得 (全域)
            </button>
            <span className="footer-sep">·</span>
            <button className="inline-action-link" onClick={onOpenSettings}>
              設定
            </button>
          </>
        )}
      </div>
    </div>
  );
};
