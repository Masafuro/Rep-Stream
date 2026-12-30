import WebSocket from 'ws';
import type { RawNostrEvent } from '../../src/core/types';

export type ServerRelayState = 'idle' | 'connecting' | 'open' | 'backoff' | 'closed';

export interface NostrFilter {
  ids?: string[];
  authors?: string[];
  kinds?: number[];
  '#e'?: string[];
  '#t'?: string[];
  search?: string;
  since?: number;
  until?: number;
  limit?: number;
}

interface ActiveSub {
  id: string;
  filter: NostrFilter;
  onEvent: (event: RawNostrEvent) => void;
  onEose?: () => void;
  oneShot: boolean;
}

export interface ServerRelaySnapshot {
  url: string;
  label: string;
  region: 'global' | 'jp';
  enabled: boolean;
  state: ServerRelayState;
  receivedCount: number;
  lastError: string | null;
  lastMessageAt: number | null;
  lastConnectedAt: number | null;
  stateChangedAt: number;
  nextReconnectAt: number | null;
  consecutiveErrors: number;
  reconnectCount: number;
}

export interface RelayConnectionOptions {
  url: string;
  label: string;
  region: 'global' | 'jp';
  enabled?: boolean;
  handshakeTimeoutMs?: number;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  stableResetMs?: number;
  jitterFactor?: number;
  onOpen?: (conn: RelayConnection) => void;
  logger?: (line: string) => void;
}

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_PING_INTERVAL_MS = 30_000;
const DEFAULT_PONG_TIMEOUT_MS = 15_000;
const DEFAULT_MIN_BACKOFF_MS = 2_000;
const DEFAULT_MAX_BACKOFF_MS = 60_000;
const DEFAULT_STABLE_RESET_MS = 30_000;
const DEFAULT_JITTER_FACTOR = 0.2;

/**
 * Server-side Nostr relay connection built on `ws` with a strict finite state machine:
 * - No terminal `error` state: all errors, closes, handshake timeouts, and pong timeouts
 *   converge into a single idempotent `scheduleReconnect()` path.
 * - Generation counter (`connGen`) discards late events from torn-down sockets.
 */
export class RelayConnection {
  readonly url: string;
  readonly label: string;
  readonly region: 'global' | 'jp';
  readonly enabled: boolean;

  private readonly handshakeTimeoutMs: number;
  private readonly pingIntervalMs: number;
  private readonly pongTimeoutMs: number;
  private readonly minBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly stableResetMs: number;
  private readonly jitterFactor: number;
  private readonly onOpenHook?: (conn: RelayConnection) => void;
  private readonly log: (line: string) => void;

  private ws: WebSocket | null = null;
  private connGen = 0;
  private state: ServerRelayState = 'idle';
  private receivedCount = 0;
  private lastError: string | null = null;
  private lastMessageAt: number | null = null;
  private lastConnectedAt: number | null = null;
  private stateChangedAt = Date.now();
  private nextReconnectAt: number | null = null;
  private consecutiveErrors = 0;
  private reconnectCount = 0;

  private shouldReconnect = false;
  private reconnectDelayMs: number;

  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;

  private subs = new Map<string, ActiveSub>();
  private openWaiters: Array<() => void> = [];

  constructor(options: RelayConnectionOptions) {
    this.url = options.url;
    this.label = options.label;
    this.region = options.region;
    this.enabled = options.enabled ?? true;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    this.pongTimeoutMs = options.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS;
    this.minBackoffMs = options.minBackoffMs ?? DEFAULT_MIN_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.stableResetMs = options.stableResetMs ?? DEFAULT_STABLE_RESET_MS;
    this.jitterFactor = options.jitterFactor ?? DEFAULT_JITTER_FACTOR;
    this.onOpenHook = options.onOpen;
    this.log = options.logger ?? ((line) => console.log(line));
    this.reconnectDelayMs = this.minBackoffMs;
  }

  getSnapshot(): ServerRelaySnapshot {
    return {
      url: this.url,
      label: this.label,
      region: this.region,
      enabled: this.enabled,
      state: this.state,
      receivedCount: this.receivedCount,
      lastError: this.lastError,
      lastMessageAt: this.lastMessageAt,
      lastConnectedAt: this.lastConnectedAt,
      stateChangedAt: this.stateChangedAt,
      nextReconnectAt: this.nextReconnectAt,
      consecutiveErrors: this.consecutiveErrors,
      reconnectCount: this.reconnectCount,
    };
  }

  isOpen(): boolean {
    return this.state === 'open' && this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  connect(): void {
    if (this.state === 'open' || this.state === 'connecting') return;
    this.shouldReconnect = true;
    this.openSocket();
  }

  disconnect(): void {
    this.shouldReconnect = false;
    this.clearReconnectTimer();
    this.teardownSocket();
    this.subs.clear();
    this.transition('closed', 'manual_disconnect');
  }

  /** Pause connection (e.g. during Layer 0 quarantine) while preserving persistent subscriptions */
  pause(reason = 'quarantined'): void {
    this.shouldReconnect = false;
    this.clearReconnectTimer();
    this.teardownSocket();
    this.transition('closed', reason);
  }

  /** Force immediate teardown and reconnect while keeping persistent subscriptions */
  forceReconnect(reason: string): void {
    if (!this.shouldReconnect) return;
    this.clearReconnectTimer();
    this.teardownSocket();
    this.reconnectDelayMs = this.minBackoffMs;
    this.reconnectCount += 1;
    this.lastError = reason;
    this.log(`[relay] ${this.label} force_reconnect reason=${reason}`);
    this.openSocket();
  }

  waitUntilOpen(timeoutMs = 8000): Promise<boolean> {
    if (this.isOpen()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const idx = this.openWaiters.indexOf(onOpen);
        if (idx >= 0) this.openWaiters.splice(idx, 1);
        resolve(false);
      }, timeoutMs);

      const onOpen = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this.openWaiters.push(onOpen);
    });
  }

  subscribe(subId: string, filter: NostrFilter, onEvent: (event: RawNostrEvent) => void): void {
    this.subs.set(subId, { id: subId, filter, onEvent, oneShot: false });
    if (this.isOpen()) {
      this.sendRaw(['REQ', subId, filter]);
    }
  }

  closeSub(subId: string): void {
    this.subs.delete(subId);
    if (this.isOpen()) {
      this.sendRaw(['CLOSE', subId]);
    }
  }

  async fetchOnce(filter: NostrFilter, timeoutMs = 7000): Promise<RawNostrEvent[]> {
    const opened = await this.waitUntilOpen(Math.min(timeoutMs, 5000));
    if (!opened) return [];

    const subId = `req_${Math.random().toString(36).slice(2, 10)}`;
    const results: RawNostrEvent[] = [];

    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.closeSub(subId);
        resolve(results);
      };

      const timer = setTimeout(finish, timeoutMs);

      this.subs.set(subId, {
        id: subId,
        filter,
        oneShot: true,
        onEvent: (ev) => {
          results.push(ev);
        },
        onEose: finish,
      });

      if (!this.sendRaw(['REQ', subId, filter])) {
        finish();
      }
    });
  }

  private transition(next: ServerRelayState, reason?: string, extra?: string): void {
    const prev = this.state;
    this.state = next;
    this.stateChangedAt = Date.now();
    if (next !== 'backoff') {
      this.nextReconnectAt = null;
    }
    if (prev !== next) {
      const parts = [`[relay] ${this.label} state=${prev}->${next}`];
      if (reason) parts.push(`reason=${reason}`);
      if (extra) parts.push(extra);
      this.log(parts.join(' '));
    }
  }

  private openSocket(): void {
    this.clearReconnectTimer();
    this.teardownSocket();

    const gen = ++this.connGen;
    this.transition('connecting');

    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url, {
        handshakeTimeout: this.handshakeTimeoutMs,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.handleFailure(gen, `init_error:${msg}`, true);
      return;
    }

    this.ws = ws;

    this.handshakeTimer = setTimeout(() => {
      if (this.connGen !== gen) return;
      this.handleFailure(gen, `handshake_timeout(${this.handshakeTimeoutMs}ms)`, true);
    }, this.handshakeTimeoutMs + 500);

    ws.on('open', () => {
      if (this.connGen !== gen) return;
      this.clearHandshakeTimer();

      const now = Date.now();
      this.lastConnectedAt = now;
      if (this.lastMessageAt === null) {
        this.lastMessageAt = now;
      }
      this.lastError = null;
      this.consecutiveErrors = 0;
      this.transition('open');

      // Reset backoff only after connection stays stable
      this.stableTimer = setTimeout(() => {
        if (this.connGen === gen && this.state === 'open') {
          this.reconnectDelayMs = this.minBackoffMs;
        }
      }, this.stableResetMs);

      // Start protocol-level ping/pong keepalive
      this.startPingLoop(gen);

      // Wake any waiters
      const waiters = this.openWaiters.splice(0, this.openWaiters.length);
      for (const fn of waiters) fn();

      // Re-send persistent subscriptions
      for (const sub of this.subs.values()) {
        if (!sub.oneShot) {
          this.sendRaw(['REQ', sub.id, sub.filter]);
        }
      }

      this.onOpenHook?.(this);
    });

    ws.on('message', (rawData) => {
      if (this.connGen !== gen) return;
      this.lastMessageAt = Date.now();
      this.clearPongTimer();

      const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        return;
      }
      if (!Array.isArray(payload) || payload.length < 2) return;

      const [type, subId, third] = payload;
      if (type === 'EVENT' && typeof subId === 'string' && third && typeof third === 'object') {
        this.receivedCount += 1;
        const sub = this.subs.get(subId);
        if (sub) {
          sub.onEvent(third as RawNostrEvent);
        }
      } else if (type === 'EOSE' && typeof subId === 'string') {
        const sub = this.subs.get(subId);
        if (sub) {
          sub.onEose?.();
          if (sub.oneShot) {
            this.closeSub(subId);
          }
        }
      }
    });

    ws.on('pong', () => {
      if (this.connGen !== gen) return;
      this.clearPongTimer();
    });

    ws.on('error', (err) => {
      if (this.connGen !== gen) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.handleFailure(gen, msg || 'ws_error', true);
    });

    ws.on('close', (code, reasonBuf) => {
      if (this.connGen !== gen) return;
      const reasonText = reasonBuf ? reasonBuf.toString('utf8').trim() : '';
      const summary = reasonText ? `close(${code}:${reasonText})` : `close(${code})`;
      const isAbnormal = code !== 1000 && code !== 1005;
      this.handleFailure(gen, summary, isAbnormal);
    });
  }

  private handleFailure(gen: number, reason: string, isError: boolean): void {
    if (this.connGen !== gen) return;
    this.teardownSocket();

    if (!this.shouldReconnect) {
      this.transition('closed', reason);
      return;
    }

    if (isError) {
      this.consecutiveErrors += 1;
      this.lastError = reason;
    }
    this.reconnectCount += 1;

    const baseDelay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.maxBackoffMs, this.reconnectDelayMs * 2);
    const jitter = 1 + (Math.random() * 2 - 1) * this.jitterFactor;
    const delayMs = Math.max(50, Math.round(baseDelay * jitter));

    this.nextReconnectAt = Date.now() + delayMs;
    this.transition('backoff', reason, `backoffMs=${delayMs} errors=${this.consecutiveErrors}`);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.shouldReconnect) {
        this.openSocket();
      }
    }, delayMs);
  }

  private startPingLoop(gen: number): void {
    this.clearPingTimers();
    if (this.pingIntervalMs <= 0) return;

    this.pingTimer = setInterval(() => {
      if (this.connGen !== gen || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      try {
        this.ws.ping();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.handleFailure(gen, `ping_error:${msg}`, true);
        return;
      }

      this.clearPongTimer();
      this.pongTimer = setTimeout(() => {
        if (this.connGen !== gen) return;
        this.handleFailure(gen, `pong_timeout(${this.pongTimeoutMs}ms)`, true);
      }, this.pongTimeoutMs);
    }, this.pingIntervalMs);
  }

  private teardownSocket(): void {
    this.connGen += 1;
    this.clearHandshakeTimer();
    this.clearPingTimers();
    this.clearStableTimer();

    const prev = this.ws;
    this.ws = null;
    if (prev) {
      prev.removeAllListeners();
      // Attach no-op error listener so terminating mid-handshake never emits unhandled 'error'
      prev.on('error', () => {});
      try {
        prev.terminate();
      } catch {
        // ignore
      }
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer !== null) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  private clearPongTimer(): void {
    if (this.pongTimer !== null) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  private clearPingTimers(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.clearPongTimer();
  }

  private clearStableTimer(): void {
    if (this.stableTimer !== null) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
  }

  private sendRaw(frame: unknown[]): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }
}
