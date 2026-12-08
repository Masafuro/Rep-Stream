import { describe, expect, it } from 'vitest';
import { parseNip65WriteRelays } from '../metadata';
import { prepareNostrConnectSession } from '../nip46';
import { bytesToHex, hexToBytes } from '../storage';

describe('Nostr auth modules (M3.1)', () => {
  it('parses NIP-65 kind:10002 write relays accurately', () => {
    const tags: string[][] = [
      ['r', 'wss://yabu.me/'],
      ['r', 'wss://nos.lol', 'write'],
      ['r', 'wss://read-only.example.com', 'read'],
      ['r', 'http://insecure.example.com', 'write'],
      ['p', 'deadbeef'],
      ['r', 'wss://yabu.me'],
    ];

    expect(parseNip65WriteRelays(tags)).toEqual(['wss://yabu.me', 'wss://nos.lol']);
  });

  it('round-trips client session key bytes <-> hex cleanly', () => {
    const original = new Uint8Array([0, 1, 15, 16, 127, 128, 254, 255]);
    const hex = bytesToHex(original);
    expect(hex).toBe('00010f107f80feff');
    expect(Array.from(hexToBytes(hex))).toEqual(Array.from(original));
  });

  it('generates a valid nostrconnect:// URI and local QR DataURL without external calls', async () => {
    const session = await prepareNostrConnectSession();
    expect(session.uri.startsWith('nostrconnect://')).toBe(true);
    const parsed = new URL(session.uri);
    expect(parsed.searchParams.get('name')).toBe('RepStream');
    expect(parsed.searchParams.get('perms')).toBe('sign_event:1');
    expect(parsed.searchParams.get('secret')?.length).toBe(32);
    expect(parsed.searchParams.getAll('relay').length).toBeGreaterThanOrEqual(2);
    expect(session.qrDataUrl.startsWith('data:image/png;base64,')).toBe(true);
  });
});
