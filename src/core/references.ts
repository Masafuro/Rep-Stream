import type { EdgeType, RawNostrEvent, StoredEdge, StoredHashtag } from './types';

const HEX64_REGEX = /^[0-9a-f]{64}$/i;
const NOSTR_BECH32_REGEX = /nostr:((?:note|nevent)1[023456789acdefghjklmnpqrstuvwxyz]+)/gi;
const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

export function isHex64(value: unknown): value is string {
  return typeof value === 'string' && HEX64_REGEX.test(value);
}

/**
 * Minimal pure-TS Bech32 decoder (5-bit words -> bytes) for NIP-19 note1/nevent1.
 * Avoids external crypto dependencies in src/core/.
 */
function decodeBech32Payload(bech: string): { hrp: string; bytes: Uint8Array } | null {
  const lower = bech.toLowerCase();
  const sep = lower.lastIndexOf('1');
  if (sep < 1 || sep + 7 > lower.length) return null;

  const hrp = lower.slice(0, sep);
  const dataPart = lower.slice(sep + 1, lower.length - 6); // drop 6-char checksum
  const words: number[] = [];
  for (let i = 0; i < dataPart.length; i++) {
    const idx = BECH32_CHARSET.indexOf(dataPart[i]);
    if (idx === -1) return null;
    words.push(idx);
  }

  // Convert 5-bit groups to 8-bit bytes
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  for (const w of words) {
    acc = (acc << 5) | w;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  return { hrp, bytes: new Uint8Array(out) };
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export interface DecodedNostrRef {
  eventId: string;
  authorPubkey: string | null;
}

export function decodeNip19EventRef(bech: string): DecodedNostrRef | null {
  const decoded = decodeBech32Payload(bech);
  if (!decoded) return null;

  if (decoded.hrp === 'note') {
    if (decoded.bytes.length < 32) return null;
    return {
      eventId: bytesToHex(decoded.bytes.subarray(0, 32)),
      authorPubkey: null,
    };
  }

  if (decoded.hrp === 'nevent') {
    let offset = 0;
    let eventId: string | null = null;
    let authorPubkey: string | null = null;
    const b = decoded.bytes;
    while (offset + 2 <= b.length) {
      const t = b[offset];
      const l = b[offset + 1];
      offset += 2;
      if (offset + l > b.length) break;
      if (t === 0 && l === 32) {
        eventId = bytesToHex(b.subarray(offset, offset + 32));
      } else if (t === 2 && l === 32) {
        authorPubkey = bytesToHex(b.subarray(offset, offset + 32));
      }
      offset += l;
    }
    if (eventId) {
      return { eventId, authorPubkey };
    }
  }

  return null;
}

export interface ExtractedReferences {
  edges: StoredEdge[];
  hashtags: StoredHashtag[];
  hasReply: boolean;
  hasQuote: boolean;
}

/**
 * Extract NIP-10 (e), NIP-18 (q), NIP-27 (nostr:note1/nevent1), and hashtag (t) data.
 */
export function extractReferences(
  event: RawNostrEvent,
  knownEventAuthors?: Map<string, string>,
): ExtractedReferences {
  const edgeMap = new Map<string, StoredEdge>();
  const hashtagMap = new Map<string, StoredHashtag>();

  const addEdge = (dstId: string, edgeType: EdgeType, hintPubkey: string | null) => {
    const normalizedDstId = dstId.toLowerCase();
    if (normalizedDstId === event.id.toLowerCase()) return;

    const resolvedPubkey =
      (hintPubkey && isHex64(hintPubkey) ? hintPubkey.toLowerCase() : null) ??
      knownEventAuthors?.get(normalizedDstId) ??
      null;

    const key = `${event.id}:${normalizedDstId}:${edgeType}`;
    const existing = edgeMap.get(key);
    if (!existing) {
      edgeMap.set(key, {
        key,
        src_event_id: event.id,
        dst_event_id: normalizedDstId,
        src_pubkey: event.pubkey,
        dst_pubkey: resolvedPubkey,
        edge_type: edgeType,
        created_at: event.created_at,
      });
    } else if (!existing.dst_pubkey && resolvedPubkey) {
      existing.dst_pubkey = resolvedPubkey;
    }
  };

  // Collect e-tags, q-tags, and t-tags
  const eTags: string[][] = [];
  const pTagPubkeys: string[] = [];

  for (const tag of event.tags) {
    if (!Array.isArray(tag) || tag.length < 2) continue;
    const tagName = tag[0];

    if (tagName === 'e' && isHex64(tag[1])) {
      eTags.push(tag);
    } else if (tagName === 'q' && isHex64(tag[1])) {
      // NIP-18: ["q", <event-id>, <relay-url>, <pubkey>]
      const hint = isHex64(tag[3]) ? tag[3] : isHex64(tag[2]) ? tag[2] : null;
      addEdge(tag[1], 'quote', hint);
    } else if (tagName === 'p' && isHex64(tag[1])) {
      pTagPubkeys.push(tag[1].toLowerCase());
    } else if (tagName === 't' && typeof tag[1] === 'string') {
      const normalizedTag = tag[1].trim().toLowerCase().replace(/^#/, '');
      if (normalizedTag) {
        const key = `${event.id}:${normalizedTag}`;
        if (!hashtagMap.has(key)) {
          hashtagMap.set(key, {
            key,
            event_id: event.id,
            tag: normalizedTag,
            created_at: event.created_at,
          });
        }
      }
    }
  }

  // NIP-10 e-tag interpretation (marked vs positional)
  const hasExplicitMarker = eTags.some(
    (t) => t[3] === 'root' || t[3] === 'reply' || t[3] === 'mention',
  );

  if (hasExplicitMarker) {
    for (const t of eTags) {
      const marker = t[3];
      const hint = isHex64(t[4]) ? t[4] : null;
      if (marker === 'root') {
        addEdge(t[1], 'root', hint);
      } else if (marker === 'reply') {
        addEdge(t[1], 'reply', hint);
      } else if (marker === 'mention') {
        addEdge(t[1], 'quote', hint);
      }
    }
  } else if (eTags.length === 1) {
    const t = eTags[0];
    const hint = isHex64(t[4]) ? t[4] : pTagPubkeys.length === 1 ? pTagPubkeys[0] : null;
    addEdge(t[1], 'reply', hint);
  } else if (eTags.length >= 2) {
    const first = eTags[0];
    const last = eTags[eTags.length - 1];
    addEdge(first[1], 'root', isHex64(first[4]) ? first[4] : null);
    addEdge(last[1], 'reply', isHex64(last[4]) ? last[4] : null);
  }

  // NIP-27 inline nostr:note1 / nostr:nevent1 references (auxiliary quote extraction)
  NOSTR_BECH32_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NOSTR_BECH32_REGEX.exec(event.content)) !== null) {
    const ref = decodeNip19EventRef(match[1]);
    if (ref && isHex64(ref.eventId)) {
      addEdge(ref.eventId, 'quote', ref.authorPubkey);
    }
  }

  const edges = Array.from(edgeMap.values());
  const hasReply = edges.some((e) => e.edge_type === 'reply' || e.edge_type === 'root');
  const hasQuote = edges.some((e) => e.edge_type === 'quote');

  return {
    edges,
    hashtags: Array.from(hashtagMap.values()),
    hasReply,
    hasQuote,
  };
}
