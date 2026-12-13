import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { RelayConnection } from '../relayConnection';
import { RelayPool } from '../relayPool';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(pred: () => boolean, timeoutMs = 4000, stepMs = 20): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await wait(stepMs);
  }
  return pred();
}

describe('RelayConnection FSM & RelayPool (v2 M1)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('recovers automatically from HTTP 502 handshake failure and opens once server is healthy', async () => {
    let failCount = 2;
    const server = http.createServer();
    const wss = new WebSocketServer({ noServer: true });

    server.on('upgrade', (req, socket, head) => {
      if (failCount > 0) {
        failCount -= 1;
        socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const logs: string[] = [];
    const conn = new RelayConnection({
      url: `ws://127.0.0.1:${port}`,
      label: 'test-502',
      region: 'global',
      minBackoffMs: 80,
      maxBackoffMs: 160,
      jitterFactor: 0,
      pingIntervalMs: 0,
      logger: (line) => logs.push(line),
    });

    cleanups.push(async () => {
      conn.disconnect();
      wss.close();
      await new Promise<void>((r) => server.close(() => r()));
    });

    conn.connect();
    const opened = await waitUntil(() => conn.isOpen(), 3000);
    expect(opened).toBe(true);
    const snap = conn.getSnapshot();
    expect(snap.state).toBe('open');
    expect(snap.reconnectCount).toBeGreaterThanOrEqual(2);
    expect(snap.lastError).toBeNull();
    expect(logs.some((l) => l.includes('state=connecting->backoff'))).toBe(true);
    expect(logs.some((l) => l.includes('state=connecting->open'))).toBe(true);
  });

  it('recovers from TCP RST during handshake and re-subscribes after post-open disconnect', async () => {
    let phase: 'rst_handshake' | 'open_then_drop' | 'healthy' = 'rst_handshake';
    const receivedFrames: unknown[][] = [];

    const server = http.createServer();
    const wss = new WebSocketServer({ noServer: true });

    wss.on('connection', (ws) => {
      ws.on('message', (data) => {
        const parsed = JSON.parse(data.toString('utf8')) as unknown[];
        receivedFrames.push(parsed);
      });
      if (phase === 'open_then_drop') {
        phase = 'healthy';
        setTimeout(() => ws.terminate(), 60);
      }
    });

    server.on('upgrade', (req, socket, head) => {
      if (phase === 'rst_handshake') {
        phase = 'open_then_drop';
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const conn = new RelayConnection({
      url: `ws://127.0.0.1:${port}`,
      label: 'test-rst',
      region: 'global',
      minBackoffMs: 80,
      maxBackoffMs: 160,
      jitterFactor: 0,
      pingIntervalMs: 0,
      logger: () => {},
    });

    cleanups.push(async () => {
      conn.disconnect();
      wss.close();
      await new Promise<void>((r) => server.close(() => r()));
    });

    conn.subscribe('live', { kinds: [1], since: 100 }, () => {});
    conn.connect();

    // Must recover from handshake RST, open, survive post-open terminate, open again, and re-send REQ
    const recoveredTwice = await waitUntil(
      () => conn.isOpen() && receivedFrames.filter((f) => f[0] === 'REQ' && f[1] === 'live').length >= 2,
      3500,
    );
    expect(recoveredTwice).toBe(true);
  });

  it('recovers when handshake hangs past handshakeTimeoutMs', async () => {
    let hangFirst = true;
    const heldSockets: import('node:stream').Duplex[] = [];
    const server = http.createServer();
    const wss = new WebSocketServer({ noServer: true });

    server.on('upgrade', (req, socket, head) => {
      if (hangFirst) {
        hangFirst = false;
        heldSockets.push(socket);
        // Never reply to HTTP upgrade
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const conn = new RelayConnection({
      url: `ws://127.0.0.1:${port}`,
      label: 'test-hang',
      region: 'jp',
      handshakeTimeoutMs: 150,
      minBackoffMs: 60,
      maxBackoffMs: 120,
      jitterFactor: 0,
      pingIntervalMs: 0,
      logger: () => {},
    });

    cleanups.push(async () => {
      conn.disconnect();
      for (const s of heldSockets) s.destroy();
      wss.close();
      await new Promise<void>((r) => server.close(() => r()));
    });

    conn.connect();
    const opened = await waitUntil(() => conn.isOpen(), 3000);
    expect(opened).toBe(true);
    expect(conn.getSnapshot().reconnectCount).toBeGreaterThanOrEqual(1);
  });

  it('RelayPool watchdog recycles silent open sockets and reports accurate 3-state health', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss.once('listening', r));
    const addr = wss.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const pool = new RelayPool({
      relays: [
        {
          url: `ws://127.0.0.1:${port}`,
          label: 'live-relay',
          region: 'global',
          enabled: true,
          initialPages: 0,
          digPages: 0,
        },
        {
          url: 'ws://127.0.0.1:1',
          label: 'dead-relay',
          region: 'jp',
          enabled: true,
          initialPages: 0,
          digPages: 0,
        },
      ],
      watchdogIntervalMs: 0,
      silentTimeoutGlobalMs: 100,
      connectionDefaults: {
        minBackoffMs: 500,
        maxBackoffMs: 1000,
        pingIntervalMs: 0,
      },
      logger: () => {},
    });

    cleanups.push(() => {
      pool.stop();
      wss.close();
    });

    pool.start();
    const oneOpen = await waitUntil(() => pool.getOpenConnections().length === 1, 2000);
    expect(oneOpen).toBe(true);

    // 1 of 2 relays open -> degraded
    expect(pool.computeHealth(10, 5)).toBe('degraded');

    // Simulate silence exceeding silentTimeoutGlobalMs -> watchdog must forceReconnect
    await wait(140);
    const recycled = pool.runWatchdog();
    expect(recycled).toEqual([`ws://127.0.0.1:${port}`]);

    // After stopping pool, 0 open -> down
    pool.stop();
    expect(pool.computeHealth(10, 5)).toBe('down');
  });
});
