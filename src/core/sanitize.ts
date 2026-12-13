import type { LangCode } from './types';

const URL_REGEX = /https?:\/\/[^\s<>()]+/gi;
const NOSTR_URI_REGEX = /nostr:[a-z0-9]+/gi;
const HASHTAG_REGEX = /(^|\s)#[^\s#]+/g;
const BASE64_HEX_TOKEN_REGEX = /^[A-Za-z0-9+/=_-]{40,}$/;
const COLON_CIPHER_TOKEN_REGEX =
  /^[A-Za-z0-9_-]{1,12}:[A-Za-z0-9+/=_-]{16,}(?::[A-Za-z0-9+/=_-]{16,})+$/;

function isMachineBlobToken(token: string): boolean {
  return (
    BASE64_HEX_TOKEN_REGEX.test(token) ||
    (token.length >= 40 && COLON_CIPHER_TOKEN_REGEX.test(token))
  );
}

export const MAX_FUTURE_SKEW_SEC = 300;
export const DEFAULT_RETENTION_DAYS = 14;
export const DEFAULT_RETENTION_SEC = DEFAULT_RETENTION_DAYS * 24 * 3600;
export const MAX_HISTORY_AGE_SEC = 30 * 24 * 3600;

/**
 * Check whether event timestamp is within acceptable bounds:
 * [now - maxAgeSec, now + 300s]
 */
export function isValidTimestamp(
  createdAt: number,
  nowSec: number,
  maxAgeSec: number = MAX_HISTORY_AGE_SEC,
): boolean {
  if (!Number.isFinite(createdAt)) return false;
  if (createdAt > nowSec + MAX_FUTURE_SKEW_SEC) return false;
  if (createdAt < nowSec - maxAgeSec) return false;
  return true;
}

/**
 * Detect non-human / machine-to-machine payloads piggybacking on kind:1:
 * 1) JSON string starting with '{' and ending with '}'
 * 2) Unbroken 40+ character Base64/Hex blobs (outside URLs and nostr: URIs)
 */
export function isMachinePayload(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed) return false;

  // 1) JSON object payload
  if (trimmed.startsWith('{') && trimmed.endsWith('}') && trimmed.length >= 2) {
    return true;
  }

  // 2) Strip URLs and nostr: URIs before checking for raw Base64/Hex dumps
  const stripped = trimmed
    .replace(URL_REGEX, ' ')
    .replace(NOSTR_URI_REGEX, ' ')
    .trim();

  if (!stripped) return false;

  // Entire non-URL content is a single unbroken 40+ Base64/Hex or colon-delimited cipher token
  if (isMachineBlobToken(stripped)) {
    return true;
  }

  // Multi-token payload dominated (>= 75% of chars) by 40+ char Base64/Hex/cipher blobs
  const tokens = stripped.split(/\s+/).filter(Boolean);
  let blobChars = 0;
  let totalChars = 0;
  for (const token of tokens) {
    totalChars += token.length;
    if (isMachineBlobToken(token)) {
      blobChars += token.length;
    }
  }
  if (totalChars >= 40 && blobChars / totalChars >= 0.75) {
    return true;
  }

  return false;
}

/**
 * Strip URLs, nostr: URIs, and hashtags to measure pure substantive prose.
 */
export function stripNonProse(content: string): string {
  return content
    .replace(URL_REGEX, ' ')
    .replace(NOSTR_URI_REGEX, ' ')
    .replace(HASHTAG_REGEX, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Pure character length after stripping URLs, nostr: URIs, and hashtags.
 * Uses Unicode code points so surrogate-pair emoji count as 1 character.
 */
export function computeCleanLength(content: string): number {
  const cleaned = stripNonProse(content);
  if (!cleaned) return 0;
  return Array.from(cleaned).length;
}

/**
 * Lightweight script-based language tag classifier.
 */
export function detectLanguage(content: string): LangCode {
  const cleaned = stripNonProse(content);
  const sample = cleaned || content;

  // Hiragana or Katakana -> JP
  if (/[\u3040-\u309F\u30A0-\u30FF]/.test(sample)) {
    return 'JP';
  }
  // Hangul -> KO
  if (/[\uAC00-\uD7AF\u1100-\u11FF]/.test(sample)) {
    return 'KO';
  }
  // CJK Ideographs without Kana -> ZH
  if (/[\u4E00-\u9FFF]/.test(sample)) {
    return 'ZH';
  }
  // Cyrillic -> RU
  if (/[\u0400-\u04FF]/.test(sample)) {
    return 'RU';
  }
  // Arabic -> AR
  if (/[\u0600-\u06FF]/.test(sample)) {
    return 'AR';
  }
  // Latin -> LATIN
  if (/[A-Za-z]/.test(sample)) {
    return 'LATIN';
  }
  return 'OTHER';
}
