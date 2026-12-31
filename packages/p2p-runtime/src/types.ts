// Public types for @workspace.sh/p2p-runtime.
//
// Deliberately minimal. The whole point of the interface is that the consuming
// app shouldn't need to know whether it's talking to a Bare worklet (mobile),
// a spawned Node child (macOS), or a stub (web). Only what a P2P log + topic
// looks like.

import type { PeerRoute } from './route.ts';

/** Stable peer identity. Today: `did:key:z…`. */
export type Did = `did:key:${string}`;

/** Hex-encoded discovery topic. 32 bytes, hashed from a stable string. */
export type TopicId = string;

/** Hex-encoded log public key. */
export type LogKey = string;

/** Append-only log. Reads at most `length` blocks; writes append. */
export interface Log {
  /** Public key of the log, hex-encoded. */
  readonly key: LogKey;
  /** Whether this peer can append. False for replicated peer logs. */
  readonly writable: boolean;
  /** Current length (in blocks) as observed locally. */
  readonly length: number;
  /**
   * Length of the verified prefix starting at block 0 — i.e. how far the log
   * can be read without waiting on a peer.
   *
   * This differs from `length` whenever a block is missing or was rejected:
   * hydrating a transport folder with a corrupt message file leaves exactly
   * that shape. Reading past it blocks until some peer supplies the block,
   * which for a local-only or offline log is forever.
   *
   * Optional so implementations without the notion (fakes, stubs) are
   * unaffected; absent means "the whole log is readable".
   */
  readonly contiguousLength?: number;
  /** Blocks appended since this log was opened that no connected peer is known to have. */
  readonly unshared?: number;

  /** Append a single block. Returns the new length. Writable logs only. */
  append(block: Uint8Array): Promise<number>;

  /** Read block at the given index. */
  get(index: number): Promise<Uint8Array>;

  /** Subscribe to "new block appeared" events. Returns an unsubscribe fn. */
  on(event: 'append', cb: () => void): () => void;

  /**
   * Download every block of this log as it becomes available, from now on,
   * and call `onReadable` whenever more of it can be read locally. Returns a
   * function that stops both.
   *
   * A replica does not fetch a block until something asks for it, and
   * `append` only says the log got LONGER: a reader that stops at
   * `contiguousLength` would otherwise never see a block it has not already
   * fetched. The key delivery log needs this, since a member must hold every
   * revocation to refuse the device it names (workspace-sh/workspace#545).
   *
   * Optional: absent means every block is already local, as for fakes.
   */
  keepDownloaded?(onReadable: () => void): () => void;

  /**
   * Learn the longest length a connected peer has, and download up to it.
   * Resolves with the length this device now holds.
   *
   * Hypercore's own `update({ wait: true })`: it asks the connected peers
   * rather than waiting for an append that may never come, which is what a
   * run-once sync needs to know it is caught up.
   *
   * Optional: absent means there are no peers to ask, as for fakes.
   */
  catchUp?(): Promise<number>;

  /**
   * Download these blocks as connected peers can supply them, until all are
   * here or the returned function is called. Optional: absent means every
   * block is already local, as for fakes.
   */
  keepBlocks?(blocks: readonly number[]): () => void;

  /** Whether all these blocks are on this device. Optional, as above. */
  hasBlocks?(blocks: readonly number[]): Promise<boolean>;

  /** Release this log handle. */
  close(): Promise<void>;
}

/** Blocks one after another in a values log: one value's, or several values'. */
export interface ValueRange {
  readonly first: number;
  readonly count: number;
}

/**
 * One writer's values (values-store.ts): what the workspace's log points to
 * rather than holds, so that it can be erased. Unlike a `Log`, blocks are
 * fetched only when named, reading never waits, and blocks can be cleared.
 */
export interface ValuesLog {
  readonly key: LogKey;
  /** Whether it is this device's own. */
  readonly writable: boolean;
  readonly length: number;
  /** Blocks appended since it was opened, still here, that no peer has been sent. */
  readonly unshared: number;
  /** Whether something cleared is still in the folder, which couldn't be written to. */
  readonly clearing: boolean;
  /** Append blocks one after another, each under 4,096 bytes. Returns the first one's index. */
  append(blocks: readonly Uint8Array[]): Promise<number>;
  /** A block, or null when it isn't on this device: it is never waited for. */
  get(index: number): Promise<Uint8Array | null>;
  /** Whether all of a range is on this device, and whether any of it is. */
  has(range: ValueRange): Promise<boolean>;
  holdsAny(range: ValueRange): Promise<boolean>;
  /** Everything to fetch and keep. Replaces the last list; a block that arrives and isn't in it is cleared. */
  want(ranges: readonly ValueRange[]): void;
  /**
   * Erase blocks from this device: cleared, their bytes compacted away, and
   * the folder's files that hold them deleted. Carried on with at the next
   * open if the process stops.
   */
  clear(ranges: readonly ValueRange[]): Promise<void>;
  /** Delete the folder's files that hold any of these. False when the folder can't be written to. */
  dropFiles(ranges: readonly ValueRange[]): Promise<boolean>;
  /** Take in the folder's files of these values that this device lacks. Returns how many it could. */
  readFolder(live: readonly ValueRange[]): Promise<number>;
  /** Write the folder's files of these values that it lacks and this device has. Returns how many. */
  writeFolder(live: readonly ValueRange[]): Promise<number>;
  /** Hear of each block that arrives from a peer. */
  onArrived(cb: (index: number) => void): () => void;
}

export interface ValuesStore {
  /** This device's own values log of that name: the same one each time. */
  create(name: string): Promise<ValuesLog>;
  open(key: LogKey): Promise<ValuesLog>;
}

export interface ValuesOptions {
  /** Where the folder's copy is kept, a directory for each log; null for none. */
  dir: string | null;
  /**
   * Resolves once this device has cleared everything its base says to. Asked
   * on each connection when the base has got as far as the peer's: values are
   * lent to the peer after that, and not before.
   */
  settled(): Promise<void>;
}

/** A P2P runtime — created once per app, owns identity + storage + swarm. */
export interface P2PRuntime {
  /**
   * False when this runtime cannot replicate — created with `swarm: false`,
   * or a platform stub. Callers should skip `joinTopic` rather than let it
   * throw; absent means "yes", so existing runtimes are unaffected.
   */
  readonly replicates?: boolean;

  /** Resolves once the runtime is ready to serve calls. */
  ready(): Promise<void>;

  /** This peer's stable identity. */
  did(): Did;

  /**
   * Create a new writable log. Returns the `LogKey` (hex public key). A `name`
   * gives the same log each time it is asked for on this device.
   */
  createLog(name?: string): Promise<Log>;

  /** Open an existing log by key. Read-only if this peer is not the writer. */
  openLog(key: LogKey): Promise<Log>;

  /**
   * Create a multi-writer base (Autobase): this device is its first writer and
   * its only indexer. Optional; a runtime without bases leaves it undefined.
   */
  createBase?(opts: BaseOptions): Promise<MultiLog>;

  /** Open an existing base by its key. Writable once its writers add this device. */
  openBase?(key: LogKey, opts: BaseOptions): Promise<MultiLog>;

  /**
   * Open the store for the values that the base `key` (already open) points
   * to. Once for each runtime. Optional, like bases.
   */
  openValues?(key: LogKey, opts: ValuesOptions): Promise<ValuesStore>;

  /**
   * Join a discovery topic. Replicates any logs the runtime knows about.
   *
   * `announce: false` looks the topic up without telling the DHT this device
   * is on it: what a device asking to join a workspace does, so that only the
   * admins answering requests are findable there, and two askers never meet
   * (docs/permissions/join-by-link.md § Requests and the gate).
   */
  joinTopic(topic: TopicId, opts?: { announce?: boolean }): Promise<void>;

  /** Leave a discovery topic. */
  leaveTopic(topic: TopicId): Promise<void>;

  /**
   * How many peers this runtime is replicating with now: connections that
   * passed the membership gate, or every connection on an ungated swarm.
   * Optional; absent means the runtime does not count.
   */
  peerCount?(): number;

  /**
   * The Noise static keys of those peers, hex, in no particular order.
   *
   * Each was proven by the handshake, so this says WHICH devices are
   * replicating rather than only how many — which is what a slow or missing
   * connection needs to be diagnosed at all (workspace-sh/workspace#505), and
   * what tells two peers apart when several could be either.
   *
   * Optional, like `peerCount`: absent means the runtime does not track them.
   */
  peerKeys?(): string[];

  /**
   * How each of those peers is reached, by the same hex key: over a private
   * address (`local`), a public one (`internet`), or not known. For
   * diagnostics only; nothing decides on it. Optional, like `peerKeys`.
   */
  peerRoutes?(): Record<string, PeerRoute>;

  /**
   * Which relay each relayed peer is reached through, by the same hex key:
   * the relay's URL. Only peers whose route is `relay` appear. Optional, like
   * `peerRoutes`.
   */
  peerRelays?(): Record<string, string>;

  /**
   * Present this device's membership proof again to peers that have not
   * admitted it, for a proof that arrives after the connection did — joining
   * from a link finds its grant while the runtime is already connected.
   * Optional; absent means the runtime presents its proof once.
   */
  refreshAuth?(): void;

  /**
   * Look for peers on the joined topics again.
   *
   * A lookup that finds nobody is not proof that nobody is there: a device
   * that has just come online, or one behind a network that took time to
   * settle, is found by a later lookup rather than the first. Measured on the
   * public DHT: three joins in a row failed after about 100 s each, and the
   * seven that followed — nothing having changed on either side — connected in
   * 5 to 9 s (workspace-sh/workspace#505).
   *
   * Optional; absent leaves discovery to the swarm's own schedule.
   */
  refreshDiscovery?(): Promise<void>;

  /**
   * The devices to meet through a relay when no direct connection to them
   * comes, by identity public key: see `CreateRuntimeOptions.relay`. Replaces
   * the last list. Optional; absent where the runtime has no relay client.
   */
  setRelayPeers?(keys: Uint8Array[]): void;

  /**
   * Meet devices at a relay under a key both sides know (64 hex characters),
   * for ones that don't know each other yet: `serve` waits there for any that
   * come, `reach` goes to one that waits. Replaces the last list. A connection
   * it makes is offered as any other is, and has the same gate to pass.
   * Optional; absent where the runtime has no relay client.
   */
  setRelayMeetings?(meetings: RelayMeeting[]): void;

  /**
   * Whether this runtime replicates over relayed connections at all. False
   * makes it refuse them, including ones made for another workspace on the
   * same device, and drop the ones it has. True by default. Optional, like
   * `setRelayPeers`.
   */
  setRelayAllowed?(allowed: boolean): void;

  /**
   * The only relays to use for this workspace, in place of the device's own
   * list: an organisation that runs its own and wants no other. Null goes back
   * to the device's list. A device given no relays still uses none. Optional.
   */
  setRelayUrls?(urls: string[] | null): void;

  /**
   * Whether this device has a network to reach anyone on: an address other
   * than loopback or link-local. Optional; absent means it isn't known.
   */
  hasNetwork?(): boolean;

  /** Hear when the device's network interfaces change. Returns an unsubscribe. Optional, as above. */
  onNetworkChanged?(cb: () => void): () => void;

  /** Hear when `peerCount` changes. Returns an unsubscribe. Optional, as above. */
  onPeersChanged?(cb: (count: number) => void): () => void;
  /**
   * Since when every member reached has refused this device, epoch ms: the
   * latest answer from each one since the runtime started, none of them
   * having let it in. Null once any does, and while none has been reached.
   *
   * What was seen, not proof of anything: a member refuses whatever proof
   * doesn't check, a removed device's among others. Only members are
   * believed (their own proof has verified), so nobody outside the workspace
   * can make a device think it was turned away.
   */
  refusedSince?(): number | null;
  /** Hear when `refusedSince()` begins or ends. Returns an unsubscribe. */
  onRefusedChanged?(cb: () => void): () => void;

  /**
   * Flush a log to its transport-form directory
   * (`.workspace/store/v1/<log-key>`) — workspace-format.md § `store/`,
   * ADR 0003. Optional: implemented by runtimes that own a corestore.
   */
  flushLogToDir?(key: LogKey, dir: string): Promise<{ written: number; length: number }>;

  /** Replay a transport-form directory into a log. Optional, as above. */
  hydrateLogFromDir?(
    key: LogKey,
    dir: string,
  ): Promise<{ applied: number; skipped: number; length: number }>;

  /**
   * Store `value` on the DHT under the hash of its bytes, and return that hash
   * (hex). Optional: runtimes with a swarm. DHT nodes keep a record for up to
   * 48 hours, and publishing it again keeps it.
   */
  putRecord?(value: Uint8Array): Promise<string>;

  /** The value stored under `hash` (hex), checked against the hash, or null. */
  getRecord?(hash: string): Promise<Uint8Array | null>;

  /**
   * Store `value` on the DHT under `keyPair`'s public key, signed by it. `seq`
   * must be greater than any earlier publish's under that key.
   */
  putSignedRecord?(keyPair: RecordKeyPair, value: Uint8Array, seq: number): Promise<void>;

  /** The latest value stored under `publicKey`, its signature checked, or null. */
  getSignedRecord?(publicKey: Uint8Array): Promise<SignedRecord | null>;

  /** Tear down. After close() the runtime is unusable. */
  close(): Promise<void>;
}

/** An ed25519 keypair in sodium form: 32-byte public key, 64-byte secret key. */
export interface RecordKeyPair {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

/** A signed DHT record as fetched. */
export interface SignedRecord {
  value: Uint8Array;
  seq: number;
}

/**
 * Connect-time authentication hook (topic-layer auth, #10).
 *
 * When set, the runtime gates replication behind a proof exchange: on each
 * swarm connection it presents `localProof` to the remote peer and calls
 * `verify` with the remote's proof. Replication proceeds only if `verify`
 * returns true; otherwise the connection is dropped.
 *
 * The runtime stays UCAN-agnostic — it just moves opaque proof bytes over the
 * connection and defers the decision to `verify`. The actual membership logic
 * (bind proof to the authenticated key, validate the UCAN chain to the
 * workspace root, check revocation) lives in `@workspace.sh/portable-bootstrap`'s
 * `verifyMembership`, which you wrap into `verify`.
 */
export interface ConnectionAuth {
  /**
   * This peer's membership, as it holds it (a chain of delegations to its own
   * DID, in a UCAN container). Empty until it has one: nothing is presented then.
   */
  localProof: Uint8Array;
  /**
   * What to present to one remote peer: a fresh `/workspace/connect`
   * invocation naming that peer, with `localProof`'s chain as its proofs. It
   * expires in moments and is never accepted twice.
   */
  present(remotePublicKey: Uint8Array): Uint8Array | Promise<Uint8Array>;
  /**
   * Decide whether to accept a connection. `remotePublicKey` is the remote
   * peer's Noise static key (32-byte ed25519), authenticated by the handshake
   * — the trust anchor the proof must bind to. Return true to replicate.
   */
  verify(remotePublicKey: Uint8Array, remoteProof: Uint8Array): boolean | Promise<boolean>;
  /**
   * What to send a connection once this peer has admitted it: the workspace's
   * manifest and attestation, for a peer that joined from a link and holds
   * neither. Null, or absent, tells it only that it was let in.
   */
  welcome?(): Uint8Array | null;
  /**
   * Hands the auth a way to end this workspace's connections to one peer, for
   * when what it admitted that peer on stops holding: a revocation learnt
   * after the connection was made. The gate decides only when a connection
   * opens, so without this a revoked peer stays connected, and keeps
   * receiving writes, until it next reconnects. Called once when the runtime
   * starts; returns what stops it. Absent never drops anyone.
   */
  watchAdmitted?(drop: (remotePublicKey: Uint8Array, why: Uint8Array[]) => void): () => void;
  /**
   * Why a connection was refused, for the peer that was: sent to it before
   * its channel closes, one message each. The workspace sends the signed
   * revocations its chain runs through, so a revoked device learns it was
   * revoked even though it is cut off before that block replicates to it.
   * Called after `verify` returns false. Absent, or empty, tells it only
   * that it was refused.
   */
  refusal?(remotePublicKey: Uint8Array): Uint8Array[];
  /**
   * Receives what a peer sent as its reason for refusing or dropping this
   * device. Unverified as it arrives: the receiver checks it before believing
   * it. Absent ignores reasons.
   */
  onRefused?(remotePublicKey: Uint8Array, why: Uint8Array): void;
  /**
   * Receives what a connection sent as its welcome, only once that
   * connection's proof has verified. Absent ignores welcomes.
   */
  onWelcome?(remotePublicKey: Uint8Array, welcome: Uint8Array): void;
  /**
   * How a device with no grant asks to join, and how an admin hears it
   * (docs/permissions/join-by-link.md § Requests and the gate). Absent means this device
   * neither asks nor listens, which is every device by default.
   */
  requests?: RequestHandling;
}

/**
 * A request channel: bytes both ways over a connection that has NOT passed the
 * gate. Nothing replicates over it and the peer is never counted; all it
 * carries is the exchange that decides whether to seal the asking device a
 * grant.
 */
export interface RequestChannel {
  /** The remote's Noise static key, proven by the handshake. */
  readonly remotePublicKey: Uint8Array;
  /** Send one message. Refused above `MAX_REQUEST_BYTES`. */
  send(bytes: Uint8Array): void;
  /** Called for each message the remote sends. Longer ones are dropped. */
  onMessage(cb: (bytes: Uint8Array) => void): void;
  /** Called when the channel ends, however it ended. */
  onClose(cb: () => void): void;
  /** End the request and drop the connection. */
  close(): void;
}

/** Whether this device asks to join, answers those who ask, or neither. */
export interface RequestHandling {
  /**
   * This device is asking. It presents no proof — it has none — and opens a
   * request channel on each connection instead.
   */
  ask?: boolean;
  /**
   * Whether this device answers requests right now, asked per connection so a
   * workspace can be switched back off. Absent or false: the request protocol
   * is never paired, and a connection that presents no proof is dropped on the
   * usual timeout.
   */
  accepts?(): boolean;
  /** A request channel, opened by this device or by the remote. */
  onChannel(channel: RequestChannel): void;
}

/** The largest request message either side accepts: a name, a nonce, or a sealed grant. */
export const MAX_REQUEST_BYTES = 8192;

/** How long a request may stay open before the connection is dropped. */
export const REQUEST_TIMEOUT_MS = 10 * 60_000;

/** Options passed to the per-platform factory. */
export interface CreateRuntimeOptions {
  /**
   * Whether to stand up a Hyperswarm for peer discovery and replication.
   * Defaults to true.
   *
   * When false the runtime is LOCAL-ONLY: logs, `did()`, flush and hydrate all
   * work exactly as before, and `joinTopic` throws rather than silently doing
   * nothing. `bootstrap` and `auth` have no effect.
   *
   * Worth turning off wherever nothing will replicate — the whole offline test
   * suite, and any flush-only path. A Hyperswarm binds a UDP socket that
   * survives `destroy()` (upstream, see #254), so a process that creates one
   * cannot exit; and paying for a DHT node to copy a folder is waste even
   * without that bug.
   */
  swarm?: boolean;

  /**
   * Storage location.
   * - On Node/macOS: a filesystem path. `:memory:` falls back to an OS tempdir.
   * - On mobile: passed through to BareKit's persistent storage area.
   * - On web: ignored (the web runtime is a stub today).
   */
  storage?: string;

  /**
   * Which workspace this runtime is for, as an opaque string.
   *
   * A device runs one runtime per open workspace but has one identity, so two
   * of them meet the same peer over ONE connection. The scope keeps their
   * membership exchanges apart on it: each opens its own channel, named by
   * this, and a proof for another workspace is a different conversation rather
   * than a failure (workspace-sh/workspace#525).
   *
   * Absent: the runtime uses the unnamed channel, which is what a device with
   * a single workspace has always done.
   */
  scope?: string;

  /**
   * DHT bootstrap nodes for Hyperswarm. When set, the runtime uses these
   * instead of the public Hyperswarm DHT — useful for tests, self-hosted
   * orgs running a private DHT, or simulated multi-peer environments that
   * shouldn't emit traffic to the public internet.
   *
   * Each entry is `{ host, port }`. Pass at least one; the DHT will use
   * the others as backups.
   *
   * See `docs/network/discovery-layers.md` for the broader local-first /
   * LAN / WAN discovery story this fits into.
   */
  bootstrap?: Array<{ host: string; port: number }>;

  /**
   * 32-byte seed fixing this peer's identity. When set, the corestore
   * primaryKey and the swarm keypair both derive from it, so the peer's
   * `did:key` is deterministic and known ahead of `ready()` —
   * `didFromSeed(identitySeed)`. When unset, corestore generates a random
   * primaryKey (a fresh identity each run).
   *
   * Needed when a caller must know its own DID before the runtime starts —
   * e.g. to mint a membership proof addressed to it (see `auth`). Also the
   * seam for persistent identity once the spike grows one.
   */
  identitySeed?: Uint8Array;

  /**
   * Connect-time authentication (topic-layer auth, #10). When set, the
   * runtime gates replication behind a membership-proof exchange on every
   * swarm connection. When unset (the default), any peer on the topic can
   * connect and replicate — the spike's behaviour to date.
   */
  auth?: ConnectionAuth;

  /**
   * Meet devices through a blind relay when no direct connection to them
   * comes: see `src/relay.ts`. Unset, the runtime never uses a relay.
   * Ignored by a runtime without a swarm.
   */
  relay?: RelayOptions;
}

export interface RelayMeeting {
  key: string;
  role: 'serve' | 'reach';
}

export interface RelayOptions {
  /** Relays to try, in order: base URLs such as wss://relay.example. */
  urls: string[];
  /**
   * The devices this runtime expects to meet, by their identity public keys.
   * Asked each round, so it can grow as the workspace learns of devices.
   * Unset, the runtime meets those given to `setRelayPeers`.
   */
  peers?(): Uint8Array[];
  /** Where to meet devices not known yet, asked each round: see `setRelayMeetings`. */
  meetings?(): RelayMeeting[];
  /**
   * How long a device gets to connect directly before the relay is tried.
   * Default 20 s. Ends early once the swarm has found the device and a direct
   * attempt to it has failed.
   */
  graceMs?: number;
  /** Opens a WebSocket; the platform's global one by default. */
  socket?: (url: string) => unknown;
}

// ----------------------------------------------------------------------------
// Multi-writer bases (Autobase): workspace-sh/workspace docs/internal/multi-writer-plan.md
// ----------------------------------------------------------------------------

/** One writer's block, as `apply` sees it after linearisation. */
export interface BaseNode {
  /** The block, decrypted. Null for Autobase's own acknowledgements. */
  readonly value: Uint8Array | null;
  /** The writer's input core key, hex. */
  readonly from: LogKey;
  /** Its position in that writer's core, counted from 1. */
  readonly length: number;
  /** The nodes it directly referenced: what the writer had seen. */
  readonly heads: ReadonlyArray<{ readonly key: LogKey; readonly length: number }>;
  /** Appended by a device that was not (yet) a writer. */
  readonly optimistic: boolean;
}

/** What `apply` may change besides the view. */
export interface BaseHost {
  addWriter(key: LogKey, opts: { indexer: boolean }): Promise<void>;
  removeWriter(key: LogKey): Promise<void>;
  /** Accepts an optimistic block from `key`: without it, the block is not applied. */
  ackWriter(key: LogKey): Promise<void>;
}

/** A view `apply` builds: a list of blocks, rebuilt when the order changes. */
export interface BaseView {
  readonly length: number;
  get(index: number): Promise<Uint8Array>;
  append(block: Uint8Array): Promise<void>;
}

/**
 * How a base turns its writers' blocks into its view. It must be deterministic
 * and read nothing but `nodes` and `view`: Autobase undoes and reapplies it when
 * new blocks reorder old ones.
 */
export type BaseApply = (
  nodes: readonly BaseNode[],
  views: { readonly data: BaseView; readonly system: BaseView },
  host: BaseHost,
) => Promise<void>;

export interface BaseOptions {
  /** 32 bytes. The whole base (every writer's blocks, and the view) is encrypted with it. */
  encryptionKey: Uint8Array;
  apply: BaseApply;
}

/** How much of one writer's log a base has taken in: up to `length`. */
export interface BaseHead {
  readonly key: LogKey;
  readonly length: number;
}

/** A multi-writer log: every writer's blocks in one agreed order. */
export interface MultiLog {
  /** The base's key, hex: its first writer's input core. */
  readonly key: LogKey;
  /** This device's input core, hex. */
  readonly localWriterKey: LogKey;
  /** Blocks of this device's input core that no connected peer holds yet. Absent where it can't tell. */
  readonly unshared?: number;
  /** Whether this device's blocks are applied without being acknowledged. */
  readonly writable: boolean;
  /** The data view's length. */
  readonly length: number;
  /** A block of the data view. */
  get(index: number): Promise<Uint8Array>;
  /** The system view's length: who may write, as `apply` recorded it. */
  readonly systemLength: number;
  /** A block of the system view. */
  getSystem(index: number): Promise<Uint8Array>;
  /**
   * How many of the system view's blocks, from the first, this device holds
   * now: reading those never waits on the network. A view caught up from a
   * peer can know its length before it holds every block.
   */
  readonly systemHeld?: number;
  /**
   * Whether a block of a view is on this device, so reading it waits for
   * nobody. Asked block by block: a view this device has built and not yet
   * written out counts none of it as held from the first. Absent where every
   * block is.
   */
  holds?(view: 'data' | 'system', index: number): Promise<boolean>;
  /** Where the base has got to: the last block taken in of each writer no other block follows. Absent for fakes. */
  heads?(): BaseHead[];
  /** Whether the base has taken in every one of these. */
  includes?(heads: readonly BaseHead[]): Promise<boolean>;
  /**
   * Append a block to this device's input core. `optimistic` appends one
   * before this device is a writer; `apply` decides whether it counts.
   * Several are written together, or not at all.
   */
  append(block: Uint8Array | readonly Uint8Array[], opts?: { optimistic?: boolean }): Promise<void>;
  /** Bring the view up to date with what has been received. */
  update(): Promise<void>;
  /**
   * Learn how long each writer's core is from the connected peers, download
   * up to it, and apply it. Resolves when a round brings nothing new, so a
   * writer the system view adds along the way is caught up too.
   *
   * Optional: absent means there are no peers to ask, as for fakes.
   */
  catchUp?(): Promise<void>;
  /**
   * How much of the data view, from the first block, the indexers have
   * signed: final, never reordered. Absent where it can't tell (fakes): then
   * nothing is known to be final.
   */
  readonly signedLength?: number;
  /** `update`: the view changed. `writable`: this device became, or stopped being, a writer. */
  on(event: 'update' | 'writable', cb: () => void): () => void;
  /**
   * `truncate`: the data view was rewritten from block `to` on, as writers'
   * blocks were reordered while being merged. A reader holding blocks from
   * `to` on reads them again.
   */
  on(event: 'truncate', cb: (to: number) => void): () => void;
  close(): Promise<void>;
}
