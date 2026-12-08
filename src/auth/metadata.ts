import { DEFAULT_RELAYS } from '../config/relays';
import type { RawNostrEvent, StoredProfile } from '../core/types';
import { RelayClient } from '../nostr/relayClient';

export interface UserNostrMetadata {
  profile: StoredProfile | null;
  writeRelays: string[];
}

function safeString(val: unknown, maxLen: number): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

function safeHttpUrl(val: unknown, maxLen = 512): string | undefined {
  const s = safeString(val, maxLen);
  if (!s) return undefined;
  return s.startsWith('https://') || s.startsWith('http://') ? s : undefined;
}

/**
 * Parse NIP-65 (kind:10002) write relays from `r` tags:
 * - ["r", "wss://..."]          -> read + write
 * - ["r", "wss://...", "write"] -> write only
 * - ["r", "wss://...", "read"]  -> read only (excluded)
 */
export function parseNip65WriteRelays(tags: string[][]): string[] {
  const out = new Set<string>();
  for (const tag of tags) {
    if (!Array.isArray(tag) || tag[0] !== 'r') continue;
    const rawUrl = typeof tag[1] === 'string' ? tag[1].trim() : '';
    if (!rawUrl.startsWith('wss://')) continue;
    const marker = typeof tag[2] === 'string' ? tag[2].trim().toLowerCase() : '';
    if (marker === '' || marker === 'write') {
      out.add(rawUrl.replace(/\/+$/, ''));
    }
  }
  return Array.from(out);
}

/**
 * Fetch user's kind:0 profile and kind:10002 NIP-65 write relay list
 * directly from public relays (disconnects immediately after one-shot query).
 */
export async function fetchUserNostrMetadata(
  pubkey: string,
  relayUrls: string[] = DEFAULT_RELAYS.map((r) => r.url),
): Promise<UserNostrMetadata> {
  const targets = Array.from(new Set(relayUrls)).slice(0, 5);
  let latestKind0: RawNostrEvent | null = null;
  let latestKind10002: RawNostrEvent | null = null;

  await Promise.all(
    targets.map(async (url) => {
      const client = new RelayClient(url);
      client.connect();
      try {
        const events = await client.fetchOnce(
          { kinds: [0, 10002], authors: [pubkey], limit: 4 },
          4500,
        );
        for (const ev of events) {
          if (ev.pubkey.toLowerCase() !== pubkey.toLowerCase()) continue;
          if (ev.kind === 0 && (!latestKind0 || ev.created_at > latestKind0.created_at)) {
            latestKind0 = ev;
          } else if (
            ev.kind === 10002 &&
            (!latestKind10002 || ev.created_at > latestKind10002.created_at)
          ) {
            latestKind10002 = ev;
          }
        }
      } catch {
        // ignore single relay failure
      } finally {
        client.disconnect();
      }
    }),
  );

  let profile: StoredProfile | null = null;
  if (latestKind0) {
    const ev = latestKind0 as RawNostrEvent;
    try {
      const meta = JSON.parse(ev.content) as Record<string, unknown>;
      profile = {
        pubkey: pubkey.toLowerCase(),
        name: safeString(meta.name, 80),
        display_name: safeString(meta.display_name, 80),
        picture: safeHttpUrl(meta.picture, 512),
        nip05: safeString(meta.nip05, 160),
        updated_at: Math.floor(Date.now() / 1000),
      };
    } catch {
      profile = null;
    }
  }

  const writeRelays = latestKind10002
    ? parseNip65WriteRelays((latestKind10002 as RawNostrEvent).tags)
    : [];

  return { profile, writeRelays };
}
