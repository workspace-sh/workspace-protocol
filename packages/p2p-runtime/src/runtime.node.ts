// The Hypercore implementation of @workspace.sh/p2p-runtime.
//
// Used directly by:
//   - the apps/node smoke harness (Phase 1 of PLAN.md)
//   - the spawned Node child process on the macOS RN-host path (Phase 3)
//   - the Bare worklet on iOS / Android, which runs in-process rather than as
//     a child (see ipc/worklet-bin.ts)
//
// Named `.node` for its original host, but deliberately host-AGNOSTIC: the
// builtins below are imported unprefixed so this package's `imports` map can
// swap them for their `bare-*` equivalents under Bare, and bytes go through
// `b4a` rather than the `Buffer` global, which Bare does not have. Keeping one
// runtime for both hosts is what makes the "same code below the byte channel"
// claim actually true — it was not, before #229.
//
// Do NOT reintroduce `node:`-prefixed specifiers or `Buffer` here. Both work
// fine under Node and both silently break the mobile bundle.
//
// Deliberately small: every public method maps to a single corestore /
// hyperswarm call. The whole point of this package is that the consuming app
// shouldn't care about Hypercore at all, only about logs and topics.

import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import Corestore from 'corestore';
import Hyperswarm from 'hyperswarm';
import b4a from 'b4a';
import Protomux from 'protomux';
import c from 'compact-encoding';
// Derives the swarm keypair from the corestore primaryKey so the Noise
// identity and the did:key identity are the same key (see ready()). Imported
// statically rather than through `createRequire`, which has no Bare
// equivalent; it is a direct dependency for that reason.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
import hypercoreCryptoModule from 'hypercore-crypto';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
import Autobase from 'autobase';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
import ProtomuxWakeup from 'protomux-wakeup';

import type {
  BaseHead,
  BaseNode,
  BaseOptions,
  ConnectionAuth,
  CreateRuntimeOptions,
  Did,
  Log,
  LogKey,
  MultiLog,
  P2PRuntime,
  RecordKeyPair,
  RelayMeeting,
  RelayOptions,
  RequestHandling,
  SignedRecord,
  TopicId,
  ValuesOptions,
  ValuesStore,
} from './types.ts';
import { MAX_REQUEST_BYTES, REQUEST_TIMEOUT_MS } from './types.ts';
import { writeWholeSync } from './whole-file.ts';
import { didFromPublicKey } from './did.ts';
import { sha256 } from './hash.ts';
import { flushLogToDir, hydrateLogFromDir } from './transport-form.ts';
import { openValuesStore, type NodeValuesStore } from './values-store.ts';
import { routeOf, type PeerRoute } from './route.ts';
import { meet, meetAt, type RelaySocket, type RelaySocketFactory } from './relay.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const hypercoreCrypto = hypercoreCryptoModule as any;

// How long to wait for a peer's membership proof before dropping a gated
// connection. Generous — covers a slow handshake, well short of hanging.
const AUTH_TIMEOUT_MS = 10_000;
/** The largest welcome accepted from a connection; a manifest and attestation are about 2 KB. */
const MAX_WELCOME_BYTES = 16 * 1024;
/** The channel a device with no grant asks to join on (docs/permissions/join-by-link.md). */
const REQUEST_PROTOCOL = 'workspace/request@1';

// ----------------------------------------------------------------------------
// One swarm per device
// ----------------------------------------------------------------------------
//
// A device runs one runtime per open workspace, and every one of them derives
// the SAME Noise keypair from the device's identity. Given a swarm each, they
// all announce that one key from their own server, and an inbound connection
// is routed to whichever the DHT reaches — not necessarily the workspace it
// was meant for. That workspace's gate then saw a proof for a workspace it is
// not, refused it, and destroyed a connection another workspace was using
// (workspace-sh/workspace#525).
//
// So the swarm belongs to the device, not to the workspace: one per identity
// and DHT, shared by every runtime on it, which is what makes "one connection
// per peer, not per workspace" true in the code as well as in the design
// (spike many-workspaces.md).

interface SharedSwarm {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  swarm: any;
  /** Every runtime currently using it; each is offered every connection. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  members: Set<(conn: any) => void>;
  /** Connections nobody has admitted yet, with the deadline that drops them. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pending: Map<any, ReturnType<typeof setTimeout>>;
  /**
   * Every live connection, admitted or not.
   *
   * A workspace opened while the device is already talking to a peer has to be
   * offered that connection: the swarm will not make a second one to a peer it
   * is already connected to, so without this the second workspace waits for a
   * connection that will never come and reports nobody online (#525).
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  connections: Set<any>;
  /**
   * Direct connections something has arrived over. One that has only opened
   * may carry nothing: a device can finish its side of the handshake while
   * the other never hears of it, and such a connection ends 10 s later.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  heard: WeakSet<any>;
  /** Hands a connection that did not come from the swarm (a relayed one) to the same path. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  offer: (conn: any) => void;
  /** Meets this device's peers through a relay; made by the first runtime that asks. */
  relay: RelayManager | null;
  /** The swarm sleeps and only the relay is used: see `settleSwarm`. */
  quiet: boolean;
  /** The process is about to stop running (`suspendRuntimes`). */
  asleep: boolean;
  /** How many workspaces use each connection: one that admitted its device, or one asking over it. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  using: WeakMap<any, number>;
  /** The last change asked of the swarm: one at a time, in order. */
  settling: Promise<void>;
  /** Told when this device's addresses change. */
  link: LinkWatch | null;
}

interface LinkAddress {
  host: string;
}
interface LinkWatch {
  interfaces: LinkAddress[];
  on(event: 'change', cb: () => void): void;
  destroy(): unknown;
}
/**
 * This device's addresses, and when they change; null for a private DHT, whose
 * few nodes crowd no link. The DHT's own watcher stops while it sleeps, so
 * this is another. Swapped by tests.
 */
export const linkSource = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  watch: (swarm: any, privateDht: boolean): LinkWatch | null =>
    privateDht ? null : (swarm.dht.udx.watchNetworkInterfaces() as LinkWatch),
};

/**
 * Whether this device is on an iPhone's Personal Hotspot, or is the iPhone:
 * it hands out 172.20.10.0/28 and nothing else does. The phone and its carrier
 * keep room for few IPv4 connections, and the DHT's ordinary lookups take all
 * of it: every other app's IPv4 connections failed within 20 seconds of a
 * workspace opening, and for minutes after it closed (docs/network/network-conditions.md).
 */
export function onPhoneHotspot(addresses: readonly LinkAddress[]): boolean {
  return addresses.some(({ host }) => {
    const m = /^172\.20\.10\.(\d+)$/.exec(host);
    return m !== null && Number(m[1]) < 16;
  });
}

/** How long after waking the swarm looks for its devices again. */
const LOOK_AGAIN_MS = [2_000, 8_000, 30_000];

/**
 * A swarm that wakes looks each topic up once, and next in ten minutes. Two
 * devices that wake together each look before the other can be found, and then
 * stayed apart until that next round. So it looks a few times more.
 */
function lookAgain(made: SharedSwarm): void {
  for (const ms of LOOK_AGAIN_MS) {
    const timer = setTimeout(() => {
      if (made.quiet || made.asleep || made.members.size === 0) return;
      for (const discovery of made.swarm.topics()) discovery.refresh().catch(() => {});
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
  }
}

/**
 * Put the swarm to sleep or wake it, by where the device is. On a phone's
 * hotspot it sleeps (no lookups, no announces) while every runtime using it
 * may use a relay, which then meets their devices at once. Without a relay for
 * all of them it stays awake: a crowded link is better than no way to sync.
 */
function settleSwarm(made: SharedSwarm): Promise<void> {
  const quiet = made.link !== null && onPhoneHotspot(made.link.interfaces) && made.relay !== null && made.relay.reaches(made.members.size);
  const changed = quiet !== made.quiet;
  made.quiet = quiet;
  if (changed) made.relay?.linkChanged();
  made.settling = made.settling.then(async () => {
    try {
      if (made.quiet || made.asleep) await made.swarm.suspend();
      else if (made.swarm.suspended) {
        await made.swarm.resume();
        lookAgain(made);
      }
    } catch {
      /* destroyed meanwhile */
    }
  });
  return made.settling;
}

/** The longest a device waits between relay attempts to a peer that does not come. */
const RELAY_BACKOFF_MAX_MS = 2 * 60 * 1000;
const RELAY_TICK_MS = 5_000;
/** How soon a relayed device's direct path is tried again, doubling up to the longest. */
const DIRECT_RETRY_MIN_MS = 30_000;
const DIRECT_RETRY_MAX_MS = 5 * 60 * 1000;

/**
 * Try a direct connection to a relayed device again. After a few failed
 * attempts the swarm waits about ten minutes between tries, and a network
 * change doesn't clear that count, so a few failures while a phone moved
 * networks could leave it relayed long after a direct path was there.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function retryDirectTo(swarm: any, publicKey: Uint8Array, hex: string): void {
  const info = swarm?.peers?.get?.(hex) as {attempts?: number} | undefined;
  if (info) info.attempts = 0;
  swarm?.joinPeer?.(publicKey);
}

/**
 * Meets this device's peers through a relay when the swarm has not connected
 * them. One per device, like the swarm: every workspace open on it adds the
 * devices it expects, and each device is met once, over one connection that
 * all of them share.
 */
class RelayManager {
  private readonly wanted = new Set<RelayOptions>();
  private readonly firstWanted = new Map<string, number>();
  private readonly inFlight = new Set<string>();
  private readonly failures = new Map<string, number>();
  private readonly notBefore = new Map<string, number>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly relayed = new Set<any>();
  /** Sockets waiting at a meeting (`RelayOptions.meetings`), so letting go ends the wait. */
  private readonly waiting = new Map<string, Set<RelaySocket>>();
  private readonly timer: ReturnType<typeof setInterval>;
  /** The next round, when one is due sooner than the interval's. */
  private soon: ReturnType<typeof setTimeout> | null = null;
  private soonAt = Infinity;
  private readonly onSwarmUpdate = () => this.wake();
  /** Devices whose last direct connection opened and ended without carrying anything. */
  private readonly nothingCame = new Set<string>();
  /** When each relayed device's direct path is next tried, and how long the wait is now. */
  private readonly directRetries = new Map<string, {at: number; wait: number}>();
  /** On a new network every relayed device is worth trying straight away. */
  private readonly onNetworkChange = () => {
    const at = Date.now() + 2_000;
    for (const retry of this.directRetries.values()) {
      retry.at = at;
      retry.wait = DIRECT_RETRY_MIN_MS;
    }
    this.wake(2_000);
  };
  private stopped = false;
  private suspended = false;
  private readonly made: SharedSwarm;
  private readonly keyPair: { publicKey: Uint8Array; secretKey: Uint8Array };

  constructor(made: SharedSwarm, keyPair: { publicKey: Uint8Array; secretKey: Uint8Array }) {
    this.made = made;
    this.keyPair = keyPair;
    this.timer = setInterval(() => this.tick(), RELAY_TICK_MS);
    if (typeof this.timer.unref === 'function') this.timer.unref();
    // A direct attempt that ended is a reason to look now: see directFailed.
    this.made.swarm?.on?.('update', this.onSwarmUpdate);
    this.made.swarm?.dht?.on?.('network-change', this.onNetworkChange);
  }

  add(opts: RelayOptions): () => void {
    this.wanted.add(opts);
    this.wake();
    return () => {
      this.wanted.delete(opts);
    };
  }

  /** Whether each of the `count` runtimes on this swarm may use a relay now. */
  reaches(count: number): boolean {
    return this.wanted.size >= count && [...this.wanted].every((opts) => opts.urls.length > 0);
  }

  /** What was learnt on the last link says nothing of this one. */
  linkChanged(): void {
    this.failures.clear();
    this.nothingCame.clear();
    this.notBefore.clear();
    this.firstWanted.clear();
    this.wake();
  }

  get idle(): boolean {
    return this.wanted.size === 0;
  }

  /** Over a relay, or directly once something has arrived: a direct connection that has only opened is still an attempt. */
  private connected(hex: string): boolean {
    for (const conn of this.made.connections) {
      if (hexOf(conn) === hex && (conn.relayed === true || this.made.heard.has(conn))) return true;
    }
    return false;
  }

  /** A direct connection to this device works, or ended without having carried anything. */
  directCame(hex: string, worked: boolean): void {
    if (worked) this.nothingCame.delete(hex);
    else this.nothingCame.add(hex);
    this.wake();
  }

  /**
   * Run a round after `delayMs`, rather than on the interval's next beat. The
   * interval alone started a device's grace up to a beat late and ended it up
   * to a beat late, so a 20 s grace measured 25 to 30 s.
   */
  wake(delayMs = 0): void {
    if (this.stopped || this.suspended) return;
    const at = Date.now() + delayMs;
    if (this.soon !== null && this.soonAt <= at) return;
    if (this.soon !== null) clearTimeout(this.soon);
    this.soonAt = at;
    this.soon = setTimeout(() => {
      this.soon = null;
      this.soonAt = Infinity;
      this.tick();
    }, delayMs);
    if (typeof this.soon.unref === 'function') this.soon.unref();
  }

  /**
   * The swarm found this device and its direct attempt failed, as a hole-punch
   * that cannot succeed does. The grace is there to give a direct connection
   * the chance to form first, and this one has had it. The swarm keeps
   * retrying, and a direct connection still ends a relayed one.
   *
   * One that opened and ended without carrying anything failed too, though
   * the swarm counts it as made. While another is open it has its chance.
   */
  private directFailed(hex: string): boolean {
    if (this.nothingCame.has(hex) && ![...this.made.connections].some((conn) => hexOf(conn) === hex)) return true;
    const info = this.made.swarm?.peers?.get?.(hex) as { attempts?: number; proven?: boolean } | undefined;
    return info !== undefined && (info.attempts ?? 0) > 0 && info.proven !== true;
  }

  private retryDirect(now: number): void {
    for (const conn of this.relayed) {
      const key = conn.remotePublicKey as Uint8Array | undefined;
      if (!key) continue;
      const hex = b4a.toString(b4a.from(key), 'hex');
      let retry = this.directRetries.get(hex);
      if (!retry) this.directRetries.set(hex, (retry = {at: now + DIRECT_RETRY_MIN_MS, wait: DIRECT_RETRY_MIN_MS}));
      if (now < retry.at) continue;
      retryDirectTo(this.made.swarm, key, hex);
      retry.wait = Math.min(retry.wait * 2, DIRECT_RETRY_MAX_MS);
      retry.at = now + retry.wait;
    }
  }

  private tick(): void {
    if (this.stopped || this.suspended) return;
    const now = Date.now();
    // A workspace opened, closed, or told not to use relays since: the swarm may have to wake.
    void settleSwarm(this.made);
    const quiet = this.made.quiet;
    if (!quiet) this.retryDirect(now);
    let next = Infinity;
    const self = b4a.toString(b4a.from(this.keyPair.publicKey), 'hex');
    for (const opts of this.wanted) {
      if (opts.urls.length === 0) continue;
      let peers: Uint8Array[];
      try {
        peers = opts.peers?.() ?? [];
      } catch {
        continue;
      }
      for (const meeting of opts.meetings?.() ?? []) this.wait(meeting, opts);
      for (const peer of peers) {
        const hex = b4a.toString(b4a.from(peer), 'hex');
        if (hex === self || this.inFlight.has(hex)) continue;
        if (this.connected(hex)) {
          this.failures.delete(hex);
          this.firstWanted.delete(hex);
          continue;
        }
        if (!this.firstWanted.has(hex)) this.firstWanted.set(hex, now);
        // No direct attempt is coming while the swarm sleeps, so there is nothing to wait for.
        const graceEnds = this.firstWanted.get(hex)! + (quiet ? 0 : (opts.graceMs ?? 20_000));
        if (now < graceEnds && !this.directFailed(hex)) {
          next = Math.min(next, graceEnds);
          continue;
        }
        const notBefore = this.notBefore.get(hex) ?? 0;
        if (notBefore > now) {
          next = Math.min(next, notBefore);
          continue;
        }
        void this.attempt(hex, b4a.from(peer), opts);
      }
    }
    if (next !== Infinity) this.wake(Math.max(0, next - now));
  }

  /**
   * Be at a meeting, at each relay, once at a time: a device that serves waits
   * again as soon as one comes; one that reaches stops while what it reached
   * is still connected.
   */
  private wait(meeting: RelayMeeting, opts: RelayOptions): void {
    for (const url of opts.urls) {
      const id = `${meeting.role} ${meeting.key} ${url}`;
      if (this.waiting.has(id) || (this.notBefore.get(id) ?? 0) > Date.now()) continue;
      const sockets = new Set<RelaySocket>();
      this.waiting.set(id, sockets);
      const open = opts.socket as RelaySocketFactory | undefined;
      void meetAt({
        url,
        keyPair: this.keyPair,
        key: meeting.key,
        role: meeting.role,
        // The relay lets a serving device wait 30 minutes; a visitor's place is short.
        timeoutMs: meeting.role === 'serve' ? 25 * 60_000 : 55_000,
        handshakeMs: 15_000,
        socket: (at) => {
          const ws = open ? open(at) : new (globalThis as unknown as { WebSocket: new (u: string) => RelaySocket }).WebSocket(at);
          sockets.add(ws);
          return ws;
        },
      })
        .catch(() => null)
        .then((conn) => {
          const done = () => {
            if (this.waiting.get(id) === sockets) this.waiting.delete(id);
            this.wake();
          };
          if (conn === null || this.stopped || this.suspended) {
            conn?.destroy();
            // Not at once: a relay that turns this device away would be asked without end.
            this.notBefore.set(id, Date.now() + RELAY_TICK_MS);
            return done();
          }
          this.relayed.add(conn);
          conn.once('close', () => {
            this.relayed.delete(conn);
            if (meeting.role === 'reach') done();
          });
          if (meeting.role === 'serve') done();
          this.made.offer(conn);
        });
    }
  }

  private async attempt(hex: string, peer: Uint8Array, opts: RelayOptions): Promise<void> {
    this.inFlight.add(hex);
    try {
      for (const url of opts.urls) {
        if (this.stopped || this.suspended || this.connected(hex)) return;
        const conn = await meet({
          url,
          keyPair: this.keyPair,
          remotePublicKey: peer,
          ...(opts.socket ? { socket: opts.socket as RelaySocketFactory } : {}),
        });
        if (conn === null) continue;
        if (this.stopped || this.suspended || this.connected(hex)) {
          conn.destroy();
          return;
        }
        this.failures.delete(hex);
        this.relayed.add(conn);
        // Keep looking for a direct path while relayed: the swarm retries this
        // device by key (hole-punching included), and a direct connection,
        // when it comes, ends this one (supersedeRelayed).
        this.made.swarm?.joinPeer?.(peer);
        conn.once('close', () => {
          this.made.swarm?.leavePeer?.(peer);
          this.relayed.delete(conn);
          this.directRetries.delete(hex);
          // Try again soon: the other device may still be there, and only the relay's path went.
          this.notBefore.set(hex, Date.now() + RELAY_TICK_MS);
        });
        this.made.offer(conn);
        return;
      }
      // Nobody came on any relay. Back off, but not so far that two devices
      // that come online at different times keep missing each other.
      const n = (this.failures.get(hex) ?? 0) + 1;
      this.failures.set(hex, n);
      const wait = Math.min(RELAY_BACKOFF_MAX_MS, 5_000 * 2 ** (n - 1));
      const retryIn = wait * (0.75 + Math.random() * 0.5);
      this.notBefore.set(hex, Date.now() + retryIn);
      this.wake(retryIn);
    } finally {
      this.inFlight.delete(hex);
    }
  }

  /** No device is met until `resume`, and those met through a relay are let go: the process is about to stop running. */
  suspend(): void {
    this.suspended = true;
    if (this.soon !== null) clearTimeout(this.soon);
    this.soon = null;
    this.soonAt = Infinity;
    this.letGo();
  }

  resume(): void {
    if (!this.suspended) return;
    this.suspended = false;
    // What was learnt before says nothing of the network it wakes on.
    this.failures.clear();
    this.nothingCame.clear();
    this.notBefore.clear();
    this.firstWanted.clear();
    this.wake();
  }

  stop(): void {
    this.stopped = true;
    this.made.swarm?.dht?.off?.('network-change', this.onNetworkChange);
    clearInterval(this.timer);
    if (this.soon !== null) clearTimeout(this.soon);
    this.soon = null;
    this.made.swarm?.off?.('update', this.onSwarmUpdate);
    this.letGo();
  }

  private letGo(): void {
    for (const conn of this.relayed) {
      try {
        conn.destroy();
      } catch {
        /* already gone */
      }
    }
    this.relayed.clear();
    for (const sockets of this.waiting.values()) {
      for (const ws of sockets) {
        try {
          ws.close(1000);
        } catch {
          /* already closed */
        }
      }
    }
    this.waiting.clear();
  }
}

/** The device at the other end of a connection, by its key in hex; undefined before it is known. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function hexOf(conn: any): string | undefined {
  return conn?.remotePublicKey ? b4a.toString(b4a.from(conn.remotePublicKey), 'hex') : undefined;
}

/**
 * Call `cb` once something from the other device has arrived over `conn`, not
 * when it opens. The stream counts what it has decrypted; its raw stream is
 * listened to, as listening to the connection itself would start it flowing
 * before a workspace reads it. Looked at once the stream has taken in what
 * came: on the device that was connected to, it hears its raw stream after
 * this does.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function onceHeard(conn: any, cb: () => void): void {
  const raw = conn.rawStream;
  let heard = false;
  const look = () => {
    if (heard || !(conn.rawBytesRead > 0)) return;
    heard = true;
    raw?.off?.('data', came);
    cb();
  };
  const came = () => queueMicrotask(look);
  raw?.on?.('data', came);
  look();
}

/**
 * A direct connection to a device ends the relayed one to it: the relay is
 * for when no direct path exists, and once one does the devices use it. The
 * workspaces have already been offered the direct connection, so replication
 * carries on over it. Only for one something has arrived over (`onceHeard`):
 * giving up the relay for one that carries nothing leaves the devices apart.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function supersedeRelayed(made: Pick<SharedSwarm, 'connections'>, conn: any): void {
  if (conn?.relayed === true || conn?.remotePublicKey === undefined) return;
  const key = b4a.toString(b4a.from(conn.remotePublicKey), 'hex');
  for (const other of made.connections) {
    if (other === conn || other?.relayed !== true || other.remotePublicKey === undefined) continue;
    if (b4a.toString(b4a.from(other.remotePublicKey), 'hex') !== key) continue;
    try {
      other.destroy();
    } catch {
      /* already gone */
    }
  }
}

const sharedSwarms = new Map<string, SharedSwarm>();

/** The stores of every runtime open in this process. */
const openStores = new Set<{ suspend(): Promise<void>; resume(): Promise<void> }>();

/**
 * Let go of the network, then of the stores' files, for a process the system
 * is about to stop running: a phone's app left for another. iOS ends an app
 * that goes to the background and doesn't stop. In that order, as closing a
 * connection still writes. Nothing opened is closed: `resumeRuntimes` carries
 * on with all of it, and what is asked of a store meanwhile waits until then.
 */
export async function suspendRuntimes(): Promise<void> {
  for (const shared of sharedSwarms.values()) shared.relay?.suspend();
  await Promise.allSettled(
    [...sharedSwarms.values()].map((shared) => {
      shared.asleep = true;
      return settleSwarm(shared);
    }),
  );
  await Promise.allSettled([...openStores].map((store) => store.suspend()));
}

/** Carry on after `suspendRuntimes`: the stores first, then the network that writes to them. */
export async function resumeRuntimes(): Promise<void> {
  await Promise.allSettled([...openStores].map((store) => store.resume()));
  await Promise.allSettled(
    [...sharedSwarms.values()].map((shared) => {
      shared.asleep = false;
      return settleSwarm(shared);
    }),
  );
  for (const shared of sharedSwarms.values()) shared.relay?.resume();
}

/** Where WORKSPACE_P2P_PORT asks the DHT to listen; see listenPort. */
export const PORT_ENV = 'WORKSPACE_P2P_PORT';

/**
 * The UDP port the DHT listens on, from WORKSPACE_P2P_PORT, or undefined for
 * any free one.
 *
 * For a host meant to be reached from anywhere, such as a lighthouse: with
 * its port forwarded (or on a machine with a public address) the DHT finds
 * it is not firewalled, and tells peers so. Peers then dial it directly
 * rather than hole-punching, which is what a phone on a mobile network needs:
 * its carrier's NAT often defeats the punch.
 */
function listenPort(): number | undefined {
  const env = typeof process === 'undefined' ? undefined : process.env?.[PORT_ENV];
  if (env === undefined || env === '') return undefined;
  const port = Number(env);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${PORT_ENV} must be a port number, got "${env}"`);
  }
  return port;
}

/**
 * The swarm for this identity and DHT, made once and shared.
 *
 * `onConnection` is called for every connection the swarm has, including ones
 * that arrived before this runtime joined: a workspace opened second must
 * still meet the peers the first one is already talking to.
 */
function acquireSwarm(
  keyPair: { publicKey: Uint8Array; secretKey: Uint8Array },
  bootstrap: Array<{ host: string; port: number }> | undefined,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onConnection: (conn: any) => void,
): { shared: SharedSwarm; release: () => Promise<void> } {
  const id = `${b4a.toString(b4a.from(keyPair.publicKey), 'hex')}|${
    bootstrap ? JSON.stringify(bootstrap) : 'public'
  }`;
  let shared = sharedSwarms.get(id);
  if (shared === undefined) {
    const port = listenPort();
    const swarm = new Hyperswarm({ keyPair, ...(bootstrap ? { bootstrap } : {}), ...(port ? { port } : {}) });
    const made: SharedSwarm = {
      swarm,
      members: new Set(),
      pending: new Map(),
      connections: new Set(),
      offer: (conn) => accept(conn),
      heard: new WeakSet(),
      relay: null,
      quiet: false,
      asleep: false,
      using: new WeakMap(),
      settling: Promise.resolve(),
      link: null,
    };
    const accept = (conn: unknown) => {
      const direct = (conn as { relayed?: boolean }).relayed !== true;
      // Nobody has admitted it yet. If nobody does, it goes: with the gate no
      // longer destroying connections, this is what stops a peer holding one
      // open on a topic it has no access to.
      const timer = setTimeout(() => {
        made.pending.delete(conn);
        try {
          (conn as { destroy(err?: Error): void }).destroy(new Error('no workspace admitted this peer'));
        } catch {
          /* already gone */
        }
      }, AUTH_TIMEOUT_MS);
      if (typeof timer.unref === 'function') timer.unref();
      made.pending.set(conn, timer);
      made.connections.add(conn);
      if (typeof (conn as { once?: (e: string, cb: () => void) => void }).once === 'function') {
        (conn as { once: (e: string, cb: () => void) => void }).once('close', () => {
          const t = made.pending.get(conn);
          if (t !== undefined) clearTimeout(t);
          made.pending.delete(conn);
          made.connections.delete(conn);
          const hex = hexOf(conn);
          if (direct && hex !== undefined && !made.heard.has(conn)) made.relay?.directCame(hex, false);
        });
      }
      for (const member of made.members) member(conn);
      if (!direct) return;
      // Each side says something at once, so one that works is known to within
      // a trip. With nothing to replicate, the first thing over it was the
      // stream's own keep-alive, 5 to 10 s later: long enough to have gone to
      // the relay with a direct connection there.
      (conn as { sendKeepAlive?: () => void }).sendKeepAlive?.();
      onceHeard(conn, () => {
        made.heard.add(conn as object);
        const hex = hexOf(conn);
        if (hex !== undefined) made.relay?.directCame(hex, true);
        supersedeRelayed(made, conn);
      });
    };
    swarm.on('connection', accept);
    made.link = linkSource.watch(swarm, bootstrap !== undefined);
    made.link?.on('change', () => void settleSwarm(made));
    sharedSwarms.set(id, made);
    shared = made;
  }
  const here = shared;
  here.members.add(onConnection);
  // Including connections another workspace is already replicating over.
  for (const conn of here.connections) onConnection(conn);
  return {
    shared: here,
    release: async () => {
      here.members.delete(onConnection);
      if (here.members.size > 0) return;
      sharedSwarms.delete(id);
      here.relay?.stop();
      here.relay = null;
      here.link?.destroy();
      here.link = null;
      await here.settling;
      for (const timer of here.pending.values()) clearTimeout(timer);
      here.pending.clear();
      here.connections.clear();
      await here.swarm.destroy();
    },
  };
}

/** What a refused peer is sent: the reasons, or an empty message where there's none to give. */
const refusalOf = (why: Uint8Array[]): Uint8Array[] => (why.length > 0 ? why : [new Uint8Array(0)]);

/** Called by a runtime that has admitted `conn`, so it is no longer nobody's. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function noteAdmitted(shared: SharedSwarm | null, conn: any): void {
  if (shared === null) return;
  const timer = shared.pending.get(conn);
  if (timer === undefined) return;
  clearTimeout(timer);
  shared.pending.delete(conn);
}

// ----------------------------------------------------------------------------
// Log wrapper around a Hypercore
// ----------------------------------------------------------------------------

/**
 * Blocks from `from` on that no connected peer is known to have. A peer only
 * announces its unbroken copy from block 0, and one following an Autobase
 * writer can hold recent blocks without the oldest, so what this device has
 * sent counts too.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function unsharedBlocks(core: any, from: number, sent: ReadonlySet<number>): number {
  let start = from;
  for (const peer of core.peers ?? []) start = Math.max(start, peer.remoteContiguousLength as number);
  let count = 0;
  for (let index = start; index < core.length; index++) if (!sent.has(index)) count++;
  return count;
}

class NodeLog implements Log {
  private listeners = new Set<() => void>();
  private readonly sharedFrom: number;
  private readonly sentBlocks = new Set<number>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly core: any;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(core: any) {
    this.core = core;
    this.sharedFrom = core.length as number;
    core.on('upload', (index: number) => this.sentBlocks.add(index));
    core.on('append', () => {
      for (const cb of this.listeners) cb();
    });
  }

  get key(): LogKey {
    return b4a.toString(this.core.key, 'hex');
  }
  get writable(): boolean {
    return Boolean(this.core.writable);
  }
  get length(): number {
    return this.core.length;
  }
  get unshared(): number {
    return unsharedBlocks(this.core, this.sharedFrom, this.sentBlocks);
  }
  get contiguousLength(): number {
    return this.core.contiguousLength as number;
  }

  async append(block: Uint8Array): Promise<number> {
    const result = await this.core.append(b4a.from(block));
    // Hypercore v10 returns { length, byteLength }; extract the new log length.
    return (result as { length: number }).length;
  }

  async get(index: number): Promise<Uint8Array> {
    const buf = await this.core.get(index);
    // Hypercore returns a Buffer / b4a Uint8Array — normalise to a plain Uint8Array
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  keepDownloaded(onReadable: () => void): () => void {
    // Live, from block 0 to whatever the log grows to.
    const range = this.core.download({ start: 0, end: -1 });
    const readable = () => onReadable();
    this.core.on('download', readable);
    this.core.on('append', readable);
    return () => {
      this.core.off('download', readable);
      this.core.off('append', readable);
      range.destroy();
    };
  }

  keepBlocks(blocks: readonly number[]): () => void {
    const range = this.core.download({ blocks: [...blocks] });
    return () => range.destroy();
  }

  async hasBlocks(blocks: readonly number[]): Promise<boolean> {
    for (const i of blocks) if (!(await this.core.has(i))) return false;
    return true;
  }

  async catchUp(): Promise<number> {
    await this.core.update({ wait: true });
    const length = this.core.length as number;
    if (this.core.contiguousLength < length) {
      await this.core.download({ start: 0, end: length }).done();
    }
    return this.core.contiguousLength as number;
  }

  on(event: 'append', cb: () => void): () => void {
    if (event !== 'append') throw new Error(`unknown event: ${String(event)}`);
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  async close(): Promise<void> {
    await this.core.close();
  }
}

// ----------------------------------------------------------------------------
// Multi-writer base (Autobase): workspace-sh/workspace docs/internal/multi-writer-plan.md
// ----------------------------------------------------------------------------

const hex = (b: Uint8Array): string => b4a.toString(b, 'hex');

/** How long a dropped connection has to close by itself before it is destroyed. */
const DROP_GRACE_MS = 2_000;

class NodeBase implements MultiLog {
  private sharedFrom: number | null = null;
  private readonly sentBlocks = new Set<number>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly base: any;
  private readonly updateListeners = new Set<() => void>();
  private readonly writableListeners = new Set<() => void>();
  private readonly truncateListeners = new Set<(to: number) => void>();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(store: any, bootstrap: Uint8Array | null, opts: BaseOptions, wakeup: any) {
    if (opts.encryptionKey.length !== 32) {
      throw new Error(`a base's encryption key must be 32 bytes, got ${opts.encryptionKey.length}`);
    }
    this.base = new Autobase(store, bootstrap, {
      encryptionKey: b4a.from(opts.encryptionKey),
      // A device that is not yet a writer can append, and apply decides.
      optimistic: true,
      // Acks merge causal forks, so the order settles without anyone writing.
      ackInterval: 1000,
      wakeup,
      valueEncoding: 'binary',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      open: (viewStore: any) => ({
        data: viewStore.get({ name: 'data', valueEncoding: 'binary' }),
        system: viewStore.get({ name: 'system', valueEncoding: 'binary' }),
      }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      apply: async (nodes: any[], views: any, host: any) => {
        const plain: BaseNode[] = nodes.map(n => ({
          value: n.value === null ? null : new Uint8Array(n.value),
          from: hex(n.from.key),
          length: n.length,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          heads: (n.heads ?? []).map((h: any) => ({ key: hex(h.key), length: h.length })),
          optimistic: n.optimistic === true,
        }));
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const wrap = (core: any) => ({
          get length() {
            return core.length as number;
          },
          get: async (i: number) => new Uint8Array(await core.get(i)),
          append: async (block: Uint8Array) => {
            await core.append(b4a.from(block));
          },
        });
        await opts.apply(
          plain,
          { data: wrap(views.data), system: wrap(views.system) },
          {
            addWriter: (key, o) => host.addWriter(b4a.from(key, 'hex'), { indexer: o.indexer }),
            removeWriter: key => host.removeWriter(b4a.from(key, 'hex')),
            ackWriter: key => host.ackWriter(b4a.from(key, 'hex')),
          },
        );
      },
    });
    this.base.on('update', () => {
      for (const cb of this.updateListeners) cb();
    });
    const writable = () => {
      for (const cb of this.writableListeners) cb();
    };
    this.base.on('writable', writable);
    this.base.on('unwritable', writable);
    // An apply that throws must not take the process down: it is reported,
    // and the base stops applying until it is reopened.
    this.base.on('error', (error: unknown) => {
      // eslint-disable-next-line no-console
      console.warn('[p2p] base:', error instanceof Error ? error.message : String(error));
    });
  }

  async ready(): Promise<void> {
    await this.base.ready();
    if (this.sharedFrom !== null) return;
    // A reorder rewrites the view from a block on; readers holding blocks past it read them again.
    this.base.view.data.on('truncate', (to: number) => {
      for (const cb of this.truncateListeners) cb(to);
    });
    this.sharedFrom = this.base.local.length as number;
    this.base.local.on('upload', (index: number) => this.sentBlocks.add(index));
    this.keepWhole();
    // After a jump to the signed state the views can be other cores; ask for those.
    for (const event of ['fast-forward', 'reboot', 'update']) this.base.on(event, () => this.keepWhole());
  }

  /** This engine's own sessions on the record's cores, by key: Autobase closes the ones it hands out, and a request goes with its session. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly whole = new Map<string, any>();
  private closing = false;

  /**
   * Ask for every block of the record, now and as it grows, so any member
   * online can bring a newcomer up to date. Hypercore is sparse: a block comes
   * only when asked for. A member that joins or falls behind jumps to the signed
   * state, knowing the record's length and holding almost none of it, and
   * would hand those holes on to whoever joins through it.
   */
  private keepWhole(): void {
    if (this.closing) return;
    // The views the app reads, and Autobase's own log of who writes, which a newcomer needs first.
    const cores = [this.base.view.data, this.base.view.system, this.base.core].filter(c => c?.key);
    const keys = new Set(cores.map(c => hex(c.key)));
    for (const [key, session] of this.whole) {
      if (keys.has(key)) continue;
      this.whole.delete(key);
      void session.close().catch(() => {});
    }
    for (const key of keys) {
      if (this.whole.has(key)) continue;
      const session = this.base.store.get({ key: b4a.from(key, 'hex') });
      session.download({ start: 0, end: -1 });
      this.whole.set(key, session);
    }
  }

  get key(): LogKey {
    return hex(this.base.key);
  }
  get localWriterKey(): LogKey {
    return hex(this.base.local.key);
  }
  /** Of what this device has written since it opened the base. */
  get unshared(): number | undefined {
    return this.sharedFrom === null ? undefined : unsharedBlocks(this.base.local, this.sharedFrom, this.sentBlocks);
  }
  get writable(): boolean {
    return this.base.writable === true;
  }
  get length(): number {
    return this.base.view.data.length as number;
  }
  get signedLength(): number | undefined {
    const signed = this.base.view.data.signedLength as number | undefined;
    return typeof signed === 'number' ? Math.min(signed, this.length) : undefined;
  }

  get(index: number): Promise<Uint8Array> {
    return this.block('data', index);
  }

  /**
   * A block of a view, waiting for a peer to bring one this device lacks. The
   * base takes blocks off a view and puts them back as it merges writers'
   * blocks: one read in between is asked of the peers, whom nothing obliges to
   * answer, and isn't told that it is here again. So it is looked for again
   * each time the base has changed.
   */
  private async block(view: 'data' | 'system', index: number): Promise<Uint8Array> {
    let asked: { core: unknown; block: Promise<Uint8Array> } | null = null;
    for (;;) {
      let changed: () => void = () => {};
      const again = new Promise<null>((resolve) => (changed = () => resolve(null)));
      this.updateListeners.add(changed);
      try {
        const core = this.base.view[view];
        const here = (await core.get(index, { wait: false })) as Uint8Array | null;
        if (here !== null) return new Uint8Array(here);
        // Asked for once, however often the base changes meanwhile.
        if (asked?.core !== core) {
          asked = { core, block: core.get(index) };
          asked.block.catch(() => {});
        }
        const found = await Promise.race([asked!.block, again]);
        if (found !== null) return new Uint8Array(found);
      } finally {
        this.updateListeners.delete(changed);
      }
    }
  }

  get systemLength(): number {
    return this.base.view.system.length as number;
  }

  get systemHeld(): number {
    const system = this.base.view.system;
    return Math.min(system.length as number, (system.contiguousLength ?? system.length) as number);
  }

  getSystem(index: number): Promise<Uint8Array> {
    return this.block('system', index);
  }

  async holds(view: 'data' | 'system', index: number): Promise<boolean> {
    return (await this.base.view[view].has(index)) as boolean;
  }

  heads(): BaseHead[] {
    return (this.base.heads() as Array<{ key: Uint8Array; length: number }>).map((h) => ({ key: hex(h.key), length: h.length }));
  }

  async includes(heads: readonly BaseHead[]): Promise<boolean> {
    const system = this.base.system;
    if (!system) return heads.length === 0;
    for (const h of heads) {
      // Whoever's it is: a viewer's block (an answer to a form) is taken in, and Autobase has its writer as one removed,
      // which it leaves out when asked with `onlyActive: false`.
      const taken = (await system.get(b4a.from(h.key, 'hex'))) as { length: number } | null;
      if (taken === null || taken.length < h.length) return false;
    }
    return true;
  }

  async append(block: Uint8Array | readonly Uint8Array[], opts: { optimistic?: boolean } = {}): Promise<void> {
    await this.base.append(block instanceof Uint8Array ? b4a.from(block) : block.map((b) => b4a.from(b)), opts.optimistic ? { optimistic: true } : undefined);
  }

  async update(): Promise<void> {
    await this.base.update();
  }

  async catchUp(): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const lengths = () => [...this.base.activeWriters].map((w: any) => `${hex(w.core.key)}:${w.core.length}`).sort().join();
    for (let round = 0, last = ''; round < 8; round++) {
      // Hypercore's update({ wait: true }) asks the connected peers for the
      // core's length rather than waiting for an append that may never come.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await Promise.all([...this.base.activeWriters].map(async (w: any) => {
        await w.core.update({ wait: true });
        if (w.core.contiguousLength < w.core.length) await w.core.download({ start: 0, end: w.core.length }).done();
      }));
      await this.base.update();
      const now = lengths();
      if (now === last) return;
      last = now;
    }
  }

  on(event: 'update' | 'writable', cb: () => void): () => void;
  on(event: 'truncate', cb: (to: number) => void): () => void;
  on(event: 'update' | 'writable' | 'truncate', cb: ((to: number) => void) | (() => void)): () => void {
    if (event === 'truncate') {
      const listener = cb as (to: number) => void;
      this.truncateListeners.add(listener);
      return () => {
        this.truncateListeners.delete(listener);
      };
    }
    const set =
      event === 'update' ? this.updateListeners : event === 'writable' ? this.writableListeners : null;
    if (set === null) throw new Error(`unknown event: ${String(event)}`);
    const listener = cb as () => void;
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.all([...this.whole.values()].map(session => session.close()));
    this.whole.clear();
    await this.base.close();
  }
}

// ----------------------------------------------------------------------------
// Runtime
// ----------------------------------------------------------------------------

interface NetworkInterface {
  readonly host: string;
  readonly family: number;
  readonly internal: boolean;
}

/**
 * An address another device could reach: not loopback, not link-local, and for
 * IPv6 a global one. A phone in Airplane Mode keeps link-local and private
 * tunnel addresses on interfaces that lead nowhere.
 */
function isReachableAddress({host, family, internal}: NetworkInterface): boolean {
  if (internal) return false;
  if (family === 4) return !host.startsWith('169.254.');
  return /^[23]/.test(host);
}

export class NodeRuntime implements P2PRuntime {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private store!: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private swarm: any = null;
  /** False makes this runtime local-only — see CreateRuntimeOptions.swarm. */
  private wantSwarm = true;
  private storagePath: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private joinedTopics = new Map<string, any>();
  private logs = new Map<string, NodeLog>();
  private bases = new Map<string, NodeBase>();
  /**
   * Announces bases' writers to the peers this runtime replicates with. One
   * for every base it opens, added to every stream it replicates over: with
   * only the store replicating, a new writer's core never reached anyone
   * (multi-writer plan § 6, finding 4).
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly wakeup: any = new ProtomuxWakeup();
  private didCache: Did | null = null;
  /** Connections replicating now. Lifetime: each until it closes. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly peers = new Set<any>();
  private readonly peerListeners = new Set<(count: number) => void>();
  // Cold replicas used only to make flushing incremental — a rebuildable
  // cache beside the main store, never inside a workspace folder.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private captureStore: any = null;
  /** What the workspace's log points to, kept where it can be erased: see values-store.ts. */
  private values: NodeValuesStore | null = null;
  private opened = false;
  private bootstrap: Array<{ host: string; port: number }> | undefined;
  /** The device's swarm, shared with every other workspace open on it. */
  private shared: SharedSwarm | null = null;
  private releaseSwarm: (() => Promise<void>) | null = null;
  /** Names this workspace's channel on a shared connection; see `scope`. */
  private scope: string | undefined;
  /** Connections this runtime has armed, so each is armed once. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private armed = new WeakSet<any>();
  /**
   * The channels this runtime has open on shared connections.
   *
   * Closing a runtime has to close them. The connection belongs to the device
   * and outlives any one workspace, so a channel left behind keeps that
   * workspace's name taken on it: the next runtime for the same workspace —
   * a workspace closed and reopened, or joined after being declined — cannot
   * open its own, and waits on an exchange nothing will answer (#525).
   */
  private channels = new Set<{ close(): void }>();
  private auth: ConnectionAuth | undefined;
  private identitySeed: Uint8Array | undefined;
  private relayOptions: RelayOptions | undefined;
  private relayMeetings: RelayMeeting[] = [];
  private relayPeers: Uint8Array[] = [];
  private relayAllowed = true;
  private relayUrls: string[] | null = null;
  private releaseRelay: (() => void) | null = null;
  private stopWatchingAdmitted: (() => void) | null = null;
  /** What each member reached since this started last answered, by its key: whether it let this device in. */
  private readonly answers = new Map<string, boolean>();
  private refusedAt: number | null = null;
  private readonly refusedListeners = new Set<() => void>();
  /** How to tell an admitted connection why it is being dropped. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly tellRefused = new WeakMap<any, (why: Uint8Array) => void>();

  constructor(opts: CreateRuntimeOptions = {}) {
    this.wantSwarm = opts.swarm !== false;
    const s = opts.storage;
    if (!s || s === ':memory:') {
      this.storagePath = mkdtempSync(join(tmpdir(), 'p2p-runtime-'));
    } else {
      if (!existsSync(s)) mkdirSync(s, { recursive: true });
      this.storagePath = s;
    }
    this.bootstrap = opts.bootstrap;
    this.scope = opts.scope;
    this.auth = opts.auth;
    this.stopWatchingAdmitted = opts.auth?.watchAdmitted?.((key, why) => this.dropPeer(key, why)) ?? null;
    this.relayOptions = opts.relay;
    if (opts.identitySeed && opts.identitySeed.length !== 32) {
      throw new Error(`identitySeed must be 32 bytes, got ${opts.identitySeed.length}`);
    }
    this.identitySeed = opts.identitySeed;
  }

  /** What is added to the names this device's logs are made from: see `storeNameOf`. */
  private storeName = '';

  async ready(): Promise<void> {
    if (this.opened) return;
    // A fixed identitySeed pins the corestore primaryKey (and thus the DID +
    // swarm keypair); otherwise corestore generates a random primaryKey.
    // `unsafe: true` acknowledges that we're supplying the primaryKey
    // ourselves — corestore guards against this by default because reusing a
    // primary key across unrelated stores can be dangerous. Here it's
    // deliberate: a fixed identitySeed is how a peer gets a deterministic DID.
    this.store = this.identitySeed
      ? new Corestore(this.storagePath, {
          primaryKey: b4a.from(this.identitySeed),
          unsafe: true,
        })
      : new Corestore(this.storagePath);
    await this.store.ready();
    openStores.add(this.store);
    this.storeName = await storeNameOf(this.store, this.storagePath);

    // Derive the swarm keypair from the corestore primaryKey so the peer's
    // Noise static identity IS its did:key identity — the same ed25519 key.
    // didFromPublicKey(keyPair.publicKey) is identical to the prior
    // didFromSeed(primaryKey), so the DID value is unchanged; we just stop
    // letting Hyperswarm generate an unrelated key. This binding is what
    // makes topic-layer auth sound: a peer's authenticated connection key
    // matches the DID its membership UCAN is addressed to.
    const primaryKey = this.store.primaryKey as Uint8Array;
    const keyPair = hypercoreCrypto.keyPair(b4a.from(primaryKey)) as {
      publicKey: Uint8Array;
      secretKey: Uint8Array;
    };

    // Local-only runtimes never build one. The keypair above is derived
    // regardless, because the DID comes from the corestore primaryKey — the
    // swarm merely reuses it as its Noise identity.
    if (this.wantSwarm) {
      const held = acquireSwarm(keyPair, this.bootstrap, (conn: unknown) => this.onConnection(conn));
      this.shared = held.shared;
      this.releaseSwarm = held.release;
      this.swarm = held.shared.swarm;
      if (this.relayOptions && this.relayOptions.urls.length > 0) {
        held.shared.relay ??= new RelayManager(held.shared, keyPair);
        const given = this.relayOptions;
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        const runtime = this;
        this.releaseRelay = held.shared.relay.add({
          ...given,
          // Read each round: the workspace's rule can change while it is open.
          get urls() {
            return runtime.relayUsable ? (runtime.relayUrls ?? given.urls) : [];
          },
          peers: () => (this.relayAllowed ? (given.peers?.() ?? this.relayPeers) : []),
          meetings: () => (this.relayAllowed ? this.relayMeetings : []),
        });
      }
    }

    this.didCache = didFromPublicKey(keyPair.publicKey);
    this.opened = true;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private onConnection(conn: any): void {
    // A workspace set to direct connections only takes no part in a relayed
    // one, even one another workspace on this device made.
    if (conn.relayed === true && !this.relayUsable) return;
    // Nor one through a relay other than those the workspace names.
    if (conn.relayed === true && this.relayUrls !== null && !this.relayUrls.includes(conn.relayUrl)) return;
    if (!this.auth) {
      // Open swarm (default): every connection replicates immediately.
      noteAdmitted(this.shared, conn);
      this.admit(conn);
      this.replicate(conn);
      return;
    }
    // Gated: exchange + verify membership proofs before replicating.
    this._gatedReplicate(conn).catch(() => {
      // The connection is not ours to destroy: other workspaces may be
      // replicating over it. An exchange that fails leaves this workspace
      // not admitting this peer, and nothing else (#525).
    });
  }

  // Gate a connection behind the membership-proof exchange. Opens a dedicated
  // `workspace/auth@1` channel on the connection's shared Protomux (the same
  // muxer corestore replicates over), presents our proof, and waits for the
  // peer's. Replicates only on a positive verdict; drops the connection
  // otherwise, or on timeout.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async _gatedReplicate(conn: any): Promise<void> {
    const auth = this.auth!;
    const mux = Protomux.from(conn);
    const requests = auth.requests;
    // A device with no grant has no proof to present. It opens a request
    // channel instead, and the member it reaches decides on that, not on a
    // proof it cannot make (docs/permissions/join-by-link.md § Requests and the gate).
    const asking = requests?.ask === true;

    // Named by the workspace, so two workspaces meeting the same peer over one
    // connection have one channel each rather than colliding on a single one
    // (#525). Without a scope this is the unnamed channel, as before.
    const channelId = this.scope === undefined ? null : sha256(b4a.from(this.scope));

    // A workspace opened later, on either side, opens its channel later — and
    // this side may by then have given up on this connection, because the
    // exchange has a deadline. So answer the remote opening it even then.
    // Without this, whichever device opened its workspace second waits on a
    // gate that has already closed and is told nobody is online.
    //
    // Answered for a peer this side has already admitted, too. The remote
    // opens the channel again only when its own end is new: it closed this
    // workspace and opened it again while the connection stayed up for
    // another one. Its new runtime has not seen this side's proof and its
    // store's channels went with the old one, so the exchange runs again and
    // this side replicates over the connection again. Without it the
    // reopened workspace waits for ever on a peer it is already connected to.
    if (!this.armed.has(conn)) {
      this.armed.add(conn);
      mux.pair({ protocol: 'workspace/auth@1', id: channelId }, () => {
        void this._gatedReplicate(conn).catch(() => {
          /* a failed exchange leaves this workspace not admitting this peer */
        });
      });
    }

    // Nothing to present yet: a device joining from a link builds its runtime
    // before it has found its grant. An empty proof is not a proof, and a peer
    // that refuses one has no reason to ask again — so wait, and come back
    // through `refreshAuth` when there is something to say.
    if (!asking && auth.localProof.length === 0) {
      return;
    }

    const channel = mux.createChannel({
      protocol: 'workspace/auth@1',
      ...(channelId === null ? {} : { id: channelId }),
      onclose: () => this.channels.delete(channel as { close(): void }),
    });
    // This workspace already has a channel on this connection.
    if (channel === null) return;
    this.channels.add(channel);

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      // This workspace gives up on this peer; the connection is left to the
      // workspaces that may still be using it, and the shared swarm drops it
      // if none of them admitted it (#525).
      try {
        channel.close();
      } catch {
        /* already gone */
      }
    }, AUTH_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();

    const closeChannel = () => {
      try {
        channel.close();
      } catch {
        /* already gone */
      }
    };

    // A welcome can arrive before this side has finished verifying the proof
    // that came ahead of it. It is held until then, and dropped with the
    // channel if the proof fails.
    let verified = false;
    let heldWelcome: Uint8Array | null = null;
    // Whether the peer let this device in, held for the same reason: only a member's answer counts.
    let heldAnswer: boolean | null = null;
    const answered = (letIn: boolean) => {
      if (verified) this.noteAnswer(conn, letIn);
      else heldAnswer = letIn;
    };
    // This side's proof has been sent, or couldn't be.
    let presented: Promise<void> = Promise.resolve();
    const deliverWelcome = (bytes: Uint8Array) => {
      try {
        auth.onWelcome?.(conn.remotePublicKey as Uint8Array, bytes);
      } catch {
        /* a bad welcome is the receiver's to report; it does not end the connection */
      }
    };

    const message = channel.addMessage({
      encoding: c.raw,
      onmessage: (remoteProof: Uint8Array) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        Promise.resolve(auth.verify(conn.remotePublicKey as Uint8Array, remoteProof))
          .then((ok) => {
            if (ok) {
              verified = true;
              noteAdmitted(this.shared, conn);
              if (!this.peers.has(conn)) this.shared?.using.set(conn, (this.shared.using.get(conn) ?? 0) + 1);
              this.tellRefused.set(conn, (why) => refusedMessage.send(why));
              this.admit(conn);
              this.replicate(conn);
              // Sent even with nothing to give: it's how the peer knows it was let in.
              welcomeMessage.send(auth.welcome?.() ?? new Uint8Array(0));
              if (heldAnswer !== null) this.noteAnswer(conn, heldAnswer);
              if (heldWelcome !== null) deliverWelcome(heldWelcome);
              heldWelcome = null;
            } else {
              // Refused by THIS workspace. The connection belongs to the
              // device, not to a workspace, and another one may be
              // replicating over it, so only the channel closes (#525).
              // Told why first: the messages go ahead of the close.
              // After this side's own proof, too, which the peer checks before it believes the answer.
              const why = auth.refusal?.(conn.remotePublicKey as Uint8Array) ?? [];
              void presented.then(() => {
                for (const bytes of refusalOf(why)) refusedMessage.send(bytes);
                closeChannel();
              });
            }
          })
          .catch(() => {
            closeChannel();
          });
      },
    });

    // Sent only after this side admits the connection; see above.
    const welcomeMessage = channel.addMessage({
      encoding: c.raw,
      onmessage: (bytes: Uint8Array) => {
        if (bytes.length > MAX_WELCOME_BYTES) return;
        answered(true);
        if (bytes.length === 0) return;
        if (verified) deliverWelcome(bytes);
        else if (heldWelcome === null) heldWelcome = bytes;
      },
    });

    // Why this device was refused or dropped, sent by the peer that did it.
    const refusedMessage = channel.addMessage({
      encoding: c.raw,
      onmessage: (bytes: Uint8Array) => {
        if (bytes.length > MAX_WELCOME_BYTES) return;
        answered(false);
        if (bytes.length === 0) return;
        try {
          auth.onRefused?.(conn.remotePublicKey as Uint8Array, bytes);
        } catch {
          /* the receiver's to judge; it changes nothing here */
        }
      },
    });

    channel.open();
    if (asking) this._openRequestChannel(conn, mux, requests!, timer);
    else if (requests?.accepts?.() === true) {
      // Paired, not opened: the asking device opens it, and only while this
      // workspace answers requests at all.
      mux.pair({ protocol: REQUEST_PROTOCOL, ...(channelId === null ? {} : { id: channelId }) }, () => {
        this._openRequestChannel(conn, mux, requests, timer);
      });
    }
    // A device that is asking presents no proof: sending an empty one would be
    // refused at the gate, and the connection dropped before it could ask.
    if (!asking) {
      // A fresh invocation for this peer: it names it, and lives only long enough to be checked.
      presented = Promise.resolve(auth.present(conn.remotePublicKey as Uint8Array))
        .then((proof) => message.send(proof))
        .catch(() => closeChannel());
    }
  }

  /**
   * Open the request channel on `conn` and hand it to `requests.onChannel`.
   *
   * The connection is never admitted and never replicates: this is the one
   * exchange that happens outside the gate, so it gets its own deadline in
   * place of the gate's and drops the connection when it ends.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private _openRequestChannel(
    conn: any,
    mux: Protomux,
    requests: RequestHandling,
    authTimer: ReturnType<typeof setTimeout>,
  ): void {
    clearTimeout(authTimer);
    // Off the shared swarm's admission deadline too: it drops a connection no
    // workspace admitted within 10 s, and a request is never admitted. Under
    // it a request died while its code was being read, and the asker started
    // again with a new one (an iPhone, 5 Nov). `deadline` below is its limit.
    noteAdmitted(this.shared, conn);
    const using = this.shared?.using;
    using?.set(conn, (using.get(conn) ?? 0) + 1);
    let closed = false;
    const listeners: Array<(bytes: Uint8Array) => void> = [];
    const closers: Array<() => void> = [];
    const end = () => {
      if (closed) return;
      closed = true;
      clearTimeout(deadline);
      for (const cb of closers) cb();
      // The connection is the device's: another workspace may be asking over
      // it, or replicating. Only this one's channel ends, unless it was the last.
      const others = (using?.get(conn) ?? 1) - 1;
      using?.set(conn, others);
      try {
        if (others > 0) channel?.close();
        else conn.destroy();
      } catch {
        /* already gone */
      }
    };
    const deadline = setTimeout(end, REQUEST_TIMEOUT_MS);
    if (typeof deadline.unref === 'function') deadline.unref();

    // Named by the workspace, as the membership exchange is: two asking over one connection have a channel each.
    const id = this.scope === undefined ? null : sha256(b4a.from(this.scope));
    const channel = mux.createChannel({ protocol: REQUEST_PROTOCOL, ...(id === null ? {} : { id }), onclose: () => end() });
    if (channel === null) {
      end();
      return;
    }
    const message = channel.addMessage({
      encoding: c.raw,
      onmessage: (bytes: Uint8Array) => {
        if (closed || bytes.length > MAX_REQUEST_BYTES) return;
        for (const cb of listeners) cb(bytes);
      },
    });
    channel.open();

    requests.onChannel({
      remotePublicKey: conn.remotePublicKey as Uint8Array,
      send: (bytes: Uint8Array) => {
        if (closed) return;
        if (bytes.length > MAX_REQUEST_BYTES) throw new Error('a request message is at most 8192 bytes');
        message.send(bytes);
      },
      onMessage: (cb) => listeners.push(cb),
      onClose: (cb) => closers.push(cb),
      close: end,
    });
  }

  /**
   * Count `conn` as a peer until it closes.
   *
   * Counted at the point THIS device starts replicating, so the number means
   * "peers this device has admitted". A connection this device refused at the
   * gate never appears in it.
   *
   * It is not "peers exchanging blocks", and the difference is visible the
   * moment the two ends disagree. The gate is mutual and each half decides
   * alone: a revoked device is refused by the admin, has no reason to refuse
   * the admin in return — the root is not revoked — and so admits it and
   * counts 1 while nothing replicates in either direction
   * (workspace-sh/workspace#545). A count of 1 means this device said yes,
   * not that anyone said yes back.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private admit(conn: any): void {
    if (this.peers.has(conn)) return;
    this.peers.add(conn);
    this.notifyPeers();
    const forget = () => {
      if (this.peers.delete(conn)) this.notifyPeers();
    };
    if (typeof conn.once === 'function') conn.once('close', forget);
  }

  /** A member answered this device's proof: it let it in, or refused it. The latest from each counts. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private noteAnswer(conn: any, letIn: boolean): void {
    this.answers.set(hex(conn.remotePublicKey as Uint8Array), letIn);
    const refused = [...this.answers.values()].every((yes) => !yes);
    if (refused === (this.refusedAt !== null)) return;
    this.refusedAt = refused ? Date.now() : null;
    for (const cb of this.refusedListeners) cb();
  }

  refusedSince(): number | null {
    return this.refusedAt;
  }

  onRefusedChanged(cb: () => void): () => void {
    this.refusedListeners.add(cb);
    return () => void this.refusedListeners.delete(cb);
  }

  private notifyPeers(): void {
    const count = this.peers.size;
    for (const cb of this.peerListeners) cb(count);
  }

  /**
   * Present this device's proof again, to every peer that has not admitted it.
   *
   * For a proof that arrives after the connection did: joining from a link
   * finds the grant on the DHT while the runtime is already talking to peers.
   * Without this the exchange has already happened, with nothing to present,
   * and neither side has a reason to try again.
   */
  refreshAuth(): void {
    if (this.shared === null || !this.auth) return;
    for (const conn of this.shared.connections) {
      if (this.peers.has(conn)) continue;
      void this._gatedReplicate(conn).catch(() => {
        /* a failed exchange leaves this workspace not admitting this peer */
      });
    }
  }

  async refreshDiscovery(): Promise<void> {
    await Promise.all(
      [...this.joinedTopics.values()].map((discovery: { refresh(): Promise<void> }) =>
        discovery.refresh().catch(() => {
          /* a lookup that fails is the case this exists to retry */
        }),
      ),
    );
  }

  peerCount(): number {
    return this.peers.size;
  }

  peerKeys(): string[] {
    const keys: string[] = [];
    for (const conn of this.peers) {
      const key = (conn as { remotePublicKey?: Uint8Array }).remotePublicKey;
      if (key !== undefined) keys.push(b4a.toString(b4a.from(key), 'hex'));
    }
    return keys;
  }

  setRelayMeetings(meetings: RelayMeeting[]): void {
    this.relayMeetings = meetings;
    this.shared?.relay?.wake();
  }

  setRelayPeers(keys: Uint8Array[]): void {
    this.relayPeers = keys.map((k) => b4a.from(k));
    this.shared?.relay?.wake();
  }

  /**
   * Relays count for this workspace only when the device gave it some and the
   * workspace allows them: the stricter of the two wins.
   */
  private get relayUsable(): boolean {
    return this.relayAllowed && (this.relayOptions?.urls.length ?? 0) > 0;
  }

  setRelayUrls(urls: string[] | null): void {
    const next = urls === null ? null : [...urls];
    if (JSON.stringify(next) === JSON.stringify(this.relayUrls)) return;
    this.relayUrls = next;
    // A relayed connection through a relay the workspace no longer names is
    // dropped; the next round meets the device through one it does.
    if (next === null) return;
    for (const conn of [...this.peers]) {
      if (conn.relayed !== true || next.includes(conn.relayUrl)) continue;
      try {
        conn.destroy();
      } catch {
        /* already gone */
      }
    }
  }

  /**
   * End this workspace's connections to one peer: its membership was revoked
   * while it was connected.
   *
   * The whole connection ends, not only this workspace's channel, because
   * replication runs over the whole connection and closing the channel would
   * leave the logs flowing. Another workspace the same device belongs to
   * meets it again on its next round, and this one's gate refuses it then.
   */
  private dropPeer(remotePublicKey: Uint8Array, why: Uint8Array[]): void {
    const key = hex(remotePublicKey);
    for (const conn of [...this.peers]) {
      const remote = (conn as { remotePublicKey?: Uint8Array }).remotePublicKey;
      if (remote === undefined || hex(remote) !== key) continue;
      // Told why first, then ended gracefully: `end` lets what is already
      // queued, the reason included, reach the device, and refuses anything
      // written after it, so nothing the workspace writes from here on goes
      // out. Destroyed outright if it has not closed in a moment. Should the
      // reason still not arrive, the device's next connection is refused at
      // the gate, which tells it on a channel that stays open.
      const tell = this.tellRefused.get(conn);
      for (const bytes of refusalOf(why)) {
        try {
          tell?.(bytes);
        } catch {
          /* already gone */
        }
      }
      if (this.peers.delete(conn)) this.notifyPeers();
      try {
        conn.end();
      } catch {
        /* already gone */
      }
      const timer = setTimeout(() => {
        try {
          conn.destroy();
        } catch {
          /* already gone */
        }
      }, DROP_GRACE_MS);
      if (typeof timer.unref === 'function') timer.unref();
    }
  }

  setRelayAllowed(allowed: boolean): void {
    if (this.relayAllowed === allowed) return;
    this.relayAllowed = allowed;
    if (this.relayUsable) {
      // Relayed connections it refused may still be open for another workspace.
      for (const conn of this.shared?.connections ?? []) {
        if (conn.relayed === true && !this.peers.has(conn)) this.onConnection(conn);
      }
      return;
    }
    if (allowed) return;
    // Replication runs over the whole connection, so the only way to stop
    // this workspace using a relayed one is to end it. Another workspace that
    // allows relays meets that device again on its next round.
    for (const conn of [...this.peers]) {
      if ((conn as { relayed?: boolean }).relayed !== true) continue;
      try {
        conn.destroy();
      } catch {
        /* already gone */
      }
    }
  }

  peerRoutes(): Record<string, PeerRoute> {
    const routes: Record<string, PeerRoute> = {};
    for (const conn of this.peers) {
      const c = conn as { remotePublicKey?: Uint8Array; relayed?: boolean; rawStream?: { remoteHost?: string | null } | null };
      if (c.remotePublicKey === undefined) continue;
      // Read now, not at admission: the stream a connection runs over can
      // change after it is made.
      const key = b4a.toString(b4a.from(c.remotePublicKey), 'hex');
      // A direct route wins over a relayed one to the same device while both are open.
      if (c.relayed === true && routes[key] !== undefined) continue;
      routes[key] = c.relayed === true ? 'relay' : routeOf(c.rawStream?.remoteHost);
    }
    return routes;
  }

  peerRelays(): Record<string, string> {
    const routes = this.peerRoutes();
    const relays: Record<string, string> = {};
    for (const conn of this.peers) {
      const c = conn as { remotePublicKey?: Uint8Array; relayed?: boolean; relayUrl?: string };
      if (c.remotePublicKey === undefined || c.relayed !== true || typeof c.relayUrl !== 'string') continue;
      const key = b4a.toString(b4a.from(c.remotePublicKey), 'hex');
      // Only where the relay is the route: a direct path to the same device wins.
      if (routes[key] === 'relay' && relays[key] === undefined) relays[key] = c.relayUrl;
    }
    return relays;
  }

  hasNetwork(): boolean {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const interfaces = (this.swarm as any)?.dht?.io?.networkInterfaces?.interfaces as NetworkInterface[] | undefined;
    return interfaces === undefined ? true : interfaces.some(isReachableAddress);
  }

  onNetworkChanged(cb: () => void): () => void {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const dht = (this.swarm as any)?.dht;
    if (!dht) return () => undefined;
    dht.on('network-change', cb);
    return () => dht.off('network-change', cb);
  }

  onPeersChanged(cb: (count: number) => void): () => void {
    this.peerListeners.add(cb);
    return () => {
      this.peerListeners.delete(cb);
    };
  }

  did(): Did {
    if (!this.didCache) throw new Error('Runtime not ready — await ready() first');
    return this.didCache;
  }

  async createLog(named?: string): Promise<Log> {
    if (!this.opened) throw new Error('Runtime not ready');
    const name = named === undefined ? `log/${randomName()}` : `log/${named}${this.storeName}`;
    const core = this.store.get({ name, valueEncoding: 'binary' });
    await core.ready();
    const existing = this.logs.get(b4a.toString(core.key, 'hex'));
    if (existing) {
      await core.close();
      return existing;
    }
    const log = new NodeLog(core);
    this.logs.set(log.key, log);
    return log;
  }

  async openLog(key: LogKey): Promise<Log> {
    if (!this.opened) throw new Error('Runtime not ready');
    const existing = this.logs.get(key);
    if (existing) return existing;
    const core = this.store.get({ key: b4a.from(key, 'hex'), valueEncoding: 'binary' });
    await core.ready();
    const log = new NodeLog(core);
    this.logs.set(key, log);
    return log;
  }

  /** Replicate over an admitted connection: the store, and the bases' writer announcements. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private replicate(conn: any): void {
    const stream = this.store.replicate(conn);
    this.wakeup.addStream(stream);
    this.values?.meet(stream);
    this.replicating.add(stream);
    stream.once('close', () => this.replicating.delete(stream));
  }

  /** Streams the store replicates over now: a values store opened later meets those too. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly replicating = new Set<any>();

  async openValues(key: LogKey, opts: ValuesOptions): Promise<ValuesStore> {
    if (!this.opened) throw new Error('Runtime not ready');
    if (this.values !== null) throw new Error('this runtime has its values store open already');
    const base = this.bases.get(key);
    if (base === undefined) throw new Error('a values store follows a base that is open');
    // Inside the main store's folder: whoever deletes that, or leaves it out of a backup, does the same with this.
    const id = this.scope === undefined ? null : sha256(b4a.from(this.scope));
    this.values = await openValuesStore(join(this.storagePath, 'values'), this.store.primaryKey as Uint8Array, base, id, opts);
    openStores.add(this.values);
    for (const stream of this.replicating) this.values.meet(stream);
    return this.values;
  }

  async createBase(opts: BaseOptions): Promise<MultiLog> {
    if (!this.opened) throw new Error('Runtime not ready');
    const base = new NodeBase(this.store.namespace(`base/${randomName()}`), null, opts, this.wakeup);
    await base.ready();
    this.bases.set(base.key, base);
    return base;
  }

  async openBase(key: LogKey, opts: BaseOptions): Promise<MultiLog> {
    if (!this.opened) throw new Error('Runtime not ready');
    const existing = this.bases.get(key);
    if (existing) return existing;
    // Named by its key, so this device's input core for it is the same one
    // each time the base is opened.
    const base = new NodeBase(this.store.namespace(`base/${key}${this.storeName}`), b4a.from(key, 'hex'), opts, this.wakeup);
    await base.ready();
    this.bases.set(key, base);
    return base;
  }

  async joinTopic(topic: TopicId, opts: { announce?: boolean } = {}): Promise<void> {
    if (!this.opened) throw new Error('Runtime not ready');
    if (this.joinedTopics.has(topic)) return;
    const buf = b4a.from(topic, 'hex');
    if (buf.length !== 32) {
      throw new Error(`Topic must be 32 bytes (64 hex chars), got ${buf.length} bytes`);
    }
    // Deliberately after the length check: the existing validation tests pass
    // a swarmless runtime a bad topic and assert the length message.
    if (this.swarm === null) {
      throw new Error(
        'joinTopic requires a swarm — this runtime was created with `swarm: false` and is local-only',
      );
    }
    const announce = opts.announce !== false;
    const discovery = this.swarm.join(buf, { server: announce, client: true });
    this.joinedTopics.set(topic, discovery);
    await discovery.flushed();
  }

  async putRecord(value: Uint8Array): Promise<string> {
    const { hash } = await this.requireDht().immutablePut(b4a.from(value));
    return b4a.toString(hash, 'hex');
  }

  async getRecord(hash: string): Promise<Uint8Array | null> {
    const target = b4a.from(hash, 'hex');
    if (target.length !== 32) throw new Error(`a record hash is 32 bytes (64 hex chars), got ${target.length}`);
    // HyperDHT checks the value against the hash before returning it.
    const found = await this.requireDht().immutableGet(target);
    return found === null ? null : new Uint8Array(found.value);
  }

  async putSignedRecord(keyPair: RecordKeyPair, value: Uint8Array, seq: number): Promise<void> {
    await this.requireDht().mutablePut(
      { publicKey: b4a.from(keyPair.publicKey), secretKey: b4a.from(keyPair.secretKey) },
      b4a.from(value),
      { seq },
    );
  }

  async getSignedRecord(publicKey: Uint8Array): Promise<SignedRecord | null> {
    // HyperDHT returns only values whose signature verifies against the key.
    const found = await this.requireDht().mutableGet(b4a.from(publicKey), { latest: true });
    return found === null ? null : { value: new Uint8Array(found.value), seq: found.seq };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private requireDht(): any {
    if (!this.opened) throw new Error('Runtime not ready');
    if (this.swarm === null) {
      throw new Error('DHT records require a swarm — this runtime was created with `swarm: false` and is local-only');
    }
    // Asleep, the DHT would leave the caller waiting.
    if (this.shared?.quiet) throw new Error('the DHT is not used on a phone hotspot');
    return this.swarm.dht;
  }

  /** See P2PRuntime.replicates — false when built with `swarm: false`. */
  get replicates(): boolean {
    return this.wantSwarm;
  }

  async leaveTopic(topic: TopicId): Promise<void> {
    const d = this.joinedTopics.get(topic);
    if (!d) return;
    await d.destroy();
    this.joinedTopics.delete(topic);
  }

  private _captureStore(): unknown {
    if (this.captureStore === null) {
      this.captureStore = new Corestore(`${this.storagePath}-capture`);
      openStores.add(this.captureStore);
    }
    return this.captureStore;
  }

  async flushLogToDir(key: LogKey, dir: string): Promise<{ written: number; length: number }> {
    if (!this.opened) throw new Error('Runtime not ready');
    return flushLogToDir(this.store, this._captureStore(), b4a.from(key, 'hex'), dir);
  }

  async hydrateLogFromDir(
    key: LogKey,
    dir: string,
  ): Promise<{ applied: number; skipped: number; length: number }> {
    if (!this.opened) throw new Error('Runtime not ready');
    return hydrateLogFromDir(this.store, b4a.from(key, 'hex'), dir);
  }

  async close(): Promise<void> {
    if (this.values !== null) {
      openStores.delete(this.values);
      await this.values.close().catch(() => {});
      this.values = null;
    }
    for (const base of this.bases.values()) {
      try {
        await base.close();
      } catch {
        /* ignore */
      }
    }
    this.bases.clear();
    // The bases' writer announcements ride channels on connections that other
    // workspaces keep open. Left open, a channel belongs to nobody: the peer
    // stays paired with it, and this workspace, opened again, cannot open its
    // own (one channel per base per connection), so its writes are never
    // announced and never fetched.
    try {
      this.wakeup.destroy();
    } catch {
      /* ignore */
    }
    for (const log of this.logs.values()) {
      try {
        await log.close();
      } catch {
        /* ignore */
      }
    }
    for (const channel of this.channels) {
      try {
        channel.close();
      } catch {
        /* already gone */
      }
    }
    this.channels.clear();
    this.releaseRelay?.();
    this.releaseRelay = null;
    this.stopWatchingAdmitted?.();
    this.stopWatchingAdmitted = null;
    if (this.releaseSwarm) {
      try {
        // Destroys the swarm only when this was the last workspace using it.
        await this.releaseSwarm();
      } catch {
        /* ignore */
      }
      this.releaseSwarm = null;
      this.shared = null;
      this.swarm = null;
    }
    if (this.captureStore) {
      openStores.delete(this.captureStore);
      try {
        await this.captureStore.close();
      } catch {
        /* ignore */
      }
      this.captureStore = null;
    }
    if (this.store) {
      openStores.delete(this.store);
      try {
        await this.store.close();
      } catch {
        /* ignore */
      }
    }
    this.opened = false;
  }

  // --------------------------------------------------------------------------
  // Internal: direct duplex-pipe replication for tests.
  //
  // NOT part of the public P2PRuntime interface. Tests use it to pair two
  // runtimes without standing up the DHT (deterministic, no network).
  // The real apps/node smoke harness uses joinTopic and the actual swarm.
  // --------------------------------------------------------------------------

  // eslint-disable-next-line @typescript-eslint/naming-convention
  __pipeReplicate(other: NodeRuntime): () => Promise<void> {
    if (!this.opened || !other.opened) {
      throw new Error('both runtimes must be ready before piping');
    }
    const a = this.store.replicate(true);
    const b = other.store.replicate(false);
    this.wakeup.addStream(a);
    other.wakeup.addStream(b);
    for (const [runtime, stream] of [[this, a], [other, b]] as const) {
      runtime.values?.meet(stream);
      runtime.replicating.add(stream);
    }
    a.pipe(b).pipe(a);
    return async () => {
      a.destroy();
      b.destroy();
      this.replicating.delete(a);
      other.replicating.delete(b);
    };
  }
}

/**
 * What a store's own logs are named with, made once and kept beside it. Their
 * keys come from the device's identity, which outlives the store: a device
 * whose store is gone, joining a workspace again, is the same device with
 * nothing it wrote before. Were its log there the same log, its first block
 * would be a second first block, and that device could write nothing from then
 * on. A store with logs in it already has them under names with nothing added,
 * and keeps them. (Corestore clears out what it doesn't know as it makes a
 * store, so this is written after.)
 */
async function storeNameOf(store: { list(): AsyncIterable<unknown> }, storage: string): Promise<string> {
  const at = join(storage, 'store-name');
  if (!existsSync(at)) {
    let name = `/${randomName()}`;
    for await (const _ of store.list()) {
      name = '';
      break;
    }
    writeWholeSync(at, name);
  }
  return String(readFileSync(at, 'utf8'));
}

function randomName(): string {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

export async function createRuntime(
  opts: CreateRuntimeOptions = {},
): Promise<P2PRuntime> {
  const r = new NodeRuntime(opts);
  await r.ready();
  return r;
}

export type {
  P2PRuntime,
  Log,
  Did,
  TopicId,
  LogKey,
  CreateRuntimeOptions,
} from './types.ts';
