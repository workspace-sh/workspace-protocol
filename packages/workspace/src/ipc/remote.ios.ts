// Mobile-path RemoteWorkspace — runs the child inside a Bare worklet
// (`react-native-bare-kit`) instead of spawning a process. Same protocol,
// same child code; only the transport differs.
//
// Serves iOS AND Android: both use the same binding, so there is one file
// rather than two that start identical and drift.
//
// Imported by explicit path (`@workspace.sh/workspace/remote-ios`) rather
// than relying on Metro's moduleSuffixes, matching how the macOS entry avoids
// depending on bundler-specific suffix behaviour through a package's exports.
//
// Integration checklist:
//   1. `npm i react-native-bare-kit` and rebuild the dev client — this is a
//      native module, so a JS-only reload will not pick it up.
//   2. Bundle the worklet with `yarn mobile:p2p:bundle`.
//      It must be THIS package's worklet entry (./worklet-bin.ts), not
//      @workspace.sh/p2p-runtime's — that one serves the Log-level protocol
//      and would reject every request RemoteWorkspace sends (#243). The
//      script also needs --preset mobile (ios-arm64 alone excludes the
//      simulator) and --imports, for the builtins node_modules reaches for.
//      The caller owns asset loading (`loadBundle`), which differs between
//      Expo, bare React Native, and a test harness.
//   3. `storage` is REQUIRED, as on macOS — see docs/format/workspace-format.md
//      invariant 4: corestore storage must never default into a folder that
//      might be cloud-synced.

import { deviceRelaysParam } from '../relays.ts';
import { BareTransport, type BareWorklet } from '@workspace.sh/p2p-runtime/ipc/ios';
import { RemoteOwnSharing, RemoteWorkspace } from './remote-base.ts';
import type { AskStage, BootstrapNode, FormLinkParams, FormLinkResult, JoinStage, WireGrant } from './protocol.ts';

/**
 * A `bare-pack` bundle: where its file is, or its bytes or source. Give the
 * file wherever there is one. Bare then reads it itself, while bytes handed
 * over stay in the app's memory beside Bare's own copy for as long as the
 * worklet runs.
 */
export type WorkletBundle = { file: string } | ArrayBuffer | Uint8Array | string;

/**
 * How to start the worklet, when one is needed. Called only when no worklet is
 * running: every open workspace shares one (see below), so a host builds a
 * `new Worklet()` here rather than per call.
 */
export interface WorkletSource {
  /** Returns a `new Worklet()` from `react-native-bare-kit`. */
  createWorklet: () => BareWorklet;
  /** The packed bundle, asked for only when the worklet starts. */
  loadBundle: () => Promise<WorkletBundle>;
}

export interface RemoteWorkspaceMobileCreateOptions extends WorkletSource {
  folder: string;
  name?: string;
  /** Fixes the workspace's root identity. Omit for a random one, as every real caller should (#317). */
  rootSeed?: Uint8Array;
  /** The creator's device identity. Not the same thing as `rootSeed`. */
  identitySeed?: Uint8Array;
  storage: string;
  /** Private DHT bootstrap nodes. Omit for the public DHT (production). */
  bootstrap?: BootstrapNode[];
}

export interface RemoteWorkspaceMobileOpenOptions extends WorkletSource {
  folder: string;
  identitySeed: Uint8Array;
  /** The workspace's root seed, on the device that created it: the handle is then an admin. */
  rootSeed?: Uint8Array;
  /** Also when an earlier version made it: for a person's own record alone. See WorkspaceOpenOptions. */
  earlier?: boolean;
  storage: string;
  bootstrap?: BootstrapNode[];
}

export interface RemoteWorkspaceMobileJoinOptions extends WorkletSource {
  /** `workspace://v1/<id>`, as any member shares it. */
  link: string;
  /** Where to make the workspace folder. */
  folder: string;
  identitySeed: Uint8Array;
  storage: string;
  bootstrap?: BootstrapNode[];
  /** This device's grant, when a linked device already made one: the DHT is not asked. */
  grant?: WireGrant;
  /** How long to look for this device's grant and for a member to let it in. */
  timeoutMs?: number;
  /** How long to wait for a member once the grant is found; `null` waits until `signal` aborts. */
  waitForMemberMs?: number | null;
  /** Told each stage as the join reaches it (#499). */
  onProgress?: (stage: JoinStage) => void;
  /** Aborting stops the join with `JOIN_CANCELLED` (#499). */
  signal?: AbortSignal;
}

export interface RemoteWorkspaceMobileAskOptions extends WorkletSource {
  /** `workspace://v1/<id>`: the plain link, no invite needed. */
  link: string;
  /** Where to make the workspace folder. */
  folder: string;
  identitySeed: Uint8Array;
  /** What to call this device in the request. The asker's own words. */
  name: string;
  /** A bearer invite from the link's `#invite=` fragment, in the link's own spelling. See remote.macos.ts. */
  invite?: string;
  /** Ask into a copy of this workspace already in `folder`, keeping its documents. See WorkspaceAskOptions. */
  again?: boolean;
  /** Also when an earlier version made it: for a person's own record alone. See WorkspaceOpenOptions. */
  earlier?: boolean;
  storage: string;
  bootstrap?: BootstrapNode[];
  /** How long to wait for an admin to accept. Default: ten minutes. */
  timeoutMs?: number;
  onStage?: (stage: AskStage) => void;
  /** The six digits, the moment they exist. */
  onCode?: (code: string) => void;
  /** Aborting stops the ask with `JOIN_CANCELLED`. */
  signal?: AbortSignal;
}

// ---------------------------------------------------------------------------
// One worklet, many workspaces
// ---------------------------------------------------------------------------
//
// As on macOS (#530): the worklet holds every open workspace, keyed by handle,
// over one swarm and one device keypair. A worklet per workspace would put two
// swarms with the same device key on the network, and each gate would refuse
// and destroy the other's connection (#525). The worklet outlives any single
// workspace and goes with the app.

let shared: BareTransport | null = null;
let starting: Promise<BareTransport> | null = null;

async function sharedTransport(source: WorkletSource): Promise<BareTransport> {
  // A worklet that has ended is not reusable; start a new one rather than
  // failing every later call until the app restarts.
  if (shared !== null && !shared.closed) return shared;
  // Concurrent opens must not start two worklets.
  if (starting !== null) return starting;

  starting = (async () => {
    try {
      const worklet = source.createWorklet();
      const bundle = await source.loadBundle();
      const inFile = typeof bundle === 'object' && 'file' in bundle;
      const transport = new BareTransport({ worklet, ...(inFile ? { filename: bundle.file } : {}) });
      await transport.start(inFile ? null : bundle);
      shared = transport;
      return transport;
    } finally {
      starting = null;
    }
  })();
  return starting;
}

/** End the shared worklet, for tests and for a deliberate teardown. Not called on workspace close. */
export async function closeSharedTransport(): Promise<void> {
  const transport = shared;
  shared = null;
  starting = null;
  if (transport !== null && !transport.closed) await transport.close();
}

function bytesToHex(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i]!.toString(16).padStart(2, '0');
  return s;
}

export async function createWorkspace(opts: RemoteWorkspaceMobileCreateOptions): Promise<RemoteWorkspace> {
  const transport = await sharedTransport(opts);
  return RemoteWorkspace.fromTransport(
    transport,
    {
      method: 'wsCreate',
      ...deviceRelaysParam(),
      folder: opts.folder,
      name: opts.name,
      storage: opts.storage,
      rootSeedHex: opts.rootSeed ? bytesToHex(opts.rootSeed) : undefined,
      identitySeedHex: opts.identitySeed ? bytesToHex(opts.identitySeed) : undefined,
      bootstrap: opts.bootstrap,
    },
    // Shared: closing this workspace must not end the worklet.
    false,
  );
}

export async function openWorkspace(opts: RemoteWorkspaceMobileOpenOptions): Promise<RemoteWorkspace> {
  const transport = await sharedTransport(opts);
  return RemoteWorkspace.fromTransport(
    transport,
    {
      method: 'wsOpen',
      ...deviceRelaysParam(),
      folder: opts.folder,
      storage: opts.storage,
      identitySeedHex: bytesToHex(opts.identitySeed),
      rootSeedHex: opts.rootSeed ? bytesToHex(opts.rootSeed) : undefined,
      ...(opts.earlier === true ? { earlier: true } : {}),
      bootstrap: opts.bootstrap,
    },
    false,
  );
}

/** Join a workspace from its link, in the shared worklet. See `Workspace.join`. */
export async function joinWorkspace(opts: RemoteWorkspaceMobileJoinOptions): Promise<RemoteWorkspace> {
  const transport = await sharedTransport(opts);
  return RemoteWorkspace.join(
    transport,
    {
      method: 'wsJoin',
      ...deviceRelaysParam(),
      link: opts.link,
      folder: opts.folder,
      storage: opts.storage,
      identitySeedHex: bytesToHex(opts.identitySeed),
      bootstrap: opts.bootstrap,
      ...(opts.grant ? { grant: opts.grant } : {}),
      timeoutMs: opts.timeoutMs,
      ...(opts.waitForMemberMs !== undefined ? { waitForMemberMs: opts.waitForMemberMs } : {}),
    },
    {
      ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    },
    false,
  );
}

/** Ask to join a workspace this device has only the link for, in the shared worklet. See `Workspace.askToJoin`. */
export async function askToJoinWorkspace(opts: RemoteWorkspaceMobileAskOptions): Promise<RemoteWorkspace> {
  const transport = await sharedTransport(opts);
  return RemoteWorkspace.askToJoin(
    transport,
    {
      method: 'wsAskToJoin',
      ...deviceRelaysParam(),
      link: opts.link,
      folder: opts.folder,
      name: opts.name,
      storage: opts.storage,
      identitySeedHex: bytesToHex(opts.identitySeed),
      bootstrap: opts.bootstrap,
      timeoutMs: opts.timeoutMs,
      ...(opts.invite === undefined ? {} : { invite: opts.invite }),
      ...(opts.again === true ? { again: true } : {}),
      ...(opts.earlier === true ? { earlier: true } : {}),
    },
    {
      ...(opts.onStage ? { onStage: opts.onStage } : {}),
      ...(opts.onCode ? { onCode: opts.onCode } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    },
    false,
  );
}

export interface RemoteOwnSharingMobileOptions extends WorkletSource {
  /** This device's identity seed: the root of what it shares outside a workspace. */
  identitySeed: Uint8Array;
}

/**
 * Live share outside any workspace (#186 § 7), in the shared worklet: links
 * served from this device as its own root while the worklet runs. Closing it
 * leaves the worklet, and every open workspace, running.
 */
export async function startOwnSharing(opts: RemoteOwnSharingMobileOptions): Promise<RemoteOwnSharing> {
  const transport = await sharedTransport(opts);
  return new RemoteOwnSharing(transport, bytesToHex(opts.identitySeed), false);
}

/**
 * Open or answer a form link in the shared worklet, as a web page would: as a visitor with a key of its own,
 * never as a member, so nothing in an answer says which member or device sent it (Anonymous Answers).
 */
export async function formLink(opts: WorkletSource, params: FormLinkParams): Promise<FormLinkResult> {
  return RemoteWorkspace.formLink(await sharedTransport(opts), params);
}

export { RemoteOwnSharing, RemoteWorkspace };
export type { FormLinkParams, FormLinkResult };
export type { BareWorklet } from '@workspace.sh/p2p-runtime/ipc/ios';
