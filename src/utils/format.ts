import { decode, npubEncode } from 'nostr-tools/nip19';
import type { StoredProfile } from '../core/types';

export function shortHex(hex: string, head = 6, tail = 4): string {
  if (!hex || hex.length <= head + tail + 2) return hex;
  return `${hex.slice(0, head)}…${hex.slice(-tail)}`;
}

export function shortNpub(pubkey: string): string {
  if (!pubkey) return '';
  if (pubkey.startsWith('npub1')) {
    return pubkey.length > 18 ? `${pubkey.slice(0, 10)}…${pubkey.slice(-5)}` : pubkey;
  }
  try {
    if (/^[0-9a-f]{64}$/i.test(pubkey)) {
      const npub = npubEncode(pubkey.toLowerCase());
      return `${npub.slice(0, 10)}…${npub.slice(-5)}`;
    }
  } catch {
    // fall back to shortHex
  }
  return shortHex(pubkey, 6, 4);
}

export function formatNip05(nip05?: string): string | null {
  if (!nip05) return null;
  const trimmed = nip05.trim();
  if (!trimmed) return null;
  return trimmed.startsWith('_@') ? trimmed.slice(2) : trimmed;
}

export function displayAuthorName(pubkey: string, profile?: StoredProfile): string {
  if (profile?.display_name?.trim()) return profile.display_name.trim();
  if (profile?.name?.trim()) return profile.name.trim();
  return shortNpub(pubkey);
}

/**
 * Secondary handle line following standard Nostr viewer conventions:
 * 1) nip05 (stripping leading `_@`)
 * 2) `@name` when both `display_name` and a distinct `name` exist
 * 3) shortened `npub1...` when a custom name is shown without nip05 (anti-impersonation)
 * 4) null when primary name is already the shortened npub
 */
export function displayAuthorHandle(pubkey: string, profile?: StoredProfile): string | null {
  const nip05 = formatNip05(profile?.nip05);
  if (nip05) return nip05;

  const displayName = profile?.display_name?.trim() || '';
  const name = profile?.name?.trim() || '';

  if (displayName && name && displayName.toLowerCase() !== name.toLowerCase()) {
    return `@${name}`;
  }
  if (displayName || name) {
    return shortNpub(pubkey);
  }
  return null;
}

export interface ContentSegment {
  type: 'text' | 'mention';
  text: string;
  pubkey?: string;
}

const NOSTR_MENTION_REGEX = /nostr:(npub1[0-9a-z]+|nprofile1[0-9a-z]+)/gi;

/**
 * Split plain text so NIP-27 `nostr:npub1...` / `nostr:nprofile1...` mentions
 * render cleanly as `@DisplayName` without any HTML injection.
 */
export function tokenizeNostrMentions(
  content: string,
  profiles: Map<string, StoredProfile>,
): ContentSegment[] {
  const segments: ContentSegment[] = [];
  let lastIndex = 0;

  NOSTR_MENTION_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NOSTR_MENTION_REGEX.exec(content)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'text', text: content.slice(lastIndex, match.index) });
    }

    const bech32 = match[1];
    let resolvedPubkey: string | null = null;
    try {
      const decoded = decode(bech32);
      if (decoded.type === 'npub') {
        resolvedPubkey = decoded.data.toLowerCase();
      } else if (decoded.type === 'nprofile') {
        resolvedPubkey = decoded.data.pubkey.toLowerCase();
      }
    } catch {
      resolvedPubkey = null;
    }

    if (resolvedPubkey) {
      const prof = profiles.get(resolvedPubkey);
      segments.push({
        type: 'mention',
        text: `@${displayAuthorName(resolvedPubkey, prof)}`,
        pubkey: resolvedPubkey,
      });
    } else {
      segments.push({ type: 'text', text: match[0] });
    }

    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < content.length) {
    segments.push({ type: 'text', text: content.slice(lastIndex) });
  }

  return segments.length > 0 ? segments : [{ type: 'text', text: content }];
}

/**
 * Deterministic distinct HSL color for an author pubkey.
 */
export function pubkeyColor(pubkey: string): string {
  let hash = 0;
  for (let i = 0; i < Math.min(pubkey.length, 16); i++) {
    hash = (hash * 31 + pubkey.charCodeAt(i)) % 360;
  }
  return `hsl(${hash}, 72%, 62%)`;
}

export function formatScore(val: number): string {
  if (!Number.isFinite(val)) return '0.00';
  if (val >= 1000) return val.toFixed(0);
  if (val >= 100) return val.toFixed(1);
  if (val >= 10) return val.toFixed(2);
  return val.toFixed(3);
}

export function formatRelativeTime(tsSec: number): string {
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - tsSec);
  if (diff < 60) return `${diff}秒前`;
  if (diff < 3600) return `${Math.floor(diff / 60)}分前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}時間前`;
  return `${Math.floor(diff / 86400)}日前`;
}

export function formatSpanHours(earliestSec: number | null, latestSec: number | null): string {
  if (!earliestSec || !latestSec || latestSec <= earliestSec) return '-';
  const hours = (latestSec - earliestSec) / 3600;
  if (hours < 1) return `${Math.round(hours * 60)}分`;
  if (hours < 48) return `${hours.toFixed(1)}時間`;
  return `${(hours / 24).toFixed(1)}日`;
}

export function formatDelay(delaySec: number | null): string {
  if (delaySec === null) return '-';
  if (delaySec < 60) return `${delaySec}s`;
  if (delaySec < 3600) return `${Math.round(delaySec / 60)}m`;
  return `${(delaySec / 3600).toFixed(1)}h`;
}

export function formatDateTime(tsSec: number): string {
  const d = new Date(tsSec * 1000);
  return d.toLocaleString('ja-JP', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function njumpEventUrl(eventId: string): string {
  return `https://njump.me/${eventId}`;
}

export function njumpProfileUrl(pubkey: string): string {
  return `https://njump.me/${pubkey}`;
}
