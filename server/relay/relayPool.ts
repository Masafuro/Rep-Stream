import type { RelayConfig } from '../../src/config/relays';
import {
  RelayConnection,
  type RelayConnectionOptions,
  type ServerRelaySnapshot,
} from './relayConnection';
import {
  RelayEcology,
  type RelayEcologyOptions,
  type RelayEcologySnapshot,
  type RelaySampleKind,
} from './relayEcology';

export type ServiceHealth = 'healthy' | 'degraded' | 'down';

export type ServerRelayWithEcologySnapshot = ServerRelaySnapshot & RelayEcologySnapshot;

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
  ecologyOptions?: RelayEcologyOptions;
  logger?: (line: string) => void;
}

const DEFAULT_WATCHDOG_INTERVAL_MS = 60_000;
const DEFAULT_SILENT_GLOBAL_MS = 5 * 60_000;
const DEFAULT_SILENT_JP_MS = 15 * 60_000;
const DEFAULT_CONNECTING_STUCK_MS = 30_000;
const DEFAULT_BACKOFF_OVERDUE_MS = 30_000;

/**
 * Manages server-side RelayConnection instances, runs the all-states watchdog,
 * and drives Layer 0 RelayEcology (automatic quarantine & probation re-testing).
 */
export class RelayPool {
  private readonly configs: RelayConfig[];
  private readonly connections = new Map<string, RelayConnection>();
  private readonly ecology: RelayEcology;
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
    this.ecology = new RelayEcology(this.configs, {
      ...options.ecologyOptions,
      logger: this.log,
    });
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

  recordEcologySample(url: string, kind: RelaySampleKind, nowMs = Date.now()): void {
    this.ecology.recordSample(url, kind, nowMs);
  }

  getEcology(): RelayEcology {
    return this.ecology;
  }

  getConnection(url: string): RelayConnection | undefined {
    return this.connections.get(url);
  }

  getAllConnections(): RelayConnection[] {
    return Array.from(this.connections.values());
  }

  getOpenConnections(): RelayConnection[] {
    return Array.from(this.connections.values()).filter(
      (c) => c.isOpen() && this.ecology.getState(c.url) !== 'quarantined',
    );
  }

  getEnabledCount(): number {
    return this.configs.filter((c) => c.enabled).length;
  }

  getActiveRelayCount(): number {
    return this.configs.filter(
      (c) => c.enabled && this.ecology.getState(c.url) !== 'quarantined',
    ).length;
  }

  getSnapshots(nowMs = Date.now()): ServerRelayWithEcologySnapshot[] {
    return this.configs.map((cfg) => {
      const conn = this.connections.get(cfg.url);
      const eco = this.ecology.getSnapshot(cfg.url, nowMs);
      if (conn) {
        return { ...conn.getSnapshot(), ...eco };
      }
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
        stateChangedAt: nowMs,
        nextReconnectAt: null,
        consecutiveErrors: 0,
        reconnectCount: 0,
        ...eco,
      };
    });
  }

  /**
   * Compute 3-state service health from non-quarantined (active/probation) relays.
   * Intentionally quarantined noisy relays do NOT degrade overall service health.
   */
  computeHealth(uptimeSec: number, recent30mReceived: number): ServiceHealth {
    const activeTotal = this.getActiveRelayCount();
    if (activeTotal === 0) return 'healthy';

    const openCount = this.getOpenConnections().length;
    if (openCount === 0) return 'down';
    if (openCount < activeTotal) return 'degraded';
    if (uptimeSec >= 300 && recent30mReceived === 0) return 'degraded';
    return 'healthy';
  }

  /**
   * Evaluate Layer 0 ecology transitions AND run the all-states connection watchdog.
   */
  runWatchdog(nowMs = Date.now()): string[] {
    if (!this.running) return [];

    // 1. Evaluate Layer 0 relay natural selection
    const transitions = this.ecology.evaluate(nowMs);
    for (const tr of transitions) {
      const conn = this.connections.get(tr.url);
      if (!conn) continue;
      if (tr.action === 'pause') {
        conn.pause(`ecology:${tr.reason}`);
      } else if (tr.action === 'resume') {
        conn.connect();
      }
    }

    // 2. Inspect all non-quarantined relays for stalls/hangs
    const recycled: string[] = [];
    for (const cfg of this.configs) {
      if (!cfg.enabled) continue;
      if (this.ecology.getState(cfg.url) === 'quarantined') continue;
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
