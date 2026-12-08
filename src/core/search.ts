import { stripNonProse } from './sanitize';
import type { StoredEvent, StoredProfile, TrendingTerm } from './types';

/**
 * Split user search input on ASCII or full-width whitespace into normalized AND tokens.
 */
export function parseSearchTerms(query: string): string[] {
  return query
    .trim()
    .split(/[\s\u3000]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
}

export interface FrontSearchMatch {
  matched: boolean;
  matchedPostCount: number;
  matchedSnippet?: string;
}

/**
 * Evaluate whether a front (its events, hashtags, and participant profiles) satisfies
 * all AND search terms, and pick the best matching excerpt for SERP display.
 */
export function matchFrontWithQuery(
  events: StoredEvent[],
  terms: string[],
  hashtagsByEvent?: Map<string, string[]>,
  profiles?: Map<string, StoredProfile>,
): FrontSearchMatch {
  if (terms.length === 0) {
    return { matched: true, matchedPostCount: 0 };
  }

  // Track which terms are matched anywhere inside this front
  const coveredTerms = new Set<string>();
  let matchedPostCount = 0;
  let bestEvent: StoredEvent | null = null;
  let bestScore = -1;

  // Also check participant profile names against terms
  const authorBlobByPubkey = new Map<string, string>();
  if (profiles) {
    for (const ev of events) {
      if (!authorBlobByPubkey.has(ev.pubkey)) {
        const p = profiles.get(ev.pubkey);
        const text = `${p?.display_name ?? ''} ${p?.name ?? ''} ${p?.nip05 ?? ''}`.toLowerCase();
        authorBlobByPubkey.set(ev.pubkey, text);
      }
    }
  }

  for (const ev of events) {
    const lowerContent = ev.content.toLowerCase();
    const tags = hashtagsByEvent?.get(ev.id) ?? [];
    const authorBlob = authorBlobByPubkey.get(ev.pubkey) ?? '';

    let hitsInEvent = 0;
    for (const term of terms) {
      const isTagQuery = term.startsWith('#') && term.length > 1;
      const bare = isTagQuery ? term.slice(1) : term;
      const hit = isTagQuery
        ? tags.includes(bare) || lowerContent.includes(term)
        : lowerContent.includes(term) || tags.includes(bare) || authorBlob.includes(term);

      if (hit) {
        coveredTerms.add(term);
        hitsInEvent += 1;
      }
    }

    if (hitsInEvent > 0) {
      matchedPostCount += 1;
      const rankScore = hitsInEvent * 1000 + Math.min(ev.clean_len, 400);
      if (rankScore > bestScore) {
        bestScore = rankScore;
        bestEvent = ev;
      }
    }
  }

  if (coveredTerms.size < terms.length) {
    return { matched: false, matchedPostCount: 0 };
  }

  const matchedSnippet = bestEvent
    ? buildFocusedExcerpt(bestEvent.content, terms, 200)
    : undefined;

  return {
    matched: true,
    matchedPostCount,
    matchedSnippet,
  };
}

/**
 * Extract a snippet centered around the first matching search term.
 */
export function buildFocusedExcerpt(
  content: string,
  terms: string[],
  maxLen = 200,
): string {
  const flat = content.replace(/\s+/g, ' ').trim();
  if (flat.length <= maxLen) return flat;

  const lower = flat.toLowerCase();
  let firstPos = -1;
  for (const t of terms) {
    const idx = lower.indexOf(t.startsWith('#') ? t.slice(1) : t);
    if (idx >= 0 && (firstPos === -1 || idx < firstPos)) {
      firstPos = idx;
    }
  }

  if (firstPos === -1 || firstPos < maxLen * 0.4) {
    return `${flat.slice(0, maxLen - 1)}…`;
  }

  const start = Math.max(0, firstPos - Math.floor(maxLen * 0.35));
  const end = Math.min(flat.length, start + maxLen);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < flat.length ? '…' : '';
  return `${prefix}${flat.slice(start, end)}${suffix}`;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'you', 'are', 'not', 'have', 'from',
  'they', 'was', 'but', 'all', 'can', 'just', 'like', 'what', 'about', 'your', 'will',
  'one', 'out', 'more', 'when', 'there', 'their', 'has', 'been', 'would', 'they',
  'some', 'them', 'than', 'into', 'only', 'also', 'very', 'even', 'most', 'good',
  'know', 'think', 'people', 'really', 'going', 'because', 'don', 'isn', 'aren',
  'https', 'http', 'nostr', 'gm', 'gn', 'pv',
]);

/**
 * Derive clickable trending search terms (hashtags & prominent words) from active fronts.
 */
export function extractTrendingTerms(
  frontEventLists: StoredEvent[][],
  hashtagsByEvent: Map<string, string[]>,
  limit = 8,
): TrendingTerm[] {
  const counts = new Map<string, number>();

  for (const evList of frontEventLists) {
    const seenInFront = new Set<string>();

    for (const ev of evList) {
      // 1) Hashtags get priority
      const tags = hashtagsByEvent.get(ev.id);
      if (tags) {
        for (const tag of tags) {
          if (tag.length >= 2 && tag.length <= 24) {
            seenInFront.add(`#${tag}`);
          }
        }
      }

      // 2) Meaningful Latin words (4+ chars) or Katakana/Kanji runs (2+ chars)
      const prose = stripNonProse(ev.content);
      const latinMatches = prose.match(/[A-Za-z][A-Za-z0-9_-]{3,18}/g);
      if (latinMatches) {
        for (const raw of latinMatches) {
          const w = raw.toLowerCase();
          if (!STOP_WORDS.has(w)) seenInFront.add(w);
        }
      }
      const jpMatches = prose.match(/[\u30A0-\u30FF\u4E00-\u9FFF]{2,10}/g);
      if (jpMatches) {
        for (const w of jpMatches) {
          if (w.length >= 2) seenInFront.add(w);
        }
      }
    }

    for (const term of seenInFront) {
      counts.set(term, (counts.get(term) ?? 0) + 1);
    }
  }

  return Array.from(counts.entries())
    .filter(([, cnt]) => cnt >= 2)
    .sort((a, b) => {
      // Slightly prefer hashtags on tie
      const scoreA = a[1] + (a[0].startsWith('#') ? 0.4 : 0);
      const scoreB = b[1] + (b[0].startsWith('#') ? 0.4 : 0);
      return scoreB - scoreA;
    })
    .slice(0, limit)
    .map(([term, frontCount]) => ({ term, frontCount }));
}
