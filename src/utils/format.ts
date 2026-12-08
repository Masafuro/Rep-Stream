import type { StoredProfile } from '../core/types';

export function shortHex(hex: string, head = 6, tail = 4): string {
  if (!hex || hex.length <= head + tail + 2) return hex;
  return `${hex.slice(0, head)}…${hex.slice(-tail)}`;
}

export function displayAuthorName(pubkey: string, profile?: StoredProfile): string {
  if (profile?.display_name?.trim()) return profile.display_name.trim();
  if (profile?.name?.trim()) return profile.name.trim();
  return shortHex(pubkey, 6, 4);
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
