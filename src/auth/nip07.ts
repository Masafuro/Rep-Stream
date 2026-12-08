import type { EventTemplate, VerifiedEvent } from 'nostr-tools/pure';
import { isHex64 } from '../core/references';
import type { SignerAdapter } from './types';

export interface WindowNostrProvider {
  getPublicKey(): Promise<string>;
  signEvent(event: EventTemplate): Promise<VerifiedEvent>;
}

declare global {
  interface Window {
    nostr?: WindowNostrProvider;
  }
}

export function hasNip07Extension(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.nostr === 'object' &&
    window.nostr !== null &&
    typeof window.nostr.getPublicKey === 'function' &&
    typeof window.nostr.signEvent === 'function'
  );
}

/**
 * Some browser extensions inject `window.nostr` slightly after document load.
 * Polls briefly before declaring it unavailable.
 */
export async function detectNip07WithRetry(timeoutMs = 900): Promise<boolean> {
  if (hasNip07Extension()) return true;
  const start = Date.now();
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (hasNip07Extension()) {
        clearInterval(timer);
        resolve(true);
      } else if (Date.now() - start >= timeoutMs) {
        clearInterval(timer);
        resolve(false);
      }
    }, 150);
  });
}

export function createNip07Signer(): SignerAdapter {
  return {
    method: 'nip07',
    async getPublicKey(): Promise<string> {
      if (!hasNip07Extension() || !window.nostr) {
        throw new Error('NIP-07 ブラウザ拡張機能が見つかりません（nos2x / Alby / Nostore 等）。');
      }
      const pk = (await window.nostr.getPublicKey()).trim().toLowerCase();
      if (!isHex64(pk)) {
        throw new Error('拡張機能から不正な公開鍵が返されました。');
      }
      return pk;
    },
    async signEvent(template: EventTemplate): Promise<VerifiedEvent> {
      if (!hasNip07Extension() || !window.nostr) {
        throw new Error('NIP-07 ブラウザ拡張機能が利用できません。');
      }
      return window.nostr.signEvent(template);
    },
  };
}
