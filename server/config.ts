import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_RELAYS, type RelayConfig } from '../src/config/relays';
import { DEFAULT_RETENTION_DAYS } from '../src/core/sanitize';

export interface ServerConfig {
  port: number;
  host: string;
  dataDir: string;
  dbPath: string;
  relaysConfigPath: string;
  staticDir: string;
  retentionDays: number;
  isolatedRingSize: number;
  relays: RelayConfig[];
}

function parsePositiveInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    return fallback;
  }
  return parsed;
}

function loadRelays(configPath: string): RelayConfig[] {
  try {
    const raw = fs.readFileSync(configPath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed
        .filter(
          (item): item is RelayConfig =>
            Boolean(item) &&
            typeof item.url === 'string' &&
            item.url.startsWith('wss://') &&
            typeof item.label === 'string' &&
            (item.region === 'global' || item.region === 'jp'),
        )
        .map((item) => ({
          url: item.url,
          label: item.label,
          region: item.region,
          enabled: item.enabled !== false,
          initialPages:
            typeof item.initialPages === 'number' && item.initialPages >= 0
              ? Math.min(item.initialPages, 20)
              : 2,
          digPages:
            typeof item.digPages === 'number' && item.digPages >= 0
              ? Math.min(item.digPages, 20)
              : 2,
        }));
    }
  } catch (err) {
    console.warn(`[config] Failed to read relays config, falling back to defaults:`, err);
  }
  return DEFAULT_RELAYS;
}

export function loadServerConfig(): ServerConfig {
  const cwd = process.cwd();
  const dataDir = process.env.DATA_DIR
    ? path.resolve(process.env.DATA_DIR)
    : path.resolve(cwd, 'data');
  const relaysConfigPath = process.env.RELAYS_CONFIG
    ? path.resolve(process.env.RELAYS_CONFIG)
    : path.resolve(cwd, 'config/relays.json');
  const staticDir = process.env.STATIC_DIR
    ? path.resolve(process.env.STATIC_DIR)
    : path.resolve(cwd, 'dist');

  return {
    port: parsePositiveInt(process.env.PORT, 3000, 1, 65535),
    host: process.env.HOST || '0.0.0.0',
    dataDir,
    dbPath: path.join(dataDir, 'repstream.db'),
    relaysConfigPath,
    staticDir,
    retentionDays: parsePositiveInt(process.env.RETENTION_DAYS, DEFAULT_RETENTION_DAYS, 1, 90),
    isolatedRingSize: parsePositiveInt(process.env.ISOLATED_RING_SIZE, 30_000, 1_000, 200_000),
    relays: loadRelays(relaysConfigPath),
  };
}
