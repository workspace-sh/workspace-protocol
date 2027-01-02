// Node-path RemoteWorkspace — spawns the child via child_process.spawn
// (NodeTransport). Used by tests, Node-hosted tools, and to prove the IPC
// layer itself with no native/Xcode involvement at all. The macOS RN app
// uses remote.macos.ts instead — same protocol, NSTask spawn.

import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { NodeTransport, shareChild, type Transport } from '@workspace.sh/p2p-runtime/ipc';
import { RemoteOwnSharing, RemoteWorkspace } from './remote-base.ts';
import type { BootstrapNode, WireGrant } from './protocol.ts';
import type { AskStage, JoinStage } from '../types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_CHILD_SCRIPT = resolve(HERE, 'child-bin.ts');

/**
 * The child a call runs in: its own, or with `shareChild` the one this
 * process shares. An app with more than one workspace open shares it, as its
 * device can only be on the network once (`shareChild` in p2p-runtime). A
 * child of its own is for a program that opens one, and for tests where each
 * child stands for a device.
 */
function childFor(opts: { nodeBin?: string; childScriptPath?: string; shareChild?: boolean }): Transport {
  const how = { nodeBin: opts.nodeBin, scriptPath: opts.childScriptPath ?? DEFAULT_CHILD_SCRIPT };
  return opts.shareChild === true ? shareChild(how) : new NodeTransport(how);
}

export interface RemoteWorkspaceCreateOptions {
  folder: string;
  name?: string;
  rootSeed?: Uint8Array;
  /**
   * The CREATING device's identity, distinct from the workspace root that
   * `rootSeed` fixes.
   *
   * Without it the child falls back to the root seed, so the bootstrap
   * envelope is sealed to the ROOT's DID rather than to this device's — and
   * the machine that created the workspace cannot reopen it: "no envelope
   * addressed to did:key:…". `openWorkspace` has always sent its equivalent;
   * only creation was missing it.
   */
  identitySeed?: Uint8Array;
  /** Required — no invariant-4-violating default at this layer. */
  storage: string;
  /** Private DHT bootstrap nodes. Omit for the public DHT (production). */
  bootstrap?: BootstrapNode[];
  nodeBin?: string;
  childScriptPath?: string;
  /** Use one child with everything else that asks to. See `childFor`. */
  shareChild?: boolean;
}

export interface RemoteWorkspaceOpenOptions {
  folder: string;
  identitySeed: Uint8Array;
  /** The workspace's root seed, on the device that created it: the handle is then an admin. */
  rootSeed?: Uint8Array;
  storage: string;
  bootstrap?: BootstrapNode[];
  nodeBin?: string;
  childScriptPath?: string;
  /** Use one child with everything else that asks to. See `childFor`. */
  shareChild?: boolean;
}

export async function createWorkspace(opts: RemoteWorkspaceCreateOptions): Promise<RemoteWorkspace> {
  const transport = childFor(opts);
  return RemoteWorkspace.fromTransport(transport, {
    method: 'wsCreate',
    folder: opts.folder,
    name: opts.name,
    storage: opts.storage,
    rootSeedHex: opts.rootSeed ? bytesToHex(opts.rootSeed) : undefined,
    identitySeedHex: opts.identitySeed ? bytesToHex(opts.identitySeed) : undefined,
    bootstrap: opts.bootstrap,
  });
}

export async function openWorkspace(opts: RemoteWorkspaceOpenOptions): Promise<RemoteWorkspace> {
  const transport = childFor(opts);
  return RemoteWorkspace.fromTransport(transport, {
    method: 'wsOpen',
    folder: opts.folder,
    storage: opts.storage,
    identitySeedHex: bytesToHex(opts.identitySeed),
    rootSeedHex: opts.rootSeed ? bytesToHex(opts.rootSeed) : undefined,
    bootstrap: opts.bootstrap,
  });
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
  /** Told each stage as the join reaches it. */
  onProgress?: (stage: JoinStage) => void;
  /** Aborting stops the join with `JOIN_CANCELLED`. */
  signal?: AbortSignal;
  nodeBin?: string;
  childScriptPath?: string;
  /** Use one child with everything else that asks to. See `childFor`. */
  shareChild?: boolean;
}

/** Join a workspace from its link. See `Workspace.join`. */
export async function joinWorkspace(opts: RemoteWorkspaceJoinOptions): Promise<RemoteWorkspace> {
  const transport = childFor(opts);
  return RemoteWorkspace.join(
    transport,
    {
      method: 'wsJoin',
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
  childScriptPath?: string;
  /** Use one child with everything else that asks to. See `childFor`. */
  shareChild?: boolean;
}

/** Ask to join a workspace this device has only the link for. See `Workspace.askToJoin`. */
export async function askToJoinWorkspace(opts: RemoteWorkspaceAskOptions): Promise<RemoteWorkspace> {
  const transport = childFor(opts);
  return RemoteWorkspace.askToJoin(
    transport,
    {
      method: 'wsAskToJoin',
      link: opts.link,
      folder: opts.folder,
      name: opts.name,
      storage: opts.storage,
      identitySeedHex: bytesToHex(opts.identitySeed),
      bootstrap: opts.bootstrap,
      timeoutMs: opts.timeoutMs,
      ...(opts.invite === undefined ? {} : { invite: opts.invite }),
      ...(opts.again === true ? { again: true } : {}),
    },
    {
      ...(opts.onStage ? { onStage: opts.onStage } : {}),
      ...(opts.onCode ? { onCode: opts.onCode } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    },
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
  childScriptPath?: string;
  /** Use one child with everything else that asks to. See `childFor`. */
  shareChild?: boolean;
}

/**
 * A child for live share outside any workspace (#186 § 7): it holds links
 * only, served from this device as its own root while it runs.
 */
export function startOwnSharing(opts: RemoteOwnSharingOptions): RemoteOwnSharing {
  const transport = childFor(opts);
  return new RemoteOwnSharing(transport, bytesToHex(opts.identitySeed));
}

export { RemoteOwnSharing, RemoteWorkspace };
