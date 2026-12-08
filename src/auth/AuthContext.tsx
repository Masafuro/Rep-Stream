import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { npubEncode } from 'nostr-tools/nip19';
import { fetchServerAuthorInfo } from '../api/serverClient';
import type { AuthorMetrics, StoredProfile } from '../core/types';
import { fetchUserNostrMetadata } from './metadata';
import { createNip07Signer, detectNip07WithRetry } from './nip07';
import {
  connectWithBunkerInput,
  prepareNostrConnectSession,
  restoreNip46Signer,
  type Nip46ConnectResult,
  type PreparedNostrConnect,
} from './nip46';
import { clearStoredAuth, loadStoredAuth, saveStoredAuth } from './storage';
import type { AuthSession, SignerAdapter } from './types';

interface AuthContextValue {
  session: AuthSession | null;
  signer: SignerAdapter | null;
  profile: StoredProfile | null;
  writeRelays: string[];
  authorMetrics: AuthorMetrics | null;
  nip07Available: boolean;
  recheckNip07: () => Promise<boolean>;
  loginWithNip07: (remember: boolean) => Promise<AuthSession>;
  loginWithBunker: (
    bunkerInput: string,
    remember: boolean,
    onAuthUrl?: (url: string) => void,
  ) => Promise<AuthSession>;
  prepareNostrConnect: () => Promise<PreparedNostrConnect>;
  completeNostrConnect: (result: Nip46ConnectResult, remember: boolean) => AuthSession;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [session, setSession] = useState<AuthSession | null>(null);
  const [signer, setSigner] = useState<SignerAdapter | null>(null);
  const [profile, setProfile] = useState<StoredProfile | null>(null);
  const [writeRelays, setWriteRelays] = useState<string[]>([]);
  const [authorMetrics, setAuthorMetrics] = useState<AuthorMetrics | null>(null);
  const [nip07Available, setNip07Available] = useState(false);

  const signerRef = useRef<SignerAdapter | null>(null);
  signerRef.current = signer;

  const hydrateUserInfo = useCallback((pubkey: string) => {
    void fetchServerAuthorInfo(pubkey).then((info) => {
      if (!info) return;
      if (info.metrics) setAuthorMetrics(info.metrics);
      if (info.profile) {
        setProfile((prev) => prev ?? info.profile);
      }
    });

    void fetchUserNostrMetadata(pubkey).then((meta) => {
      if (meta.profile) setProfile(meta.profile);
      if (meta.writeRelays.length > 0) setWriteRelays(meta.writeRelays);
    });
  }, []);

  const recheckNip07 = useCallback(async () => {
    const found = await detectNip07WithRetry(700);
    setNip07Available(found);
    return found;
  }, []);

  // Detect NIP-07 extension and restore any persisted session on mount
  useEffect(() => {
    let cancelled = false;
    void detectNip07WithRetry(900).then((found) => {
      if (!cancelled) setNip07Available(found);
    });

    const restored = loadStoredAuth();
    if (restored) {
      const { payload, remember } = restored;
      const npub = npubEncode(payload.pubkey);
      const nextSession: AuthSession = {
        pubkey: payload.pubkey,
        npub,
        method: payload.method,
        remember,
        connectedAt: payload.connectedAt,
      };
      const nextSigner =
        payload.method === 'nip07' ? createNip07Signer() : restoreNip46Signer(payload);

      setSession(nextSession);
      setSigner(nextSigner);
      hydrateUserInfo(payload.pubkey);
    }

    return () => {
      cancelled = true;
    };
  }, [hydrateUserInfo]);

  const closeCurrentSigner = useCallback(async () => {
    const cur = signerRef.current;
    if (cur?.close) {
      await cur.close();
    }
  }, []);

  const loginWithNip07 = useCallback(
    async (remember: boolean): Promise<AuthSession> => {
      await closeCurrentSigner();
      const nextSigner = createNip07Signer();
      const pubkey = await nextSigner.getPublicKey();
      const npub = npubEncode(pubkey);
      const connectedAt = Date.now();
      const nextSession: AuthSession = {
        pubkey,
        npub,
        method: 'nip07',
        remember,
        connectedAt,
      };

      saveStoredAuth({ method: 'nip07', pubkey, connectedAt }, remember);
      setProfile(null);
      setWriteRelays([]);
      setAuthorMetrics(null);
      setSigner(nextSigner);
      setSession(nextSession);
      hydrateUserInfo(pubkey);
      return nextSession;
    },
    [closeCurrentSigner, hydrateUserInfo],
  );

  const completeNostrConnect = useCallback(
    (result: Nip46ConnectResult, remember: boolean): AuthSession => {
      const npub = npubEncode(result.pubkey);
      const connectedAt = Date.now();
      const nextSession: AuthSession = {
        pubkey: result.pubkey,
        npub,
        method: 'nip46',
        remember,
        connectedAt,
      };

      saveStoredAuth(
        {
          method: 'nip46',
          pubkey: result.pubkey,
          clientSecretHex: result.clientSecretHex,
          bunkerPointer: result.bunkerPointer,
          connectedAt,
        },
        remember,
      );
      setProfile(null);
      setWriteRelays([]);
      setAuthorMetrics(null);
      setSigner(result.signer);
      setSession(nextSession);
      hydrateUserInfo(result.pubkey);
      return nextSession;
    },
    [hydrateUserInfo],
  );

  const loginWithBunker = useCallback(
    async (
      bunkerInput: string,
      remember: boolean,
      onAuthUrl?: (url: string) => void,
    ): Promise<AuthSession> => {
      await closeCurrentSigner();
      const result = await connectWithBunkerInput(bunkerInput, onAuthUrl);
      return completeNostrConnect(result, remember);
    },
    [closeCurrentSigner, completeNostrConnect],
  );

  const prepareNostrConnect = useCallback(async () => {
    return prepareNostrConnectSession();
  }, []);

  const logout = useCallback(async () => {
    await closeCurrentSigner();
    clearStoredAuth();
    setSigner(null);
    setSession(null);
    setProfile(null);
    setWriteRelays([]);
    setAuthorMetrics(null);
  }, [closeCurrentSigner]);

  return (
    <AuthContext.Provider
      value={{
        session,
        signer,
        profile,
        writeRelays,
        authorMetrics,
        nip07Available,
        recheckNip07,
        loginWithNip07,
        loginWithBunker,
        prepareNostrConnect,
        completeNostrConnect,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
}
