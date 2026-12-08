import type { EventTemplate, VerifiedEvent } from 'nostr-tools/pure';
import type { BunkerPointer } from 'nostr-tools/nip46';

export type AuthMethod = 'nip07' | 'nip46';

export interface SignerAdapter {
  readonly method: AuthMethod;
  getPublicKey(): Promise<string>;
  signEvent(template: EventTemplate): Promise<VerifiedEvent>;
  close?(): Promise<void>;
}

export interface AuthSession {
  pubkey: string;
  npub: string;
  method: AuthMethod;
  remember: boolean;
  connectedAt: number;
}

export interface StoredNip07Session {
  method: 'nip07';
  pubkey: string;
  connectedAt: number;
}

export interface StoredNip46Session {
  method: 'nip46';
  pubkey: string;
  clientSecretHex: string;
  bunkerPointer: BunkerPointer;
  connectedAt: number;
}

export type StoredAuthPayload = StoredNip07Session | StoredNip46Session;
