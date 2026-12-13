import type { RawNostrEvent } from '../core/types';

export type RelayConnectionState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed' | 'error';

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

export interface RelayStatusSnapshot {
  url: string;
  state: RelayConnectionState;
  receivedCount: number;
  lastError: string | null;
  lastMessageAt: number | null;
}

const MIN_BACKOFF_MS = 2000;
const MAX_BACKOFF_MS = 60000;

export class RelayClient {
  readonly url: string;
  private ws: WebSocket | null = null;
  private state: RelayConnectionState = 'idle';
  private receivedCount = 0;
  private lastError: string | null = null;
  private lastMessageAt: number | null = null;
  private shouldReconnect = false;
  private reconnectDelay = MIN_BACKOFF_MS;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private subs = new Map<string, ActiveSub>();
  private openWaiters: Array<() => void> = [];
  private onStateChange?: (status: RelayStatusSnapshot) => void;

  constructor(url: string, onStateChange?: (status: RelayStatusSnapshot) => void) {
    this.url = url;
    this.onStateChange = onStateChange;
  }

  getStatus(): RelayStatusSnapshot {
    return {
      url: this.url,
      state: this.state,
      receivedCount: this.receivedCount,
      lastError: this.lastError,
      lastMessageAt: this.lastMessageAt,
    };
  }

  private emitState() {
    this.onStateChange?.(this.getStatus());
  }

  connect(): void {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.shouldReconnect = true;
    this.openSocket();
  }

  disconnect(): void {
    this.shouldReconnect = false;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.subs.clear();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.state = 'closed';
    this.emitState();
  }

  /** Force-recycle a silently stalled socket while keeping persistent subscriptions intact */
  forceReconnect(): void {
    if (!this.shouldReconnect) return;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const prev = this.ws;
    this.ws = null;
    if (prev) {
      prev.onclose = null;
      prev.onerror = null;
      prev.onmessage = null;
      try {
        prev.close();
      } catch {
        // ignore
      }
    }
    this.reconnectDelay = MIN_BACKOFF_MS;
    this.openSocket();
  }

  private openSocket(): void {
    this.state = this.reconnectDelay > MIN_BACKOFF_MS ? 'reconnecting' : 'connecting';
    this.emitState();

    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : 'WebSocket init error';
      this.state = 'error';
      this.emitState();
      this.scheduleReconnect();
      return;
    }

    this.ws = ws;

    ws.onopen = () => {
      this.state = 'open';
      this.lastError = null;
      this.reconnectDelay = MIN_BACKOFF_MS;
      this.emitState();

      // Flush waiters
      const waiters = this.openWaiters.splice(0, this.openWaiters.length);
      waiters.forEach((fn) => fn());

      // Re-send persistent subscriptions
      for (const sub of this.subs.values()) {
        if (!sub.oneShot) {
          this.sendRaw(['REQ', sub.id, sub.filter]);
        }
      }
    };

    ws.onmessage = (msg) => {
      this.lastMessageAt = Date.now();
      let payload: unknown;
      try {
        payload = JSON.parse(typeof msg.data === 'string' ? msg.data : '');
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
    };

    ws.onerror = () => {
      this.lastError = 'Connection error';
      this.state = 'error';
      this.emitState();
    };

    ws.onclose = () => {
      this.ws = null;
      if (this.shouldReconnect) {
        this.scheduleReconnect();
      } else {
        this.state = 'closed';
        this.emitState();
      }
    };
  }

  private scheduleReconnect(): void {
    if (!this.shouldReconnect || this.reconnectTimer !== null) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(MAX_BACKOFF_MS, this.reconnectDelay * 2);
    this.state = 'reconnecting';
    this.emitState();

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.shouldReconnect) {
        this.openSocket();
      }
    }, delay);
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

  waitUntilOpen(timeoutMs = 8000): Promise<boolean> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return Promise.resolve(true);
    }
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
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendRaw(['REQ', subId, filter]);
    }
  }

  closeSub(subId: string): void {
    this.subs.delete(subId);
    this.sendRaw(['CLOSE', subId]);
  }

  async fetchOnce(filter: NostrFilter, timeoutMs = 7000): Promise<RawNostrEvent[]> {
    const isOpen = await this.waitUntilOpen(Math.min(timeoutMs, 5000));
    if (!isOpen) return [];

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
}
