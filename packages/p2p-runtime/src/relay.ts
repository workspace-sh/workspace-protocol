// The relay client: a fallback for two devices that cannot reach each other
// directly, such as a phone behind a carrier's NAT and a desktop behind a
// router that defeats hole-punching.
//
// Both devices open a WebSocket to a blind relay (workspace-sh/
// workspace-protocol, packages/relay) under the same meeting key. The relay
// pairs them and passes bytes it cannot read: the devices run the same Noise
// handshake over the pipe as over a direct connection, and the connection
// then goes through the same gate. The relay is told nothing but the key.
//
// The meeting key comes from a Diffie-Hellman exchange between the two
// devices' identity keys, so only those two can compute it: nobody else can
// take the meeting's place first. It changes every hour, so the relay cannot
// link one hour's meetings to the next by key alone (it still sees addresses).

import b4a from 'b4a';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- no types
import sodium from 'sodium-universal';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- no types
import NoiseSecretStream from '@hyperswarm/secret-stream';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- no types
import { Duplex } from 'streamx';

/** The relay's wire protocol version this client speaks. */
export const RELAY_PROTOCOL = 1;
/** How often a device sends the relay a heartbeat; the relay lets a silent one go. */
export const RELAY_HEARTBEAT_MS = 20_000;
/** A relay that has answered no heartbeat for this long is taken to be gone. */
export const RELAY_SILENCE_MS = 45_000;
/** How long one meeting key lasts. */
export const MEETING_EPOCH_MS = 60 * 60 * 1000;
const CONTEXT = b4a.from('workspace-relay/meeting-key/v1');

export interface KeyPair {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

/** The smallest WebSocket this client needs; the global one in Node and browsers fits. */
export interface RelaySocket {
  binaryType: string;
  readonly readyState: number;
  bufferedAmount?: number;
  send(data: Uint8Array | string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export type RelaySocketFactory = (url: string) => RelaySocket;

function compare(a: Uint8Array, b: Uint8Array): number {
  return b4a.compare(b4a.from(a), b4a.from(b));
}

/**
 * The meeting key two devices use at `now`, hex: the same on both sides, and
 * computable by nobody else.
 */
export function meetingKey(mine: KeyPair, theirs: Uint8Array, now = Date.now()): string {
  const myCurve = b4a.alloc(32);
  const theirCurve = b4a.alloc(32);
  const shared = b4a.alloc(32);
  sodium.crypto_sign_ed25519_sk_to_curve25519(myCurve, b4a.from(mine.secretKey));
  sodium.crypto_sign_ed25519_pk_to_curve25519(theirCurve, b4a.from(theirs));
  sodium.crypto_scalarmult(shared, myCurve, theirCurve);
  const [lo, hi] = compare(mine.publicKey, theirs) < 0 ? [mine.publicKey, theirs] : [theirs, mine.publicKey];
  const epoch = b4a.alloc(8);
  new DataView(epoch.buffer, epoch.byteOffset, 8).setBigUint64(0, BigInt(Math.floor(now / MEETING_EPOCH_MS)));
  const out = b4a.alloc(32);
  sodium.crypto_generichash(out, b4a.concat([CONTEXT, epoch, b4a.from(lo), b4a.from(hi)]), shared);
  sodium.sodium_memzero(myCurve);
  sodium.sodium_memzero(shared);
  return b4a.toString(out, 'hex');
}

/**
 * Keeps a heartbeat on a relay socket from the moment it opens: a `ping`
 * every RELAY_HEARTBEAT_MS, so the relay lets this device go within seconds
 * of it losing its network, and the socket closed here when the relay has
 * answered none for RELAY_SILENCE_MS, so this device notices a dead path as
 * quickly and looks for the other device again. Returns the function that
 * records an answer; the heartbeat stops when the socket closes.
 */
interface Heartbeat {
  pong(): void;
  stop(): void;
  /** What happens when the relay has stopped answering; the socket is closed first. */
  onDead: () => void;
}

function heartbeat(ws: RelaySocket, opts: { intervalMs?: number; silenceMs?: number } = {}): Heartbeat {
  const interval = opts.intervalMs ?? RELAY_HEARTBEAT_MS;
  const silence = opts.silenceMs ?? RELAY_SILENCE_MS;
  let heard = Date.now();
  const beat = () => {
    if (ws.readyState !== 1) return;
    if (Date.now() - heard > silence) {
      stop();
      try {
        ws.close(1000);
      } catch {
        /* already closed */
      }
      self.onDead();
      return;
    }
    try {
      ws.send('ping');
    } catch {
      /* closing */
    }
  };
  const timer = setInterval(beat, Math.min(interval, silence / 2));
  if (typeof (timer as { unref?: () => void }).unref === 'function') (timer as { unref: () => void }).unref();
  const stop = () => clearInterval(timer);
  const self: Heartbeat = {
    pong: () => {
      heard = Date.now();
    },
    stop,
    onDead: () => {},
  };
  return self;
}

/** A byte stream over a paired WebSocket, for NoiseSecretStream to run over. */
class SocketStream extends Duplex {
  private readonly ws: RelaySocket;
  private received = 0;
  constructor(ws: RelaySocket, beat: Heartbeat, maxBytes = Infinity) {
    super();
    this.ws = ws;
    // A relay that stopped answering is a path that has gone: end the
    // connection now, so the devices look for each other again.
    beat.onDead = () => this.destroy(new Error('relay stopped answering'));
    ws.onmessage = (ev) => {
      // After `paired` the relay sends only binary frames, and its answers to heartbeats.
      if (ev.data === 'pong') return beat.pong();
      if (typeof ev.data === 'string') return this.destroy(new Error('relay sent text after pairing'));
      beat.pong();
      const bytes = b4a.from(ev.data as ArrayBuffer);
      this.received += bytes.length;
      if (this.received > maxBytes) return this.destroy(new Error('the other device sent more than this connection takes'));
      this.push(bytes);
    };
    // The relay closed the socket: the other device left, the relay ended the
    // meeting, or the path went. Nothing more can cross it either way, so the
    // connection ends, rather than waiting on a write side nobody will close.
    ws.onclose = () => {
      beat.stop();
      this.destroy();
    };
    ws.onerror = () => this.destroy(new Error('relay socket failed'));
  }
  override _write(data: unknown, cb: (err: Error | null) => void): void {
    try {
      this.ws.send(data as Uint8Array);
      cb(null);
    } catch (err) {
      cb(err as Error);
    }
  }
  override _final(cb: (err: Error | null) => void): void {
    this.ws.close(1000);
    cb(null);
  }
  override _destroy(cb: (err: Error | null) => void): void {
    try {
      this.ws.close(1000);
    } catch {
      /* already closed */
    }
    cb(null);
  }
}

export interface MeetOptions {
  /** The relay's base URL, e.g. wss://relay.example */
  url: string;
  keyPair: KeyPair;
  /** The device to meet, by its identity public key. */
  remotePublicKey: Uint8Array;
  /** Give up if nobody is paired within this long. */
  timeoutMs?: number;
  socket?: RelaySocketFactory;
  now?: number;
  /** Heartbeat timings, for tests. */
  heartbeat?: { intervalMs?: number; silenceMs?: number };
  /** Called, before meet resolves null, when the meeting already had its two devices. */
  onFull?: () => void;
}

/** The relay's close code for a meeting that already has its two devices (CLOSE.FULL in packages/relay). */
const RELAY_FULL = 4005;
/** The relay's close code for one address connecting too often (CLOSE.BUSY). */
const RELAY_BUSY = 4006;
/** The relay's close code for a hosted meeting its host has turned off (CLOSE.OFF). */
const RELAY_OFF = 4007;
/** What a host signs to turn its meeting off (HOST_OFF_CONTEXT in packages/relay). */
const HOST_OFF_CONTEXT = 'workspace relay host off\0';

const defaultSocket: RelaySocketFactory = (url) => {
  const WS = (globalThis as { WebSocket?: new (url: string) => RelaySocket }).WebSocket;
  if (!WS) throw new Error('no WebSocket on this platform; pass a socket factory');
  return new WS(url);
};

/**
 * Meet one device at the relay. Resolves with an encrypted, authenticated
 * connection to exactly that device, or null if it did not come.
 *
 * The connection is a NoiseSecretStream, as Hyperswarm's are, so it can be
 * handed to the same gate. It carries `relayed: true`.
 */
export function meet(opts: MeetOptions): Promise<RelayedConnection | null> {
  const key = meetingKey(opts.keyPair, opts.remotePublicKey, opts.now);
  const base = opts.url.replace(/\/+$/, '');
  const ws = (opts.socket ?? defaultSocket)(`${base}/v${RELAY_PROTOCOL}/pair/${key}`);
  ws.binaryType = 'arraybuffer';
  let beat: Heartbeat | null = null;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (conn: RelayedConnection | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (conn === null) {
        beat?.stop();
        try {
          ws.close(1000);
        } catch {
          /* already closed */
        }
      }
      resolve(conn);
    };
    const timer = setTimeout(() => finish(null), opts.timeoutMs ?? 75_000);
    if (typeof (timer as { unref?: () => void }).unref === 'function') (timer as { unref: () => void }).unref();
    const startBeat = () => {
      beat = heartbeat(ws, opts.heartbeat);
      beat.onDead = () => finish(null);
      return beat;
    };
    ws.onopen = () => {
      startBeat();
      try {
        ws.send('ping');
      } catch {
        /* closing */
      }
    };
    ws.onerror = () => finish(null);
    ws.onclose = (ev) => {
      if (!settled && ev?.code === RELAY_FULL) opts.onFull?.();
      finish(null);
    };
    ws.onmessage = (ev) => {
      if (ev.data === 'pong') return beat?.pong();
      if (ev.data !== 'paired') return finish(null);
      const pairedBeat = beat ?? startBeat();
      // The lower key starts the handshake; XX, so each learns and checks the other.
      const initiator = compare(opts.keyPair.publicKey, opts.remotePublicKey) < 0;
      const raw = new SocketStream(ws, pairedBeat);
      const conn = new NoiseSecretStream(initiator, raw, { keyPair: opts.keyPair }) as RelayedConnection;
      conn.relayed = true;
      conn.relayUrl = opts.url;
      conn.on('error', () => finish(null));
      conn.once('close', () => finish(null));
      conn.once('open', () => {
        if (!conn.remotePublicKey || compare(conn.remotePublicKey, opts.remotePublicKey) !== 0) {
          conn.destroy(new Error('relay paired this device with the wrong peer'));
          return finish(null);
        }
        finish(conn);
      });
    };
  });
}

export interface MeetAtOptions {
  url: string;
  keyPair: KeyPair;
  /** The meeting key, 64 hex characters: shared by whoever may meet under it. */
  key: string;
  /**
   * `serve`: one of the devices standing ready under the key (several may);
   * `reach`: the visitor, paired with whichever has waited longest.
   */
  role: 'serve' | 'reach' | 'host' | 'visit';
  /** The device the other end must be, when known (a server knows its visitor). */
  expect?: Uint8Array;
  timeoutMs?: number;
  /**
   * How long the other end has to finish the handshake once paired. Without
   * it, `timeoutMs` covers the wait and the handshake together.
   */
  handshakeMs?: number;
  /** Called when the relay has paired this device, before the handshake: its wait is over. */
  onPaired?: () => void;
  /** Called, before meetAt resolves null, when the hosted meeting has been turned off. */
  onOff?: () => void;
  /** Called, before meetAt resolves null, when the relay says this address connects too often, or as many visitors as it holds are waiting already. */
  onBusy?: () => void;
  /** The most bytes the other end may send, over the whole connection: past it, the connection is dropped. */
  maxBytes?: number;
  socket?: RelaySocketFactory;
  heartbeat?: { intervalMs?: number; silenceMs?: number };
}

/**
 * Meet under a shared key rather than a pair's own (relay /v1/serve and
 * /v1/reach): several devices may serve one key, and a visitor reaches one of
 * them. Resolves with an encrypted connection, or null if nobody came. The
 * server starts the handshake (XX), so each learns the other's key; a server
 * that was told whom to expect checks it.
 */
/** What a hosted meeting's key is made from (relay `HOST_MEET_CONTEXT`). */
const HOST_MEET_CONTEXT = 'workspace form host\0';
/** What a host signs for the relay (relay `HOST_PROOF_CONTEXT`). */
const HOST_PROOF_CONTEXT = 'workspace relay host\0';

/**
 * The meeting key for a meeting only the holder of `publicKey` may host: SHA-256 of a context and the key, in
 * hex. Anyone who has the public key can visit it; the relay lets a device host it only with a signature by
 * the key's secret half (`hostProof`).
 */
export function hostedMeetKey(publicKey: Uint8Array): string {
  const out = b4a.alloc(32);
  sodium.crypto_hash_sha256(out, b4a.concat([b4a.from(HOST_MEET_CONTEXT), publicKey]));
  return b4a.toString(out, 'hex');
}

/** The query a host sends: its public key, the time, and its signature over the meeting key and that time. */
export function hostProof(keyPair: KeyPair, key: string, nowMs: number, context: string = HOST_PROOF_CONTEXT): string {
  const ts = String(Math.floor(nowMs / 1000));
  const sig = b4a.alloc(64);
  sodium.crypto_sign_detached(sig, b4a.from(`${context}${key}\0${ts}`), keyPair.secretKey);
  return `pub=${b4a.toString(keyPair.publicKey, 'hex')}&ts=${ts}&sig=${b4a.toString(sig, 'hex')}`;
}

export function meetAt(opts: MeetAtOptions): Promise<RelayedConnection | null> {
  const base = opts.url.replace(/\/+$/, '');
  // A host proves to the relay that it holds the key its meeting key commits to (hostedMeetKey).
  const query = opts.role === 'host' ? `?${hostProof(opts.keyPair, opts.key, Date.now())}` : '';
  const ws = (opts.socket ?? defaultSocket)(`${base}/v${RELAY_PROTOCOL}/${opts.role}/${opts.key}${query}`);
  ws.binaryType = 'arraybuffer';
  let beat: Heartbeat | null = null;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (conn: RelayedConnection | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (conn === null) {
        beat?.stop();
        try {
          ws.close(1000);
        } catch {
          /* already closed */
        }
      }
      resolve(conn);
    };
    let timer: ReturnType<typeof setTimeout>;
    const giveUpIn = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => finish(null), ms);
      if (typeof (timer as { unref?: () => void }).unref === 'function') (timer as { unref: () => void }).unref();
    };
    giveUpIn(opts.timeoutMs ?? 75_000);
    const startBeat = () => {
      beat = heartbeat(ws, opts.heartbeat);
      beat.onDead = () => finish(null);
      return beat;
    };
    ws.onopen = () => {
      startBeat();
      try {
        ws.send('ping');
      } catch {
        /* closing */
      }
    };
    ws.onerror = () => finish(null);
    ws.onclose = (ev) => {
      if (!settled && ev?.code === RELAY_OFF) opts.onOff?.();
      // A visitor's place at a hosted meeting is a queue: full, it's those before it that are waiting, not nobody there.
      if (!settled && (ev?.code === RELAY_BUSY || (ev?.code === RELAY_FULL && opts.role === 'visit'))) opts.onBusy?.();
      finish(null);
    };
    ws.onmessage = (ev) => {
      if (ev.data === 'pong') return beat?.pong();
      if (ev.data !== 'paired') return finish(null);
      const pairedBeat = beat ?? startBeat();
      if (opts.handshakeMs !== undefined) giveUpIn(opts.handshakeMs);
      opts.onPaired?.();
      const raw = new SocketStream(ws, pairedBeat, opts.maxBytes);
      const conn = new NoiseSecretStream(opts.role === 'serve' || opts.role === 'host', raw, { keyPair: opts.keyPair }) as RelayedConnection;
      conn.relayed = true;
      conn.relayUrl = opts.url;
      conn.on('error', () => finish(null));
      conn.once('close', () => finish(null));
      conn.once('open', () => {
        if (opts.expect && (!conn.remotePublicKey || compare(conn.remotePublicKey, opts.expect) !== 0)) {
          conn.destroy(new Error('relay paired this device with the wrong peer'));
          return finish(null);
        }
        finish(conn);
      });
    };
  });
}

/**
 * Turn a hosted meeting off at the relay, for good, as its host: nobody who kept the host key can meet visitors
 * there again. True once the relay says it has; false when it can't be reached or doesn't know how.
 */
export function turnMeetingOff(opts: { url: string; keyPair: KeyPair; key: string; timeoutMs?: number; socket?: RelaySocketFactory }): Promise<boolean> {
  const base = opts.url.replace(/\/+$/, '');
  const ws = (opts.socket ?? defaultSocket)(`${base}/v${RELAY_PROTOCOL}/off/${opts.key}?${hostProof(opts.keyPair, opts.key, Date.now(), HOST_OFF_CONTEXT)}`);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (done: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close(1000);
      } catch {
        /* already closed */
      }
      resolve(done);
    };
    const timer = setTimeout(() => finish(false), opts.timeoutMs ?? 15_000);
    if (typeof (timer as { unref?: () => void }).unref === 'function') (timer as { unref: () => void }).unref();
    ws.onerror = () => finish(false);
    ws.onclose = (ev) => finish(ev?.code === RELAY_OFF);
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type RelayedConnection = any & { relayed: true; remotePublicKey: Uint8Array };
