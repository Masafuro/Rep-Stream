import { isHex64 } from '../core/references';
import type { StoredAuthPayload } from './types';

const STORAGE_KEY = 'repstream_nostr_auth_v1';

function parsePayload(raw: string | null): StoredAuthPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredAuthPayload>;
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.pubkey !== 'string' || !isHex64(parsed.pubkey)) return null;
    const connectedAt = typeof parsed.connectedAt === 'number' ? parsed.connectedAt : Date.now();

    if (parsed.method === 'nip07') {
      return {
        method: 'nip07',
        pubkey: parsed.pubkey.toLowerCase(),
        connectedAt,
      };
    }

    if (
      parsed.method === 'nip46' &&
      typeof parsed.clientSecretHex === 'string' &&
      isHex64(parsed.clientSecretHex) &&
      parsed.bunkerPointer &&
      typeof parsed.bunkerPointer.pubkey === 'string' &&
      isHex64(parsed.bunkerPointer.pubkey) &&
      Array.isArray(parsed.bunkerPointer.relays) &&
      parsed.bunkerPointer.relays.length > 0
    ) {
      return {
        method: 'nip46',
        pubkey: parsed.pubkey.toLowerCase(),
        clientSecretHex: parsed.clientSecretHex.toLowerCase(),
        bunkerPointer: {
          pubkey: parsed.bunkerPointer.pubkey.toLowerCase(),
          relays: parsed.bunkerPointer.relays.filter(
            (r): r is string => typeof r === 'string' && r.startsWith('wss://'),
          ),
          // Never persist one-time initial pairing secret
          secret: null,
        },
        connectedAt,
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function loadStoredAuth(): { payload: StoredAuthPayload; remember: boolean } | null {
  try {
    const fromSession = parsePayload(window.sessionStorage.getItem(STORAGE_KEY));
    if (fromSession) return { payload: fromSession, remember: false };

    const fromLocal = parsePayload(window.localStorage.getItem(STORAGE_KEY));
    if (fromLocal) return { payload: fromLocal, remember: true };
  } catch {
    return null;
  }
  return null;
}

export function saveStoredAuth(payload: StoredAuthPayload, remember: boolean): void {
  clearStoredAuth();
  try {
    const sanitized: StoredAuthPayload =
      payload.method === 'nip46'
        ? {
            ...payload,
            bunkerPointer: {
              ...payload.bunkerPointer,
              secret: null,
            },
          }
        : payload;
    const serialized = JSON.stringify(sanitized);
    if (remember) {
      window.localStorage.setItem(STORAGE_KEY, serialized);
    } else {
      window.sessionStorage.setItem(STORAGE_KEY, serialized);
    }
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export function clearStoredAuth(): void {
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}
