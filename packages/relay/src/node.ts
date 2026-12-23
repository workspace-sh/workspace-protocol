// The plain-process adapter: the relay as an ordinary Node server, for a VPS
// or any always-on machine. Put TLS in front of it (a reverse proxy such as
// Caddy) for wss://.

import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket, type RawData } from 'ws';
import {
  CLOSE,
  DEFAULT_LIMITS,
  PAIRED,
  PING,
  PONG,
  PROTOCOL_VERSION,
  deadlineFor,
  checkHostProof,
  offKeyFrom,
  HOST_OFF_CONTEXT,
  addressKey,
  lobbyName,
  meetingFrom,
  meetingOf,
  newSide,
  onFrame,
  place,
  type Limits,
  type Side,
} from './core.ts';

export interface RelayServerOptions {
  port?: number;
  host?: string;
  limits?: Partial<Limits>;
  /** Meeting keys open at once, waiting or paired; more are refused with 503. */
  maxMeetings?: number;
  /** Bytes queued towards a slow device before the sender is paused. */
  highWaterBytes?: number;
  /** Connections open at once from one address; more are refused with 429. */
  maxPerAddress?: number;
  /**
   * Behind a reverse proxy, the header that carries the client's address
   * (e.g. 'x-forwarded-for'). Only set this when the proxy overwrites it;
   * otherwise a client can name any address it likes.
   */
  addressHeader?: string;
  /**
   * The hosted meetings turned off. Kept in memory when not given, so a restart forgets them until their
   * owners' devices say so again.
   */
  off?: { has(key: string): boolean; add(key: string): unknown };
}

export interface RelayServer {
  /** The base URL, e.g. ws://127.0.0.1:8787 */
  url: string;
  /** Meetings currently open, for tests and status. */
  meetings(): number;
  close(): Promise<void>;
}

interface Member {
  ws: WebSocket;
  side: Side;
  /** When this side last sent a heartbeat, or null if it never has. */
  pingedAt: number | null;
  timer: ReturnType<typeof setTimeout> | null;
}

/** New meetings one address may turn off in a minute. */
const OFF_PER_MINUTE = 30;
/** The most meetings this process keeps as turned off, beyond those it started with. */
const MAX_OFF = 100_000;

export async function startRelayServer(opts: RelayServerOptions = {}): Promise<RelayServer> {
  const limits: Limits = { ...DEFAULT_LIMITS, ...opts.limits };
  const maxMeetings = opts.maxMeetings ?? 10_000;
  const highWater = opts.highWaterBytes ?? 4 * 1024 * 1024;
  // Enough for a device serving a public form's link: FORM_CONNECTIONS and FORM_POOL, and its other connections.
  const maxPerAddress = opts.maxPerAddress ?? 128;
  const perAddress = new Map<string, number>();
  // Every connection under each key; a served key holds several meetings.
  const meetings = new Map<string, Member[]>();
  let fresh = 0;
  const off = opts.off ?? new Set<string>();
  // Turning off is kept for good, so how much of it one address may ask for, and how much is kept, are bounded.
  const offAsked = new Map<string, number[]>();
  let offKept = 0;
  const offTooMuch = (address: string, now: number): boolean => {
    for (const [a, times] of offAsked) if (times.at(-1)! <= now - 60_000) offAsked.delete(a);
    const times = (offAsked.get(address) ?? []).filter((t) => t > now - 60_000);
    if (times.length >= OFF_PER_MINUTE || offKept >= MAX_OFF) return true;
    offAsked.set(address, [...times, now]);
    return false;
  };
  /** Upgraded only to be closed with the reason, which a browser can read. */
  const closeWith = (req: IncomingMessage, socket: Duplex, head: Buffer, code: number, reason: string) =>
    wss.handleUpgrade(req, socket, head, (ws) => ws.close(code, reason));
  const addressOf = (req: IncomingMessage): string => {
    if (opts.addressHeader) {
      const raw = req.headers[opts.addressHeader.toLowerCase()];
      const first = (Array.isArray(raw) ? raw[0] : raw)?.split(',')[0]?.trim();
      if (first) return first;
    }
    return req.socket.remoteAddress ?? 'unknown';
  };
  // ws's own cap is a memory guard only; core's limit decides, so the close code is CLOSE.LIMIT.
  const wss = new WebSocketServer({ noServer: true, maxPayload: limits.maxFrameBytes * 2 + 1024 });

  const server: Server = createServer((req, res) => {
    if (req.url === '/' || req.url === '/health') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`workspace relay, protocol ${PROTOCOL_VERSION}\n`);
      return;
    }
    res.writeHead(404).end();
  });

  const refuse = (socket: Duplex, status: number, reason: string) => {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
  };

  const schedule = (m: Member) => {
    if (m.timer) clearTimeout(m.timer);
    const d = deadlineFor(m.side, limits, m.pingedAt);
    m.timer = setTimeout(() => m.ws.close(d.code, d.reason), Math.max(0, d.at - Date.now()));
    m.timer.unref?.();
  };

  const leave = (key: string, m: Member) => {
    if (m.timer) clearTimeout(m.timer);
    const list = meetings.get(key);
    if (!list?.includes(m)) return;
    // A meeting ends when either side leaves: the other is told and closed,
    // and its place is free again at once. Other meetings under a served key
    // go on.
    const meeting = meetingOf(m.side);
    const ending = list.filter((o) => meetingOf(o.side) === meeting);
    const rest = list.filter((o) => meetingOf(o.side) !== meeting);
    if (rest.length === 0) meetings.delete(key);
    else meetings.set(key, rest);
    for (const other of ending) {
      if (other === m) continue;
      if (other.timer) clearTimeout(other.timer);
      other.ws.close(CLOSE.PEER_LEFT, 'peer left');
    }
  };

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://relay');
    const turnOff = offKeyFrom(url.pathname);
    if (turnOff !== null) {
      if (!off.has(turnOff) && offTooMuch(addressKey(addressOf(req)), Date.now())) return refuse(socket, 429, 'Too Many Requests');
      void checkHostProof(url.searchParams, turnOff, Date.now(), undefined, HOST_OFF_CONTEXT).then((ok) => {
        if (!ok) return refuse(socket, 403, 'Forbidden');
        if (!off.has(turnOff)) offKept++;
        off.add(turnOff);
        closeWith(req, socket, head, CLOSE.OFF, 'turned off');
      });
      return;
    }
    const at = meetingFrom(url.pathname);
    if (!at) return refuse(socket, 404, 'Not Found');
    // Pairing and serving are apart, so each has its own list under a key; hosting, apart again.
    const key = at.role === 'pair' ? at.key : `served:${lobbyName(at)}`;
    const role = at.role;
    const address = addressOf(req);
    if ((perAddress.get(address) ?? 0) >= maxPerAddress) return refuse(socket, 429, 'Too Many Requests');
    if (at.hosted && off.has(at.key)) return closeWith(req, socket, head, CLOSE.OFF, 'turned off');
    if (at.hosted && at.role === 'serve') {
      // Proved before anything is kept for it: a host that can't sign for the meeting's key is turned away.
      void checkHostProof(url.searchParams, at.key, Date.now()).then((ok) => (ok ? accept() : refuse(socket, 403, 'Forbidden')));
      return;
    }
    accept();
    function accept(): void {
    const present = meetings.get(key)?.length ?? 0;
    if (present === 0 && meetings.size >= maxMeetings) return refuse(socket, 503, 'Service Unavailable');
    wss.handleUpgrade(req, socket, head, (ws) => {
      // Checked once upgraded, so a full meeting's reason reaches a browser
      // as a close code: it can't read the status of a refused upgrade.
      const list = meetings.get(key) ?? [];
      const present = list.map((m) => ({
        role: m.side.role ?? 'pair',
        meeting: meetingOf(m.side),
        paired: m.side.pairedAt !== null,
        joinedAt: m.side.joinedAt,
      }));
      const again = place(present, role, `m${fresh++}`, limits.maxWaiting);
      if (!again.ok) return ws.close(CLOSE.FULL, again.reason);

      perAddress.set(address, (perAddress.get(address) ?? 0) + 1);
      ws.once('close', () => {
        const n = (perAddress.get(address) ?? 1) - 1;
        if (n <= 0) perAddress.delete(address);
        else perAddress.set(address, n);
      });

      const now = Date.now();
      const me: Member = { ws, side: newSide(now, role, again.meeting), pingedAt: null, timer: null };
      list.push(me);
      meetings.set(key, list);

      if (again.pairs) {
        for (const m of list.filter((o) => meetingOf(o.side) === again.meeting)) {
          m.side = { ...m.side, pairedAt: now };
          m.ws.send(PAIRED);
          schedule(m);
        }
      } else {
        schedule(me);
      }

      ws.on('message', (data: RawData, isBinary: boolean) => {
        if (!isBinary && !Array.isArray(data) && (data as Buffer).byteLength === PING.length && data.toString() === PING) {
          me.pingedAt = Date.now();
          ws.send(PONG);
          schedule(me);
          return;
        }
        const peers = (meetings.get(key) ?? []).filter((o) => meetingOf(o.side) === meetingOf(me.side));
        const total = peers.reduce((n, m) => n + m.side.bytes, 0);
        const size = Array.isArray(data) ? data.reduce((n, b) => n + b.length, 0) : (data as Buffer).byteLength;
        const v = onFrame(me.side, { binary: isBinary, size }, total, limits);
        if (!v.forward) return ws.close(v.code, v.reason);
        me.side = v.side;
        for (const other of peers) {
          if (other === me) continue;
          // Backpressure: a fast sender is paused while a slow device's queue
          // is over the high-water mark, so the relay never holds much.
          other.ws.send(data, { binary: true }, () => {
            if (ws.isPaused && other.ws.bufferedAmount < highWater / 2) ws.resume();
          });
          if (other.ws.bufferedAmount > highWater && !ws.isPaused) ws.pause();
        }
      });
      ws.on('close', () => leave(key, me));
      ws.on('error', () => ws.terminate());
    });
    }
  });

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : opts.port;
  const host = opts.host && opts.host !== '0.0.0.0' ? opts.host : '127.0.0.1';

  return {
    url: `ws://${host}:${port}`,
    meetings: () => meetings.size,
    close: () =>
      new Promise<void>((resolve) => {
        for (const ws of wss.clients) ws.terminate();
        wss.close();
        server.close(() => resolve());
      }),
  };
}
