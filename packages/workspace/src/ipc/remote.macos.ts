// macOS-path RemoteWorkspace — spawns the child via the P2PRuntimeModule
// TurboModule (NSTask) instead of child_process.spawn. Same protocol, same
// child-bin.ts; only the transport differs.
//
// Not auto-resolved by Metro's moduleSuffixes — imported by explicit path
// (`@workspace.sh/workspace/remote-macos`) so platform selection doesn't
// depend on bundler-specific suffix behaviour through a package's `exports`
// map. Mirrors @workspace.sh/p2p-runtime/src/runtime.macos.ts.
//
// Integration checklist:
//   1. The P2PRuntimeModule TurboModule (NSTask spawn + stdio bridge) must
//      be linked into the Xcode target — this file doesn't care WHICH
//      protocol the spawned child speaks, it's fully generic.
//   2. childScriptPath must point at packages/workspace/src/ipc/child-bin.ts
//      (dev: the .ts source directly — the child runs under plain
//      `node --experimental-strip-types`, not through Metro).
//   3. storage is REQUIRED — callers must compute an Application Support
//      path themselves. See docs/format/workspace-format.md invariant 4: never
//      default corestore storage into a folder that might be cloud-synced.

import { deviceRelaysParam } from '../relays.ts';
import { MacOSTransport } from '@workspace.sh/p2p-runtime/ipc/macos';
import { RemoteOwnSharing, RemoteWorkspace } from './remote-base.ts';
import type { AskStage, BootstrapNode, JoinStage, WireGrant } from './protocol.ts';

export interface RemoteWorkspaceCreateOptions {
  folder: string;
  name?: string;
  /**
   * Fixes the WORKSPACE's root identity. Omit for a random one, which is what
   * every real caller should do — the root public key is the workspaceId and
   * the swarm topic is a hash of it, so two workspaces sharing a root seed are
   * one workspace as far as the network is concerned (#317).
   */
  rootSeed?: Uint8Array;
  /** The CREATOR's device identity. Not the same thing as `rootSeed`. */
  identitySeed?: Uint8Array;
  storage: string;
  /** Private DHT bootstrap nodes. Omit for the public DHT (production). */
  bootstrap?: BootstrapNode[];
  nodeBin?: string;
  /** No filesystem-relative default — the bundled path differs per build. */
  childScriptPath: string;
}

export interface RemoteWorkspaceOpenOptions {
  folder: string;
  identitySeed: Uint8Array;
  /** The workspace's root seed, on the device that created it: the handle is then an admin. */
  rootSeed?: Uint8Array;
  /** Also when an earlier version made it: for a person's own record alone. See WorkspaceOpenOptions. */
  earlier?: boolean;
  storage: string;
  bootstrap?: BootstrapNode[];
  nodeBin?: string;
  childScriptPath: string;
}

// ---------------------------------------------------------------------------
// One child, many workspaces
// ---------------------------------------------------------------------------
//
// The child has always been able to hold many workspaces: `child.ts` keys them
// by handle and `wsOpen`/`wsClose` operate on entries in that map. Below it,
// the runtime keeps a Map of joined topics, and Corestore replicates EVERY core
// it holds over one connection per peer — so ten open workspaces sharing a peer
// is one connection carrying ten sets of cores, not ten connections.
//
// What forced one-workspace-at-a-time was this file: a fresh `MacOSTransport`
// per call meant a fresh child per call, and the native module is a singleton
// that refuses the second spawn. The stack was built for this; we were not
// using it.
//
// So the child is spawned once and kept. It outlives any single workspace and
// is torn down with the app, which is also why a failed open no longer needs to
// close it (#326 becomes unreachable rather than handled).

let shared: MacOSTransport | null = null;
let spawning: Promise<MacOSTransport> | null = null;

async function sharedTransport(nodeBin: string, scriptPath: string): Promise<MacOSTransport> {
  // A child that has exited is not reusable. Respawning here rather than
  // failing means a crashed child costs one slow operation instead of every
  // later operation until the app restarts.
  if (shared !== null && !shared.closed) return shared;
  // Concurrent opens must not race into two spawns — the second would be
  // refused, and the first caller would have no idea why.
  if (spawning !== null) return spawning;

  spawning = (async () => {
    const transport = new MacOSTransport();
    try {
      await transport.spawn(nodeBin, scriptPath, null);
    } catch (err) {
      // Cleared so the next attempt tries again rather than awaiting a promise
      // that has already rejected.
      spawning = null;
      throw err;
    }
    shared = transport;
    spawning = null;
    return transport;
  })();

  return spawning;
}

/**
 * Drop the shared child, for tests and for a deliberate teardown.
 *
 * Not called on workspace close: the whole point is that the child outlives
 * any one workspace.
 */
export async function closeSharedTransport(): Promise<void> {
  const transport = shared;
  shared = null;
  spawning = null;
  if (transport !== null && !transport.closed) await transport.close();
}

export async function createWorkspace(opts: RemoteWorkspaceCreateOptions): Promise<RemoteWorkspace> {
  const transport = await sharedTransport(opts.nodeBin ?? 'node', opts.childScriptPath);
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
    // Shared: closing this workspace must not take the child with it.
    false,
  );
}

export async function openWorkspace(opts: RemoteWorkspaceOpenOptions): Promise<RemoteWorkspace> {
  const transport = await sharedTransport(opts.nodeBin ?? 'node', opts.childScriptPath);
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

export interface RemoteWorkspaceJoinOptions {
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
  nodeBin?: string;
  childScriptPath: string;
}

/** Join a workspace from its link, in the shared child. See `Workspace.join`. */
export async function joinWorkspace(opts: RemoteWorkspaceJoinOptions): Promise<RemoteWorkspace> {
  const transport = await sharedTransport(opts.nodeBin ?? 'node', opts.childScriptPath);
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
      ...(opts.waitForMemberMs !== undefined ? {waitForMemberMs: opts.waitForMemberMs} : {}),
    },
    {
      ...(opts.onProgress ? {onProgress: opts.onProgress} : {}),
      ...(opts.signal ? {signal: opts.signal} : {}),
    },
    // Shared: closing this workspace must not take the child with it.
    false,
  );
}

export interface RemoteWorkspaceAskOptions {
  /** `workspace://v1/<id>` — the plain link, no invite needed. */
  link: string;
  /** Where to make the workspace folder. */
  folder: string;
  identitySeed: Uint8Array;
  /** What to call this device in the request. The asker's own words. */
  name: string;
  /**
   * A bearer invite from the link's `#invite=` fragment.
   *
   * Given, this presents the invite instead of opening a request: no code to
   * compare and no `onCode`, because whoever handed out the link has already
   * decided.
   *
   * The link's own spelling — z-base-32 text, exactly as `parseWorkspaceUri`
   * hands it back. Deliberately not bytes: decoding it strictly is the
   * child's job, so an app never has to reach for a decoder that lives on
   * the far side of sodium and Bare builtins.
   */
  invite?: string;
  /** Ask into a copy of this workspace already in `folder`, keeping its documents. See WorkspaceAskOptions. */
  again?: boolean;
  /** Also when an earlier version made it: for a person's own record alone. See WorkspaceOpenOptions. */
  earlier?: boolean;
  storage: string;
  bootstrap?: BootstrapNode[];
  /** How long to wait for an admin to accept. Default: ten minutes. */
  timeoutMs?: number;
  /** Told each stage as the ask reaches it. */
  onStage?: (stage: AskStage) => void;
  /** The six digits, the moment they exist. */
  onCode?: (code: string) => void;
  /** Aborting stops the ask with `JOIN_CANCELLED`. */
  signal?: AbortSignal;
  nodeBin?: string;
  childScriptPath: string;
}

/** Ask to join a workspace this device has only the link for, in the shared child. See `Workspace.askToJoin`. */
export async function askToJoinWorkspace(opts: RemoteWorkspaceAskOptions): Promise<RemoteWorkspace> {
  const transport = await sharedTransport(opts.nodeBin ?? 'node', opts.childScriptPath);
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
    // Shared: closing this workspace must not take the child with it.
    false,
  );
}

function bytesToHex(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i++) {
    s += b[i]!.toString(16).padStart(2, '0');
  }
  return s;
}

export interface RemoteOwnSharingOptions {
  /** This device's identity seed: the root of what it shares outside a workspace. */
  identitySeed: Uint8Array;
  nodeBin?: string;
  childScriptPath: string;
}

/**
 * Live share outside any workspace (#186 § 7), in the shared child: links
 * served from this device as its own root while the child runs. Closing it
 * leaves the child, and every open workspace, running.
 */
export async function startOwnSharing(opts: RemoteOwnSharingOptions): Promise<RemoteOwnSharing> {
  const transport = await sharedTransport(opts.nodeBin ?? 'node', opts.childScriptPath);
  return new RemoteOwnSharing(transport, bytesToHex(opts.identitySeed), false);
}

export { RemoteOwnSharing, RemoteWorkspace };
