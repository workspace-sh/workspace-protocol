// In-process RemoteWorkspace: the WorkspaceChild runs in this process, behind
// a transport made of two function calls instead of a pipe.
//
// For hosts that are themselves a JavaScript runtime with native addons, such
// as the CLI on Bare or Node. The apps keep the child in another process or
// worklet because their UI runtime can't load the addons; a CLI can, so a
// second process would only add a spawn and a pipe. Everything above the
// transport is the code the apps run: the same protocol, the same
// RemoteWorkspace, the same WorkspaceChild.

import { encode, LineDecoder } from '@workspace.sh/p2p-runtime/ipc/framing';
import type { Transport } from '@workspace.sh/p2p-runtime/ipc/contract';
import { WorkspaceChild } from './child.ts';
import { RemoteWorkspace } from './remote-base.ts';
import type { BootstrapNode } from './protocol.ts';
import type { AskStage, JoinStage } from '../types.ts';

/** A transport whose far end is a WorkspaceChild in this process. */
export class InProcessTransport implements Transport {
  private readonly child: WorkspaceChild;
  private readonly decoder = new LineDecoder();
  private readonly messageListeners = new Set<(msg: unknown) => void>();
  private readonly exitListeners = new Set<(code: number | null) => void>();
  private _closed = false;

  constructor(options: { bootstrap?: BootstrapNode[] } = {}) {
    this.child = new WorkspaceChild((s) => {
      // Delivered on a later turn, as a pipe would: a reply must never reach
      // the caller before the call that asked for it has returned.
      queueMicrotask(() => {
        for (const msg of this.decoder.feed(s)) {
          for (const cb of this.messageListeners) cb(msg);
        }
      });
    }, options);
  }

  send(line: string): void {
    if (this._closed) throw new Error('the in-process workspace host is closed');
    this.child.feed(line).catch((err: unknown) => {
      console.error(`[ws-in-process] feed crashed: ${(err as Error).stack ?? String(err)}`);
    });
  }

  onMessage(cb: (msg: unknown) => void): () => void {
    this.messageListeners.add(cb);
    return () => this.messageListeners.delete(cb);
  }

  onExit(cb: (code: number | null) => void): () => void {
    this.exitListeners.add(cb);
    return () => this.exitListeners.delete(cb);
  }

  async close(): Promise<void> {
    if (this._closed) return;
    await this.child.closeAll();
    this._closed = true;
    for (const cb of this.exitListeners) cb(0);
  }

  get closed(): boolean {
    return this._closed;
  }
}

let shared: InProcessTransport | null = null;

/** The one host for this process; every workspace shares it, as on the Mac. */
function host(bootstrap?: BootstrapNode[]): InProcessTransport {
  if (shared === null || shared.closed) {
    shared = new InProcessTransport(bootstrap === undefined ? {} : { bootstrap });
  }
  return shared;
}

/** Close every workspace this process holds, flushing each into its folder. */
export async function closeAll(): Promise<void> {
  const transport = shared;
  shared = null;
  if (transport !== null) await transport.close();
}

export interface InProcessCreateOptions {
  folder: string;
  name?: string;
  rootSeed?: Uint8Array;
  identitySeed: Uint8Array;
  storage: string;
  bootstrap?: BootstrapNode[];
}

export function createWorkspace(opts: InProcessCreateOptions): Promise<RemoteWorkspace> {
  return RemoteWorkspace.fromTransport(
    host(opts.bootstrap),
    {
      method: 'wsCreate',
      folder: opts.folder,
      name: opts.name,
      storage: opts.storage,
      rootSeedHex: opts.rootSeed ? bytesToHex(opts.rootSeed) : undefined,
      identitySeedHex: bytesToHex(opts.identitySeed),
      bootstrap: opts.bootstrap,
    },
    false,
  );
}

export interface InProcessOpenOptions {
  folder: string;
  identitySeed: Uint8Array;
  rootSeed?: Uint8Array;
  storage: string;
  bootstrap?: BootstrapNode[];
}

export function openWorkspace(opts: InProcessOpenOptions): Promise<RemoteWorkspace> {
  return RemoteWorkspace.fromTransport(
    host(opts.bootstrap),
    {
      method: 'wsOpen',
      folder: opts.folder,
      storage: opts.storage,
      identitySeedHex: bytesToHex(opts.identitySeed),
      rootSeedHex: opts.rootSeed ? bytesToHex(opts.rootSeed) : undefined,
      bootstrap: opts.bootstrap,
    },
    false,
  );
}

export interface InProcessJoinOptions {
  link: string;
  folder: string;
  identitySeed: Uint8Array;
  storage: string;
  bootstrap?: BootstrapNode[];
  timeoutMs?: number;
  waitForMemberMs?: number | null;
  onProgress?: (stage: JoinStage) => void;
  signal?: AbortSignal;
}

/** Join with a grant already addressed to this device. See `Workspace.join`. */
export function joinWorkspace(opts: InProcessJoinOptions): Promise<RemoteWorkspace> {
  return RemoteWorkspace.join(
    host(opts.bootstrap),
    {
      method: 'wsJoin',
      link: opts.link,
      folder: opts.folder,
      storage: opts.storage,
      identitySeedHex: bytesToHex(opts.identitySeed),
      bootstrap: opts.bootstrap,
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

export interface InProcessAskOptions {
  link: string;
  folder: string;
  identitySeed: Uint8Array;
  name: string;
  /** The `#invite=` text from the link, as `parseWorkspaceUri` gives it. */
  invite?: string;
  storage: string;
  bootstrap?: BootstrapNode[];
  timeoutMs?: number;
  onStage?: (stage: AskStage) => void;
  onCode?: (code: string) => void;
  signal?: AbortSignal;
}

/** Ask to join, or present an invite. See `Workspace.askToJoin`. */
export function askToJoinWorkspace(opts: InProcessAskOptions): Promise<RemoteWorkspace> {
  return RemoteWorkspace.askToJoin(
    host(opts.bootstrap),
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
    },
    {
      ...(opts.onStage ? { onStage: opts.onStage } : {}),
      ...(opts.onCode ? { onCode: opts.onCode } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    },
    false,
  );
}

function bytesToHex(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i]!.toString(16).padStart(2, '0');
  return s;
}

export { RemoteWorkspace, encode };
