import QRCode from 'qrcode';
import {
  BunkerSigner,
  createNostrConnectURI,
  parseBunkerInput,
  type BunkerPointer,
} from 'nostr-tools/nip46';
import {
  generateSecretKey,
  getPublicKey,
  type EventTemplate,
  type VerifiedEvent,
} from 'nostr-tools/pure';
import { isHex64 } from '../core/references';
import { bytesToHex, hexToBytes } from './storage';
import type { SignerAdapter, StoredNip46Session } from './types';

export const NIP46_CONNECT_RELAYS = [
  'wss://relay.nsec.app',
  'wss://relay.damus.io',
  'wss://nos.lol',
];

function wrapBunkerSigner(bunker: BunkerSigner): SignerAdapter {
  return {
    method: 'nip46',
    async getPublicKey(): Promise<string> {
      const pk = (await bunker.getPublicKey()).trim().toLowerCase();
      if (!isHex64(pk)) {
        throw new Error('リモート署名器から不正な公開鍵が返されました。');
      }
      return pk;
    },
    async signEvent(template: EventTemplate): Promise<VerifiedEvent> {
      return bunker.signEvent(template);
    },
    async close(): Promise<void> {
      try {
        await bunker.close();
      } catch {
        // ignore cleanup errors
      }
    },
  };
}

function generateRandomSecretHex(bytesLen = 16): string {
  const buf = new Uint8Array(bytesLen);
  crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

export interface Nip46ConnectResult {
  pubkey: string;
  signer: SignerAdapter;
  clientSecretHex: string;
  bunkerPointer: BunkerPointer;
}

export async function connectWithBunkerInput(
  rawInput: string,
  onAuthUrl?: (url: string) => void,
): Promise<Nip46ConnectResult> {
  const input = rawInput.trim();
  if (!input) {
    throw new Error('bunker:// URL または name@domain 形式を入力してください。');
  }

  const bp = await parseBunkerInput(input);
  if (!bp || bp.relays.length === 0) {
    throw new Error('有効な bunker:// URI または NIP-46 アドレスとして解釈できませんでした。');
  }

  const clientSecretKey = generateSecretKey();
  const bunker = BunkerSigner.fromBunker(clientSecretKey, bp, {
    timeout: 30_000,
    onauth: onAuthUrl,
  });

  try {
    await bunker.connect({
      name: 'RepStream',
      url: typeof window !== 'undefined' ? window.location.origin : undefined,
    });
    const pubkey = (await bunker.getPublicKey()).trim().toLowerCase();
    if (!isHex64(pubkey)) {
      throw new Error('公開鍵の取得に失敗しました。');
    }

    return {
      pubkey,
      signer: wrapBunkerSigner(bunker),
      clientSecretHex: bytesToHex(clientSecretKey),
      bunkerPointer: {
        pubkey: bunker.bp.pubkey,
        relays: bunker.bp.relays,
        secret: null,
      },
    };
  } catch (err) {
    await bunker.close().catch(() => {});
    throw err;
  }
}

export interface PreparedNostrConnect {
  uri: string;
  qrDataUrl: string;
  waitForApproval: (
    signal: AbortSignal,
    onAuthUrl?: (url: string) => void,
  ) => Promise<Nip46ConnectResult>;
}

export async function prepareNostrConnectSession(): Promise<PreparedNostrConnect> {
  const clientSecretKey = generateSecretKey();
  const clientPubkey = getPublicKey(clientSecretKey);
  const secret = generateRandomSecretHex(16);

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://repstream.arle.cc';
  const uri = createNostrConnectURI({
    clientPubkey,
    relays: NIP46_CONNECT_RELAYS,
    secret,
    perms: ['sign_event:1'],
    name: 'RepStream',
    url: origin,
    image: `${origin}/icon.svg`,
  });

  const qrDataUrl = await QRCode.toDataURL(uri, {
    width: 220,
    margin: 2,
    color: {
      dark: '#111111',
      light: '#ffffff',
    },
  });

  return {
    uri,
    qrDataUrl,
    async waitForApproval(
      signal: AbortSignal,
      onAuthUrl?: (url: string) => void,
    ): Promise<Nip46ConnectResult> {
      const bunker = await BunkerSigner.fromURI(
        clientSecretKey,
        uri,
        {
          timeout: 30_000,
          onauth: onAuthUrl,
        },
        signal,
      );

      try {
        const pubkey = (await bunker.getPublicKey()).trim().toLowerCase();
        if (!isHex64(pubkey)) {
          throw new Error('公開鍵の取得に失敗しました。');
        }
        return {
          pubkey,
          signer: wrapBunkerSigner(bunker),
          clientSecretHex: bytesToHex(clientSecretKey),
          bunkerPointer: {
            pubkey: bunker.bp.pubkey,
            relays: bunker.bp.relays,
            secret: null,
          },
        };
      } catch (err) {
        await bunker.close().catch(() => {});
        throw err;
      }
    },
  };
}

export function restoreNip46Signer(saved: StoredNip46Session): SignerAdapter {
  const clientSecretKey = hexToBytes(saved.clientSecretHex);
  const bunker = BunkerSigner.fromBunker(
    clientSecretKey,
    {
      pubkey: saved.bunkerPointer.pubkey,
      relays: saved.bunkerPointer.relays,
      secret: null,
    },
    {
      timeout: 30_000,
    },
  );
  return wrapBunkerSigner(bunker);
}
