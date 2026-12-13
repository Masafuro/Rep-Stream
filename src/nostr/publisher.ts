import { neventEncode } from 'nostr-tools/nip19';
import { verifyEvent, type EventTemplate, type VerifiedEvent } from 'nostr-tools/pure';
import type { SignerAdapter } from '../auth/types';
import { DEFAULT_RELAYS } from '../config/relays';
import { extractReferences, isHex64 } from '../core/references';
import { computeCleanLength, detectLanguage } from '../core/sanitize';
import type { StoredEdge, StoredEvent } from '../core/types';

export type ComposeMode = 'new' | 'reply' | 'quote';

export interface ComposeTarget {
  mode: 'reply' | 'quote';
  event: StoredEvent;
  /** Root event ID of the thread when replying inside an existing thread */
  rootEventId?: string;
  rootPubkey?: string;
}

export interface PublishReport {
  signedEvent: VerifiedEvent;
  storedEvent: StoredEvent;
  storedEdges: StoredEdge[];
  acceptedRelays: string[];
  rejectedRelays: Array<{ url: string; reason: string }>;
  failedRelays: string[];
}

const HASHTAG_EXTRACT_RE = /(?:^|[\s\u3000])#([^\s#\u3000.,!?;:()[\]{}"'<>]+)/g;

export function extractContentHashtags(content: string): string[] {
  const tags = new Set<string>();
  HASHTAG_EXTRACT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HASHTAG_EXTRACT_RE.exec(content)) !== null) {
    const clean = m[1].trim().toLowerCase();
    if (clean.length > 0 && clean.length <= 64) {
      tags.add(clean);
    }
  }
  return Array.from(tags);
}

/**
 * Build a strictly compliant NIP-01 / NIP-10 / NIP-18 / NIP-27 kind:1 event template.
 */
export function buildNoteTemplate(options: {
  content: string;
  authorPubkey: string;
  target?: ComposeTarget | null;
  nowSec?: number;
}): EventTemplate {
  const authorPubkey = options.authorPubkey.toLowerCase();
  const created_at = options.nowSec ?? Math.floor(Date.now() / 1000);
  let body = options.content.trim();
  const tags: string[][] = [];
  const pTags = new Set<string>();

  const target = options.target ?? null;

  if (target?.mode === 'reply') {
    const parent = target.event;
    const relayHint = parent.relays[0] ?? '';
    const rootId =
      target.rootEventId && isHex64(target.rootEventId)
        ? target.rootEventId.toLowerCase()
        : null;
    const rootPubkey =
      target.rootPubkey && isHex64(target.rootPubkey)
        ? target.rootPubkey.toLowerCase()
        : '';

    if (rootId && rootId !== parent.id.toLowerCase()) {
      tags.push(
        rootPubkey
          ? ['e', rootId, relayHint, 'root', rootPubkey]
          : ['e', rootId, relayHint, 'root'],
      );
      tags.push(['e', parent.id.toLowerCase(), relayHint, 'reply', parent.pubkey.toLowerCase()]);
      if (rootPubkey && rootPubkey !== authorPubkey) {
        pTags.add(rootPubkey);
      }
    } else {
      tags.push(['e', parent.id.toLowerCase(), relayHint, 'root', parent.pubkey.toLowerCase()]);
    }

    if (parent.pubkey.toLowerCase() !== authorPubkey) {
      pTags.add(parent.pubkey.toLowerCase());
    }
  } else if (target?.mode === 'quote') {
    const quoted = target.event;
    const relayHint = quoted.relays[0] ?? '';
    const nevent = neventEncode({
      id: quoted.id.toLowerCase(),
      relays: quoted.relays.slice(0, 2),
      author: quoted.pubkey.toLowerCase(),
    });
    const nostrUri = `nostr:${nevent}`;
    if (!body.includes(nostrUri)) {
      body = body ? `${body}\n\n${nostrUri}` : nostrUri;
    }

    tags.push(['q', quoted.id.toLowerCase(), relayHint, quoted.pubkey.toLowerCase()]);
    if (quoted.pubkey.toLowerCase() !== authorPubkey) {
      pTags.add(quoted.pubkey.toLowerCase());
    }
  }

  for (const pk of pTags) {
    tags.push(['p', pk]);
  }

  for (const htag of extractContentHashtags(body)) {
    tags.push(['t', htag]);
  }

  return {
    kind: 1,
    created_at,
    tags,
    content: body,
  };
}

/**
 * Deduplicate and prioritize target publish relays:
 * user's NIP-65 write relays + RepStream observation relays (up to 8 relays).
 */
export function resolvePublishRelays(userWriteRelays: string[]): string[] {
  const out = new Set<string>();
  for (const url of userWriteRelays) {
    const clean = url.trim().replace(/\/+$/, '');
    if (clean.startsWith('wss://')) out.add(clean);
  }
  for (const r of DEFAULT_RELAYS) {
    if (r.enabled && r.url.startsWith('wss://')) {
      out.add(r.url.replace(/\/+$/, ''));
    }
  }
  return Array.from(out).slice(0, 8);
}

type SingleRelayResult =
  | { status: 'accepted'; url: string }
  | { status: 'rejected'; url: string; reason: string }
  | { status: 'failed'; url: string };

function publishToSingleRelay(
  url: string,
  signedEvent: VerifiedEvent,
  timeoutMs = 6000,
): Promise<SingleRelayResult> {
  return new Promise((resolve) => {
    let settled = false;
    let ws: WebSocket | null = null;

    const finish = (result: SingleRelayResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws?.close();
      } catch {
        // ignore
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ status: 'failed', url });
    }, timeoutMs);

    try {
      ws = new WebSocket(url);
    } catch {
      finish({ status: 'failed', url });
      return;
    }

    ws.onopen = () => {
      try {
        ws?.send(JSON.stringify(['EVENT', signedEvent]));
      } catch {
        finish({ status: 'failed', url });
      }
    };

    ws.onmessage = (msg) => {
      let frame: unknown;
      try {
        frame = JSON.parse(typeof msg.data === 'string' ? msg.data : '');
      } catch {
        return;
      }
      if (!Array.isArray(frame) || frame[0] !== 'OK' || frame[1] !== signedEvent.id) {
        return;
      }
      const ok = Boolean(frame[2]);
      const reason = typeof frame[3] === 'string' ? frame[3] : '';
      if (ok) {
        finish({ status: 'accepted', url });
      } else {
        finish({ status: 'rejected', url, reason: reason || 'rejected' });
      }
    };

    ws.onerror = () => {
      finish({ status: 'failed', url });
    };

    ws.onclose = () => {
      finish({ status: 'failed', url });
    };
  });
}

export async function signAndPublishNote(options: {
  signer: SignerAdapter;
  authorPubkey: string;
  content: string;
  target?: ComposeTarget | null;
  writeRelays: string[];
  onStage?: (stage: 'signing' | 'publishing') => void;
}): Promise<PublishReport> {
  const trimmed = options.content.trim();
  if (!trimmed) {
    throw new Error('投稿内容を入力してください。');
  }

  const template = buildNoteTemplate({
    content: trimmed,
    authorPubkey: options.authorPubkey,
    target: options.target,
  });

  options.onStage?.('signing');
  const signedEvent = await options.signer.signEvent(template);

  if (!verifyEvent(signedEvent)) {
    throw new Error('署名済みイベントの検証に失敗しました。');
  }

  const relayUrls = resolvePublishRelays(options.writeRelays);
  options.onStage?.('publishing');

  const results = await Promise.all(
    relayUrls.map((url) => publishToSingleRelay(url, signedEvent, 6000)),
  );

  const acceptedRelays: string[] = [];
  const rejectedRelays: Array<{ url: string; reason: string }> = [];
  const failedRelays: string[] = [];

  for (const r of results) {
    if (r.status === 'accepted') acceptedRelays.push(r.url);
    else if (r.status === 'rejected') rejectedRelays.push({ url: r.url, reason: r.reason });
    else failedRelays.push(r.url);
  }

  if (acceptedRelays.length === 0) {
    const firstReason = rejectedRelays[0]?.reason;
    throw new Error(
      firstReason
        ? `リレーへの送信に失敗しました（${firstReason}）`
        : 'どのリレーからも受理応答が得られませんでした。ネットワークをご確認ください。',
    );
  }

  const authorMap = new Map<string, string>();
  if (options.target) {
    authorMap.set(options.target.event.id, options.target.event.pubkey);
    if (options.target.rootEventId && options.target.rootPubkey) {
      authorMap.set(options.target.rootEventId, options.target.rootPubkey);
    }
  }
  const extracted = extractReferences(signedEvent, authorMap);
  const nowSec = Math.floor(Date.now() / 1000);

  const storedEvent: StoredEvent = {
    id: signedEvent.id.toLowerCase(),
    pubkey: signedEvent.pubkey.toLowerCase(),
    created_at: signedEvent.created_at,
    content: signedEvent.content,
    clean_len: computeCleanLength(signedEvent.content),
    lang: detectLanguage(signedEvent.content),
    is_isolated: extracted.edges.length === 0 ? 1 : 0,
    has_reply: extracted.hasReply ? 1 : 0,
    has_quote: extracted.hasQuote ? 1 : 0,
    relays: acceptedRelays,
    is_backfill: 0,
    ingested_at: nowSec,
  };

  return {
    signedEvent,
    storedEvent,
    storedEdges: extracted.edges,
    acceptedRelays,
    rejectedRelays,
    failedRelays,
  };
}
