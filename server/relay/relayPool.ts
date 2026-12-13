import type { RelayConfig } from '../../src/config/relays';
import {
  RelayConnection,
  type RelayConnectionOptions,
  type ServerRelaySnapshot,
} from './relayConnection';

export type ServiceHealth = 'healthy' | 'degraded' | 'down';

export interface RelayPoolOptions {
  relays: RelayConfig[];
  watchdogIntervalMs?: number;
  silentTimeoutGlobalMs?: number;
  silentTimeoutJpMs?: number;
  connectingStuckMs?: number;
  backoffOverdueMs?: number;
  connectionDefaults?: Partial<
    Omit<RelayConnectionOptions, 'url' | 'label' | 'region' | 'enabled'>
  >;
  logger?: (line: string) => void;
}

const DEFAULT_WATCHDOG_INTERVAL_MS = 60_000;
const DEFAULT_SILENT_GLOBAL_MS = 5 * 60_000;
const DEFAULT_SILENT_JP_MS = 15 * 60_000;
const DEFAULT_CONNECTING_STUCK_MS = 30_000;
const DEFAULT_BACKOFF_OVERDUE_MS = 30_000;

/**
 * Manages the set of server-side RelayConnection instances and runs an
 * all-states watchdog so no relay can ever stall permanently in any state.
 */
export class RelayPool {
  private readonly configs: RelayConfig[];
  private readonly connections = new Map<string, RelayConnection>();
  private readonly watchdogIntervalMs: number;
  private readonly silentTimeoutGlobalMs: number;
  private readonly silentTimeoutJpMs: number;
  private readonly connectingStuckMs: number;
  private readonly backoffOverdueMs: number;
  private readonly connectionDefaults: Partial<
    Omit<RelayConnectionOptions, 'url' | 'label' | 'region' | 'enabled'>
  >;
  private readonly log: (line: string) => void;

  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(options: RelayPoolOptions) {
    this.configs = options.relays.map((r) => ({ ...r }));
    this.watchdogIntervalMs = options.watchdogIntervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS;
    this.silentTimeoutGlobalMs = options.silentTimeoutGlobalMs ?? DEFAULT_SILENT_GLOBAL_MS;
    this.silentTimeoutJpMs = options.silentTimeoutJpMs ?? DEFAULT_SILENT_JP_MS;
    this.connectingStuckMs = options.connectingStuckMs ?? DEFAULT_CONNECTING_STUCK_MS;
    this.backoffOverdueMs = options.backoffOverdueMs ?? DEFAULT_BACKOFF_OVERDUE_MS;
    this.connectionDefaults = options.connectionDefaults ?? {};
    this.log = options.logger ?? ((line) => console.log(line));
  }

  start(): void {
    if (this.running) return;
    this.running = true;

    for (const cfg of this.configs) {
      if (!cfg.enabled) continue;
      const conn = new RelayConnection({
        ...this.connectionDefaults,
        url: cfg.url,
        label: cfg.label,
        region: cfg.region,
        enabled: cfg.enabled,
        logger: this.log,
      });
      this.connections.set(cfg.url, conn);
      conn.connect();
    }

    if (this.watchdogIntervalMs > 0) {
      this.watchdogTimer = setInterval(() => {
        this.runWatchdog();
      }, this.watchdogIntervalMs);
    }
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;

    if (this.watchdogTimer !== null) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }

    for (const conn of this.connections.values()) {
      conn.disconnect();
    }
    this.connections.clear();
  }

  getConnection(url: string): RelayConnection | undefined {
    return this.connections.get(url);
  }

  getAllConnections(): RelayConnection[] {
    return Array.from(this.connections.values());
  }

  getOpenConnections(): RelayConnection[] {
    return Array.from(this.connections.values()).filter((c) => c.isOpen());
  }

  getEnabledCount(): number {
    return this.configs.filter((c) => c.enabled).length;
  }

  getSnapshots(): ServerRelaySnapshot[] {
    const now = Date.now();
    return this.configs.map((cfg) => {
      const conn = this.connections.get(cfg.url);
      if (conn) return conn.getSnapshot();
      return {
        url: cfg.url,
        label: cfg.label,
        region: cfg.region,
        enabled: cfg.enabled,
        state: 'idle',
        receivedCount: 0,
        lastError: null,
        lastMessageAt: null,
        lastConnectedAt: null,
        stateChangedAt: now,
        nextReconnectAt: null,
        consecutiveErrors: 0,
        reconnectCount: 0,
      };
    });
  }

  /**
   * Compute 3-state service health from relay connectivity and recent ingest activity.
   */
  computeHealth(uptimeSec: number, recent30mReceived: number): ServiceHealth {
    const enabledCount = this.getEnabledCount();
    if (enabledCount === 0) return 'healthy';

    const openCount = this.getOpenConnections().length;
    if (openCount === 0) return 'down';
    if (openCount < enabledCount) return 'degraded';
    if (uptimeSec >= 300 && recent30mReceived === 0) return 'degraded';
    return 'healthy';
  }

  /**
   * Inspect EVERY enabled relay regardless of current state so no socket can remain stuck.
   */
  runWatchdog(nowMs = Date.now()): string[] {
    if (!this.running) return [];
    const recycled: string[] = [];

    for (const cfg of this.configs) {
      if (!cfg.enabled) continue;
      const conn = this.connections.get(cfg.url);
      if (!conn) continue;

      const snap = conn.getSnapshot();
      if (snap.state === 'open') {
        const baseline = snap.lastMessageAt ?? snap.lastConnectedAt ?? snap.stateChangedAt;
        const limitMs =
          cfg.region === 'jp' ? this.silentTimeoutJpMs : this.silentTimeoutGlobalMs;
        if (nowMs - baseline > limitMs) {
          const silentSec = Math.round((nowMs - baseline) / 1000);
          conn.forceReconnect(`silent_timeout(${silentSec}s)`);
          recycled.push(cfg.url);
        }
      } else if (snap.state === 'connecting') {
        if (nowMs - snap.stateChangedAt > this.connectingStuckMs) {
          const stuckSec = Math.round((nowMs - snap.stateChangedAt) / 1000);
          conn.forceReconnect(`connecting_stuck(${stuckSec}s)`);
          recycled.push(cfg.url);
        }
      } else if (snap.state === 'backoff') {
        if (snap.nextReconnectAt !== null && nowMs - snap.nextReconnectAt > this.backoffOverdueMs) {
          conn.forceReconnect('backoff_overdue');
          recycled.push(cfg.url);
        }
      }
    }

    return recycled;
  }
}
