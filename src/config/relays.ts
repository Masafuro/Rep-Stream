export type RelayRegion = 'global' | 'jp';

export interface RelayConfig {
  url: string;
  label: string;
  region: RelayRegion;
  enabled: boolean;
  /** Default number of 500-event pages to fetch on initial bootstrap */
  initialPages: number;
  /** Number of pages to fetch when digging further back */
  digPages: number;
}

export const DEFAULT_RELAYS: RelayConfig[] = [
  {
    url: 'wss://nos.lol',
    label: 'nos.lol',
    region: 'global',
    enabled: true,
    initialPages: 2,
    digPages: 2,
  },
  {
    url: 'wss://relay.primal.net',
    label: 'primal.net',
    region: 'global',
    enabled: true,
    initialPages: 2,
    digPages: 2,
  },
  {
    url: 'wss://nostr.mom',
    label: 'nostr.mom',
    region: 'global',
    enabled: true,
    initialPages: 2,
    digPages: 2,
  },
  {
    url: 'wss://yabu.me',
    label: 'yabu.me (JP)',
    region: 'jp',
    enabled: true,
    initialPages: 3,
    digPages: 4,
  },
  {
    url: 'wss://r.kojira.io',
    label: 'r.kojira.io (JP)',
    region: 'jp',
    enabled: true,
    initialPages: 3,
    digPages: 4,
  },
];

export const RELAY_PAGE_LIMIT = 500;
export const RELAY_POLITE_DELAY_MS = 300;
