import { describe, expect, it } from 'vitest';
import { nprofileEncode, npubEncode } from 'nostr-tools/nip19';
import type { StoredProfile } from '../../core/types';
import {
  displayAuthorHandle,
  displayAuthorName,
  formatNip05,
  shortNpub,
  tokenizeNostrMentions,
} from '../format';

const pk1 = '1'.repeat(64);
const pk2 = '2'.repeat(64);

describe('Nostr display name, @handle, and NIP-27 mentions', () => {
  it('formats nip05 stripping leading _@ for root domain handles', () => {
    expect(formatNip05('_@arle.cc')).toBe('arle.cc');
    expect(formatNip05('masafuro@arle.cc')).toBe('masafuro@arle.cc');
    expect(formatNip05('   ')).toBeNull();
  });

  it('resolves primary name and secondary handle according to Nostr conventions', () => {
    // No profile -> primary is short npub, handle is null (no duplicate)
    expect(displayAuthorName(pk1)).toBe(shortNpub(pk1));
    expect(displayAuthorName(pk1).startsWith('npub1')).toBe(true);
    expect(displayAuthorHandle(pk1)).toBeNull();

    // display_name + distinct name -> primary display_name, secondary @name
    const profName: StoredProfile = {
      pubkey: pk1,
      display_name: 'まさふろ',
      name: 'masafuro',
      updated_at: 1000,
    };
    expect(displayAuthorName(pk1, profName)).toBe('まさふろ');
    expect(displayAuthorHandle(pk1, profName)).toBe('@masafuro');

    // With nip05 -> secondary prefers nip05
    const profNip05: StoredProfile = {
      ...profName,
      nip05: '_@arle.cc',
    };
    expect(displayAuthorHandle(pk1, profNip05)).toBe('arle.cc');

    // Only display_name -> secondary falls back to short npub for anti-impersonation
    const profOnlyDisplay: StoredProfile = {
      pubkey: pk1,
      display_name: 'Alice',
      updated_at: 1000,
    };
    expect(displayAuthorHandle(pk1, profOnlyDisplay)).toBe(shortNpub(pk1));
  });

  it('renders nostr:npub1 and nostr:nprofile1 mentions as @DisplayName', () => {
    const npub1 = npubEncode(pk1);
    const nprof2 = nprofileEncode({ pubkey: pk2, relays: ['wss://yabu.me'] });
    const profiles = new Map<string, StoredProfile>([
      [pk1, { pubkey: pk1, display_name: 'Alice', updated_at: 1000 }],
    ]);

    const segments = tokenizeNostrMentions(
      `Hello nostr:${npub1} and nostr:${nprof2}!`,
      profiles,
    );

    expect(segments).toEqual([
      { type: 'text', text: 'Hello ' },
      { type: 'mention', text: '@Alice', pubkey: pk1 },
      { type: 'text', text: ' and ' },
      { type: 'mention', text: `@${shortNpub(pk2)}`, pubkey: pk2 },
      { type: 'text', text: '!' },
    ]);
  });
});
