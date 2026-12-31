// RemoteWorkspace — a Workspace proxy backed by a spawned Node child process.
//
// Transport-agnostic: takes an already-constructed, ready-to-use Transport
// (see @workspace.sh/p2p-runtime/ipc). ./remote.node.ts and ./remote.macos.ts
// are the thin per-platform files that actually spawn one — this file holds
// all the shared RPC/event-handling logic so it isn't duplicated per platform.
//
// Mirrors @workspace.sh/workspace's own Workspace class shape as closely as
// possible so call sites read the same either way — but every method here is
// an RPC round-trip, since the real Workspace instance lives in the child
// (fs/sodium/UCAN/node:crypto only run there — see ../ipc/child.ts).

// `encode` comes from the framing entry point, NOT the `/ipc` barrel: the
// barrel re-exports NodeTransport, and an ESM re-export loads eagerly, so a
// value import from it drags `node:child_process` / `node:url` / `node:path`
// into whatever bundles this file. That breaks Metro on macOS, which reaches
// here via ./remote.macos.ts. The barrel's own header flags the same hazard
// for Bare worklets (#229) — this file is shared by every platform, so it can
// only ever use the platform-neutral entry points.
//
// The `Transport` type below is erased at compile time and never reaches the
// bundler, so it can keep coming from the barrel.
import type { NameParts, Role } from '../base.ts';
import type { AnswerDays, ErasedThing, EraseReason, Erasure } from '../erase.ts';
import type { ErasureProgress } from '../erase-progress.ts';
import type { FormSenders, FormToSend, OpenedFormEntry, PublishedForm } from '../forms.ts';
import type { SyncFilesInput, SyncFilesResult, TrackedFile } from '../files-types.ts';
import type { ValueReaders, ValueRef, ValuesChange, ValueState } from '../values-types.ts';
import { encode } from '@workspace.sh/p2p-runtime/ipc/framing';
import type { Transport } from '@workspace.sh/p2p-runtime/ipc/contract';
import type { Did } from '@workspace.sh/p2p-runtime';
import type { FormHost } from '../share/form-wire.ts';
import type { AskStage, JoinStage, RequestEnded } from '../types.ts';
import type {
  AskCodeEvent,
  AskProgressEvent,
  ChangeEvent,
  JoinProgressEvent,
  RequestEndedEvent,
  RequestEvent,
  WorkingTreeEvent,
  ShareSaveEvent,
  ShareFormEvent,
  ShareAddEvent,
  ShareOwnEvent,
  WsShareResult,
  WsLinkSharesResult,
  FormLinkParams,
  FormLinkResult,
  WsShareLinkResult,
  Hex,
  Method,
  Params,
  Request,
  WsEntriesResult,
  WsEntriesSinceResult,
  WsInfoResult,
  WsListResult,
  WsRequestListResult,
  WsCreateInviteResult,
  WsListInvitesResult,
  WsRevokeInviteResult,
  WsRevokedMembersResult,
  WsListMembersResult,
  WsGroupResult,
  WsListGroupsResult,
  WsEraseResult,
  WsFormResult,
  WsMoveSharedResult,
  WsValuesResult,
  WireGroup,
  WsAuthoredEntriesResult,
  WsDeviceNamesResult,
  WsCertificateResult,
  WsSeparateIdentityResult,
  WsPeopleResult,
  WsGrantDeviceResult,
  WireGrant,
  WireInvite,
  WireMember,
  WireRevocation,
  StatusEvent,
  ValuesEvent,
  WsStatusResult,
  WsSyncResult,
  WireRequest,
} from './protocol.ts';

type ChangeListener = () => void;

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

/**
 * Request ids, unique across every RemoteWorkspace rather than within one.
 *
 * Each instance used to number its own requests from 1, which was fine while a
 * workspace owned its child. Sharing a child breaks it: two workspaces both
 * send id 1, both see every reply on that transport, and each resolves on the
 * other's answer. A module-scoped counter makes the collision unrepresentable
 * rather than merely unlikely.
 */
let nextRequestId = 1;

export class RemoteWorkspace {
  /** Opaque child-side identifier for this workspace instance. */
  readonly handle: string;
  /** Stable workspace identifier — the root public key, hex. */
  readonly id: string;
  /** This peer's DID. */
  readonly did: string;
  /** The workspace root authority DID. */
  readonly rootDid: string;
  /** True if this handle can invite members: it holds the root key, or an Admin's or a Manager's grant. */
  readonly isAdmin: boolean;
  readonly keepsValues: boolean;

  private transport: Transport;
  /**
   * Whether closing this workspace should close the child process too.
   *
   * False when the transport is shared. One child holds many workspaces — the
   * child has always keyed them by handle, and Corestore replicates every core
   * it holds over one connection per peer — so closing the transport because
   * ONE workspace closed would tear down every other workspace with it.
   */
  private readonly ownsTransport: boolean;
  private pending = new Map<number, Pending>();
  private _length: number;
  private _writable: boolean;
  private listeners = new Set<ChangeListener>();
  private workingTreeListeners = new Set<(path: string, bytes: Uint8Array | null) => void>();
  private statusListeners = new Set<(status: WsStatusResult) => void>();
  private valuesListeners = new Set<(change: ValuesChange) => void>();
  private requestListeners = new Set<(request: WireRequest) => void>();
  private requestEndedListeners = new Set<(id: string, reason: RequestEnded) => void>();
  /** What this app answers for forms (`answerForms`). */
  private formHost: FormHost | null = null;
  /** How this app saves a live share guest's write (`onShareSave`). */
  private shareSaver: ((path: string, bytes: Uint8Array, basedOn: Uint8Array | null) => Promise<void>) | null = null;

  private constructor(transport: Transport, info: WsInfoResult, ownsTransport: boolean) {
    this.transport = transport;
    this.ownsTransport = ownsTransport;
    this.handle = info.handle;
    this.id = info.id;
    this.did = info.did;
    this.rootDid = info.rootDid;
    this.isAdmin = info.isAdmin;
    this.keepsValues = info.keepsValues;
    // A child that predates the field could always write, so absence is true.
    this._writable = info.writable !== false;
    this._length = info.length;
    this.transport.onMessage((msg) => this.handleMessage(msg));
  }

  /** Number of entries currently visible locally. */
  get length(): number {
    return this._length;
  }

  /**
   * Whether this device can append to the workspace.
   *
   * Follows the child's status events rather than staying at whatever it was
   * when the workspace opened. Writability is fixed today — the creating
   * device writes and everyone else reads — but it stops being fixed the
   * moment write access can be granted to a device that is already running
   * (#512, and multi-writer). A handle that answered the old value would have
   * an app refusing edits the person has just been given.
   */
  get writable(): boolean {
    return this._writable;
  }

  /**
   * Bootstrap a RemoteWorkspace over an already-spawned, ready transport by
   * sending the initial wsCreate/wsOpen request. Called by the per-platform
   * `create`/`open` functions once they've constructed their Transport.
   */
  static async fromTransport(
    transport: Transport,
    params: Params,
    /**
     * Whether this workspace owns the child. Default true, which is the
     * one-process-per-workspace shape the Node path still uses. The macOS path
     * passes false: its child is shared and outlives any single workspace.
     */
    ownsTransport = true,
  ): Promise<RemoteWorkspace> {
    // What the child says between answering this call and there being a
    // workspace here to hear it: a device that has just joined often gains
    // write access in that moment, and would read as read-only until the
    // workspace was next opened.
    const early: unknown[] = [];
    const offEarly = transport.onMessage((msg) => {
      if (typeof msg === 'object' && msg !== null && 'event' in msg) early.push(msg);
    });
    let info: WsInfoResult;
    try {
      info = (await RemoteWorkspace.rpcOnce(transport, params)) as WsInfoResult;
    } catch (err) {
      offEarly();
      // The child is already spawned by the time this call is made, and if the
      // call fails nothing else holds a reference to it — no RemoteWorkspace
      // exists to close later. Left running it wedges the singleton native
      // runtime, so the NEXT open or create fails with "Child process is
      // already running", blaming an operation that did nothing wrong (#326).
      //
      // Pointing at a folder that is not a workspace is the ordinary way in:
      // the child spawns fine and `wsOpen` then fails on the missing manifest.
      // Only if we own it: a shared child is still holding other workspaces,
      // and this open failing says nothing about them.
      if (ownsTransport) {
        try {
          await transport.close();
        } catch {
          // A child that will not close cannot be helped from here, and the
          // caller needs the ORIGINAL failure — not this one.
        }
      }
      throw err;
    }
    const workspace = new RemoteWorkspace(transport, info, ownsTransport);
    offEarly();
    for (const msg of early) workspace.handleMessage(msg);
    return workspace;
  }

  /**
   * Join through `transport` (`Workspace.join`), told each stage and stopped
   * when `signal` aborts. The join is given an id so the child's progress
   * events and a cancel can name it.
   */
  static async join(
    transport: Transport,
    params: Omit<Extract<Params, { method: 'wsJoin' }>, 'joinId'>,
    options: { onProgress?: (stage: JoinStage) => void; signal?: AbortSignal } = {},
    ownsTransport = true,
  ): Promise<RemoteWorkspace> {
    const { onProgress, signal } = options;
    const joinId = `join${nextRequestId++}`;
    const offProgress = transport.onMessage((msg) => {
      const evt = msg as Partial<JoinProgressEvent>;
      if (evt.event === 'joinProgress' && evt.joinId === joinId && evt.stage) onProgress?.(evt.stage);
    });
    // The child answers a cancel, and nothing waits for the answer: the join
    // itself fails with JOIN_CANCELLED, and that is the outcome.
    const cancel = () => {
      const req: Request = { id: nextRequestId++, method: 'wsJoinCancel', params: { method: 'wsJoinCancel', joinId } };
      transport.send(encode(req));
    };
    // `fromTransport` sends the join before its first await, so a cancel
    // sent after this line always reaches the child second.
    const joining = RemoteWorkspace.fromTransport(transport, { ...params, joinId }, ownsTransport);
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    try {
      return await joining;
    } finally {
      offProgress();
      signal?.removeEventListener('abort', cancel);
    }
  }

  /**
   * Ask through `transport` (`Workspace.askToJoin`), told each stage and the
   * code, and stopped when `signal` aborts. Mirrors `join` exactly: the ask
   * is given an id so the child's progress/code events and a cancel can
   * name it.
   */
  static async askToJoin(
    transport: Transport,
    params: Omit<Extract<Params, { method: 'wsAskToJoin' }>, 'askId'>,
    options: { onStage?: (stage: AskStage) => void; onCode?: (code: string) => void; signal?: AbortSignal } = {},
    ownsTransport = true,
  ): Promise<RemoteWorkspace> {
    const { onStage, onCode, signal } = options;
    const askId = `ask${nextRequestId++}`;
    const offEvents = transport.onMessage((msg) => {
      const evt = msg as Partial<AskProgressEvent> | Partial<AskCodeEvent>;
      if (evt.event === 'askProgress' && evt.askId === askId && evt.stage) onStage?.(evt.stage);
      else if (evt.event === 'askCode' && evt.askId === askId && evt.code) onCode?.(evt.code);
    });
    const cancel = () => {
      const req: Request = { id: nextRequestId++, method: 'wsAskCancel', params: { method: 'wsAskCancel', askId } };
      transport.send(encode(req));
    };
    const asking = RemoteWorkspace.fromTransport(transport, { ...params, askId }, ownsTransport);
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    try {
      return await asking;
    } finally {
      offEvents();
      signal?.removeEventListener('abort', cancel);
    }
  }

  /**
   * Open or answer a form link through `transport`'s child, as a web page would: as a visitor with a key of its
   * own, never as a member, so nothing in an answer says which member or device sent it.
   */
  static async formLink(transport: Transport, params: FormLinkParams): Promise<FormLinkResult> {
    return (await RemoteWorkspace.rpcOnce(transport, { method: 'formLink', ...params })) as FormLinkResult;
  }

  // One-shot RPC used only for the bootstrap call, before the instance (and
  // its own `pending` map) exists. id=1 is safe to reuse afterwards — this
  // listener removes itself the moment the bootstrap response arrives, well
  // before the constructed instance's own id counter starts issuing calls.
  private static rpcOnce(transport: Transport, params: Params): Promise<unknown> {
    // Also from the shared counter. This runs BEFORE the instance exists, so
    // it used a hardcoded id 1 — which on a shared child would collide with
    // whatever an already-open workspace happened to be doing.
    const id = nextRequestId++;
    return new Promise((resolve, reject) => {
      const off = transport.onMessage((msg) => {
        const r = msg as { id: number; ok: boolean; result?: unknown; error?: { message: string } };
        if (r.id !== id) return;
        off();
        if (r.ok) resolve(r.result);
        else reject(new Error(r.error?.message ?? 'IPC error'));
      });
      const req: Request = { id, method: params.method as Method, params };
      transport.send(encode(req));
    });
  }

  /**
   * Invite a peer by DID, for a role up to this device's own. The Owner's,
   * an Admin's or a Manager's device — throws (via the child's own check) otherwise.
   */
  async invite(recipientDid: string, role?: Role): Promise<void> {
    await this.rpc({ method: 'wsInvite', handle: this.handle, recipientDid, ...(role === undefined ? {} : { role }) });
  }

  /** Append an entry to the workspace's data log (sealed under K0_org). */
  async write(entry: Uint8Array, opts: { paths?: readonly string[]; readers?: readonly string[]; group?: string; editors?: boolean; values?: readonly ValueRef[]; clears?: readonly ValueRef[]; replaces?: ReadonlyArray<{ from: ValueRef; to: ValueRef }>; moved?: ReadonlyArray<{ from: string; to: string }>; made?: boolean } = {}): Promise<void> {
    await this.rpc({
      method: 'wsWrite',
      handle: this.handle,
      entryHex: bytesToHex(entry),
      ...(opts.paths ? { paths: [...opts.paths] } : {}),
      ...(opts.readers ? { readers: [...opts.readers] } : {}),
      ...(opts.group !== undefined ? { group: opts.group } : {}),
      ...(opts.editors ? { editors: true } : {}),
      ...(opts.values?.length ? { values: [...opts.values] } : {}),
      ...(opts.clears?.length ? { clears: [...opts.clears] } : {}),
      ...(opts.replaces?.length ? { replaces: [...opts.replaces] } : {}),
      ...(opts.moved?.length ? { moved: [...opts.moved] } : {}),
      ...(opts.made ? { made: true as const } : {}),
    });
  }

  /** Read all entries, decrypted. */
  async entries(): Promise<Uint8Array[]> {
    const r = (await this.rpc({ method: 'wsEntries', handle: this.handle })) as WsEntriesResult;
    return r.entriesHex.map(hexToBytes);
  }

  /**
   * The log from a reader's place on: only the entries it doesn't hold
   * (Workspace.entriesSince). Pass back the `epoch` this returned; `from` in
   * the reply may be lower than asked, where what the reader held was
   * rewritten, and the reader drops what it holds from there.
   */
  async entriesSince(from: number, epoch?: string): Promise<{ from: number; epoch: string; length: number; final: number; entries: Array<{ i: number; bytes: Uint8Array; by?: string }>; unreadable?: number }> {
    const r = (await this.rpc({ method: 'wsEntriesSince', handle: this.handle, from, ...(epoch === undefined ? {} : { epoch }) })) as WsEntriesSinceResult;
    return {
      from: r.from,
      epoch: r.epoch,
      length: r.length,
      final: r.final,
      entries: r.entries.map((e) => ({ i: e.i, bytes: base64ToBytes(e.b64), ...(e.by ? { by: e.by } : {}) })),
      ...(r.unreadable ? { unreadable: r.unreadable } : {}),
    };
  }

  /** Every entry with the writer key it came from, and this device's own writer key. */
  async authoredEntries(): Promise<{ entries: Array<{ bytes: Uint8Array; by?: string }>; writerKey: string }> {
    const r = (await this.rpc({ method: 'wsAuthoredEntries', handle: this.handle })) as WsAuthoredEntriesResult;
    return {
      entries: r.entries.map((e) => ({ bytes: hexToBytes(e.hex), ...(e.by ? { by: e.by } : {}) })),
      writerKey: r.writerKey,
    };
  }

  /** What each writer's device calls itself, by writer key. */
  async deviceNames(): Promise<Record<string, string>> {
    const r = (await this.rpc({ method: 'wsDeviceNames', handle: this.handle })) as WsDeviceNamesResult;
    return r.names;
  }

  /** Name this device for the others. */
  async setDeviceName(name: string): Promise<void> {
    await this.rpc({ method: 'wsSetDeviceName', handle: this.handle, name });
  }

  /** This device's own grant in the workspace, base64: in a person's own workspace, its certificate. */
  async certificate(): Promise<string> {
    const r = (await this.rpc({ method: 'wsCertificate', handle: this.handle })) as WsCertificateResult;
    return r.cert;
  }

  /** In a person's own workspace: their separate identity for one workspace, and with `device`, its certificate (#208). */
  async separateIdentity(workspaceRootDid: string, device?: string): Promise<WsSeparateIdentityResult> {
    return (await this.rpc({ method: 'wsSeparateIdentity', handle: this.handle, workspaceRootDid, ...(device ? { device } : {}) })) as WsSeparateIdentityResult;
  }

  /** Say whose device this is, to everyone in the workspace. */
  async setPerson(person: string, cert: string, name: string, parts?: NameParts): Promise<void> {
    await this.rpc({ method: 'wsSetPerson', handle: this.handle, person, cert, name, ...(parts ? { parts } : {}) });
  }

  /** Whose device each writer is, and what each person goes by. */
  /** Say this device is no longer anyone's, in this workspace. */
  async clearPerson(): Promise<void> {
    await this.rpc({ method: 'wsClearPerson', handle: this.handle });
  }

  /** The links this workspace's members have on now, each with whether this device can send it again. */
  async linkShares(): Promise<WsLinkSharesResult> {
    return (await this.rpc({ method: 'wsLinkShares', handle: this.handle })) as WsLinkSharesResult;
  }

  /** A link this device made, made again from its record: what follows `#share=`, or null. */
  async shareLinkAgain(id: string): Promise<string | null> {
    return ((await this.rpc({ method: 'wsShareLink', handle: this.handle, id })) as WsShareLinkResult).fragment;
  }

  async people(): Promise<WsPeopleResult> {
    return (await this.rpc({ method: 'wsPeople', handle: this.handle })) as WsPeopleResult;
  }

  /** Make a grant for another device of the person at this one. */
  async grantDevice(did: string): Promise<WireGrant> {
    const r = (await this.rpc({ method: 'wsGrantDevice', handle: this.handle, did })) as WsGrantDeviceResult;
    return r.grant;
  }

  /** Peers, announce and writability, as the child sees them now. */
  async status(): Promise<WsStatusResult> {
    return (await this.rpc({ method: 'wsStatus', handle: this.handle })) as WsStatusResult;
  }

  /** Start or stop answering requests to join. The Owner's, an Admin's or a Manager's device. */
  async setRequestsEnabled(enabled: boolean): Promise<boolean> {
    const r = (await this.rpc({ method: 'wsRequestsEnabled', handle: this.handle, enabled })) as {
      enabled: boolean;
    };
    return r.enabled;
  }

  /** Requests currently waiting to be answered, oldest first. */
  async listRequests(): Promise<WireRequest[]> {
    const r = (await this.rpc({ method: 'wsRequestList', handle: this.handle })) as WsRequestListResult;
    return r.requests;
  }

  /** Accept or decline a waiting request. Accepting seals and sends the grant. */
  async respondToRequest(id: string, decision: 'accept' | 'decline'): Promise<void> {
    await this.rpc({ method: 'wsRequestRespond', handle: this.handle, id, decision });
  }

  /**
   * Mint an invite link, for a role up to this device's own. The Owner's, an
   * Admin's or a Manager's device.
   *
   * The returned link holds the only copy of its secret — the child keeps a
   * hash — so an invite shown once cannot be shown again, and Copy Invite Link
   * mints a new one rather than reopening an old one.
   */
  async createInvite(
    opts: { uses?: number; expiresInMs?: number; label?: string; role?: Role; path?: string } = {},
  ): Promise<WsCreateInviteResult> {
    return (await this.rpc({
      method: 'wsCreateInvite',
      handle: this.handle,
      ...(opts.uses === undefined ? {} : { uses: opts.uses }),
      ...(opts.expiresInMs === undefined ? {} : { expiresInMs: opts.expiresInMs }),
      ...(opts.label === undefined ? {} : { label: opts.label }),
      ...(opts.role === undefined ? {} : { role: opts.role }),
      ...(opts.path === undefined ? {} : { path: opts.path }),
    })) as WsCreateInviteResult;
  }

  /** Invites still worth showing, newest first. Never their secrets. */
  async listInvites(): Promise<WireInvite[]> {
    const result = (await this.rpc({ method: 'wsListInvites', handle: this.handle })) as WsListInvitesResult;
    return result.invites;
  }

  /** Take back an invite nobody has claimed: from the device that made it, or the Owner's or an Admin's. False if there was none to take back. */
  async revokeInvite(id: string): Promise<boolean> {
    const result = (await this.rpc({ method: 'wsRevokeInvite', handle: this.handle, id })) as WsRevokeInviteResult;
    return result.revoked;
  }

  /**
   * Stop admitting a device. The Owner's, an Admin's or a Manager's device.
   *
   * Forward-only: it refuses that device the next time it connects, does not
   * cut a connection already open, and recalls nothing already replicated. An
   * interface that says "removed" is claiming more than this did.
   */
  async revokeMember(memberDid: string): Promise<void> {
    await this.rpc({ method: 'wsRevokeMember', handle: this.handle, memberDid });
  }

  /** Give a member a role up to this device's own. The Owner's, an Admin's or a Manager's device. Takes effect on their devices while they are connected. */
  async setMemberRole(memberDid: string, role: Role): Promise<void> {
    await this.rpc({ method: 'wsSetMemberRole', handle: this.handle, memberDid, role });
  }

  /** Share a folder (ending `/`) or a file with a member, at a role (#186 step 3). */
  async shareWithMember(path: string, memberDid: string, role: 'manager' | 'editor' | 'viewer'): Promise<void> {
    await this.rpc({ method: 'wsShareWithMember', handle: this.handle, path, memberDid, role });
  }

  /** Take a folder or file back from a member (#186). */
  async unshareWithMember(path: string, memberDid: string): Promise<void> {
    await this.rpc({ method: 'wsUnshareWithMember', handle: this.handle, path, memberDid });
  }

  /**
   * A folder (ending `/`) or a file moved: its keys and grants go with it. `again`: someone may read where it is now
   * who can't open what was written before, so it has to be given whole.
   */
  async moveShared(from: string, to: string): Promise<{ again: boolean }> {
    const { again } = (await this.rpc({ method: 'wsMoveShared', handle: this.handle, from, to })) as WsMoveSharedResult;
    return { again };
  }

  /** Take a folder or file back from a group. */
  async unshareWithGroup(path: string, group: string): Promise<void> {
    await this.rpc({ method: 'wsUnshareWithGroup', handle: this.handle, path, group });
  }

  /** Give a folder (ending `/`) or a file to a group, at a role. */
  async shareWithGroup(path: string, group: string, role: 'manager' | 'editor' | 'viewer'): Promise<void> {
    await this.rpc({ method: 'wsShareWithGroup', handle: this.handle, path, group, role });
  }

  /** Who holds a path, at what role, and through what: `workspace`, or the path of the grant that gives it. */
  async holdersOf(path: string): Promise<Array<{ did: string; role: 'admin' | 'manager' | 'editor' | 'viewer'; via: string; group?: string }>> {
    return ((await this.rpc({ method: 'wsHoldersOf', handle: this.handle, path })) as { holders: Array<{ did: string; role: 'admin' | 'manager' | 'editor' | 'viewer'; via: string; group?: string }> }).holders;
  }

  /** Allow or refuse relays for this workspace. Admin-only. Every member's device follows it once it has synced. */
  async setRelaysAllowed(
    allow: boolean,
    only?: Array<{ url: string; kind: 'serverless' | 'server'; host: string; operator: string }>,
  ): Promise<void> {
    await this.rpc({ method: 'wsSetRelaysAllowed', handle: this.handle, allow, ...(only ? { only } : {}) });
  }

  /** Everyone this workspace has been told is no longer a member, oldest first. */
  async revokedMembers(): Promise<WireRevocation[]> {
    const result = (await this.rpc({ method: 'wsRevokedMembers', handle: this.handle })) as WsRevokedMembersResult;
    return result.revocations;
  }

  /**
   * Everyone in the workspace, and how each got in, newest first. The
   * Owner's, an Admin's or a Manager's device.
   *
   * A request's `claimedName` is what the asker typed, not who they are:
   * anything showing it must show it as their claim.
   */
  async listMembers(): Promise<WireMember[]> {
    const result = (await this.rpc({ method: 'wsListMembers', handle: this.handle })) as WsListMembersResult;
    return result.members;
  }

  /** Make a group; returns its id. The Owner's, an Admin's or a Manager's device. */
  async createGroup(name: string): Promise<string> {
    const r = (await this.rpc({ method: 'wsGroup', handle: this.handle, op: 'create', name })) as WsGroupResult;
    return r.id!;
  }

  async renameGroup(id: string, name: string): Promise<void> {
    await this.rpc({ method: 'wsGroup', handle: this.handle, op: 'rename', id, name });
  }

  /** Put a member in a group. Needs reach over every role the group holds. */
  async addToGroup(id: string, did: string): Promise<void> {
    await this.rpc({ method: 'wsGroup', handle: this.handle, op: 'add', id, did });
  }

  /** Take a member out of a group. Needs reach over every role the group holds. */
  async removeFromGroup(id: string, did: string): Promise<void> {
    await this.rpc({ method: 'wsGroup', handle: this.handle, op: 'remove', id, did });
  }

  async deleteGroup(id: string): Promise<void> {
    await this.rpc({ method: 'wsGroup', handle: this.handle, op: 'delete', id });
  }

  /** Give a group a role on the workspace, or none (null). */
  async setGroupRole(id: string, role: Role | null): Promise<void> {
    await this.rpc({ method: 'wsGroup', handle: this.handle, op: 'role', id, role });
  }

  /** The workspace's groups. */
  async listGroups(): Promise<WireGroup[]> {
    return ((await this.rpc({ method: 'wsListGroups', handle: this.handle })) as WsListGroupsResult).groups;
  }

  // Forms inside the workspace (Workspace.publishForm and the rest; workspace-protocol#166).

  /** Publish one of a table's form views, or publish it again. From someone who manages the table's path. */
  async publishForm(input: { path: string; form: string; definition: Record<string, unknown>; senders: FormSenders }): Promise<void> {
    await this.rpc({ method: 'wsForm', handle: this.handle, op: 'publish', ...input });
  }

  /** Take a form back: nobody sends to it from now on. */
  async unpublishForm(path: string, form: string): Promise<void> {
    await this.rpc({ method: 'wsForm', handle: this.handle, op: 'unpublish', path, form });
  }

  /** A form as published now, or null. */
  async publishedForm(path: string, form: string): Promise<PublishedForm | null> {
    return ((await this.rpc({ method: 'wsForm', handle: this.handle, op: 'published', path, form })) as WsFormResult).published ?? null;
  }

  /** Every form published in the workspace now. */
  async publishedForms(): Promise<PublishedForm[]> {
    return ((await this.rpc({ method: 'wsForm', handle: this.handle, op: 'all' })) as WsFormResult).all ?? [];
  }

  /** The forms this device's member may send to. */
  async formsFor(): Promise<FormToSend[]> {
    return ((await this.rpc({ method: 'wsForm', handle: this.handle, op: 'forSending' })) as WsFormResult).forms ?? [];
  }

  /** Send an entry (the `.table` library's FormEntry) to a form. Throws when the workspace refuses it. */
  async sendFormEntry(input: { path: string; form: string; entry: Record<string, unknown> }): Promise<{ entry: string }> {
    return { entry: ((await this.rpc({ method: 'wsForm', handle: this.handle, op: 'send', ...input })) as WsFormResult).entry! };
  }

  /** The entries sent to the forms on `path` that haven't become rows, opened. For a device that reads the table. */
  async formEntries(path: string): Promise<OpenedFormEntry[]> {
    return ((await this.rpc({ method: 'wsForm', handle: this.handle, op: 'entries', path })) as WsFormResult).entries ?? [];
  }

  /** Say an entry became a row of its table. From a device that edits the table. */
  async entryTaken(path: string, form: string, entry: string): Promise<void> {
    await this.rpc({ method: 'wsForm', handle: this.handle, op: 'taken', path, form, entryId: entry });
  }

  /** Whether this device's member may erase from `path`: anything by choice, or, for another `reason`, an answer. */
  async mayErase(path: string, reason: EraseReason = 'chosen'): Promise<boolean> {
    return ((await this.rpc({ method: 'wsErase', handle: this.handle, op: 'may', path, reason })) as WsEraseResult).may ?? false;
  }

  /** The last `n` entries that other devices wrote, the newest first. */
  async lastFromOthers(n: number): Promise<Uint8Array[]> {
    return (((await this.rpc({ method: 'wsErase', handle: this.handle, op: 'others', count: n })) as WsEraseResult).others ?? []).map(hexToBytes);
  }

  /** Which of these rows may not be erased for now (Workspace.keptBack). */
  async keptBack(path: string, rows: readonly string[]): Promise<string[]> {
    return ((await this.rpc({ method: 'wsErase', handle: this.handle, op: 'kept', path, ids: [...rows] })) as WsEraseResult).kept ?? [];
  }

  /** Erase from the table at `path`, for good and everywhere (Workspace.erase). `then`: the entry that ends the values it was in. */
  async erase(
    input: { path: string; reason: EraseReason; at?: number; what?: readonly ErasedThing[]; whole?: true; waits?: true; request?: string },
    then?: { entry: Uint8Array; paths?: readonly string[]; editors?: boolean; values?: readonly ValueRef[]; clears?: readonly ValueRef[]; replaces?: ReadonlyArray<{ from: ValueRef; to: ValueRef }> },
  ): Promise<string> {
    const { what, ...rest } = input;
    return ((await this.rpc({
      method: 'wsErase',
      handle: this.handle,
      op: 'erase',
      ...rest,
      ...(what ? { what: [...what] } : {}),
      ...(then
        ? {
            then: {
              entryHex: bytesToHex(then.entry),
              ...(then.paths ? { paths: [...then.paths] } : {}),
              ...(then.editors ? { editors: true as const } : {}),
              ...(then.values ? { values: [...then.values] } : {}),
              ...(then.clears ? { clears: [...then.clears] } : {}),
              ...(then.replaces ? { replaces: [...then.replaces] } : {}),
            },
          }
        : {}),
    })) as WsEraseResult).cid!;
  }

  /** Erase an answer this device's member sent to a form published to members. */
  async eraseSent(path: string, entry: string): Promise<void> {
    await this.rpc({ method: 'wsErase', handle: this.handle, op: 'own', path, entry });
  }

  /** What was erased for good, as far as this device can read it, with a stamp; null where `stamp`, from last time, is still the one. */
  async erasures(stamp?: string): Promise<{ stamp: string; erasures: Erasure[]; days: Array<AnswerDays & { path: string }> } | null> {
    const now = (await this.rpc({ method: 'wsErase', handle: this.handle, op: 'list', ...(stamp === undefined ? {} : { stamp }) })) as WsEraseResult;
    return now.erasures === undefined ? null : { stamp: now.stamp!, erasures: now.erasures, days: now.days ?? [] };
  }

  /** Give answers another last day (Workspace.setAnswerDays): for whoever may erase from the table by choice. */
  async setAnswerDays(path: string, days: readonly AnswerDays[]): Promise<void> {
    await this.rpc({ method: 'wsErase', handle: this.handle, op: 'days', path, days: [...days] });
  }

  /** Say that this device has carried these out. */
  async eraseDone(cids: readonly string[]): Promise<void> {
    await this.rpc({ method: 'wsErase', handle: this.handle, op: 'done', ids: [...cids] });
  }

  /** How far each erasure this device's member may ask about has got. */
  async erasureProgress(): Promise<ErasureProgress[]> {
    return ((await this.rpc({ method: 'wsErase', handle: this.handle, op: 'progress' })) as WsEraseResult).progress ?? [];
  }

  /** The answers a member sent by name, and the day of each: this device's own member's, where nobody is named. */
  async sentBy(did?: string): Promise<Array<{ path: string; form: string; entry: string; at: number }>> {
    return ((await this.rpc({ method: 'wsErase', handle: this.handle, op: 'by', ...(did === undefined ? {} : { did }) })) as WsEraseResult).by ?? [];
  }

  /** Where the answers members sent under these ids are, as they sent them. */
  async sentValues(entries: readonly string[]): Promise<Array<{ path: string; entry: string; refs: ValueRef[] }>> {
    return ((await this.rpc({ method: 'wsErase', handle: this.handle, op: 'sent', ids: [...entries] })) as WsEraseResult).sent ?? [];
  }

  /** Hear a request arrive: both nonces are in, so it has a code to show. */
  onRequest(cb: (request: WireRequest) => void): () => void {
    this.requestListeners.add(cb);
    return () => this.requestListeners.delete(cb);
  }

  /** Hear a request stop being pending, and why. */
  onRequestEnded(cb: (id: string, reason: RequestEnded) => void): () => void {
    this.requestEndedListeners.add(cb);
    return () => this.requestEndedListeners.delete(cb);
  }

  /**
   * Hear when status changes. Returns an unsubscribe. A change can land
   * before a caller subscribes, so read `status()` once after subscribing.
   */
  onStatus(cb: (status: WsStatusResult) => void): () => void {
    this.statusListeners.add(cb);
    return () => {
      this.statusListeners.delete(cb);
    };
  }

  /** Subscribe to "an entry was appended" (local or replicated). */
  on(event: 'change', cb: ChangeListener): () => void {
    if (event !== 'change') throw new Error(`unknown event: ${String(event)}`);
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /**
   * Start (or stop) watching the working tree for external edits.
   *
   * Fires for OUR OWN writes too — the filesystem cannot distinguish them —
   * so the caller must filter echoes before writing back to the log.
   */
  /**
   * One pass over the working tree. See `Workspace.listWorkingTree` — the
   * watcher reports changes, so a file that merely exists is invisible to it.
   */
  async listWorkingTree(options?: {
    extensions?: string[];
    /** Paths the caller already has: not read, not sent. */
    except?: readonly string[];
  }): Promise<{ path: string; bytes: Uint8Array }[]> {
    const res = (await this.rpc({
      method: 'wsList',
      handle: this.handle,
      ...(options?.extensions ? { extensions: options.extensions } : {}),
      ...(options?.except ? { except: [...options.except] } : {}),
    })) as WsListResult;
    return res.files.map(f => ({ path: f.path, bytes: hexToBytes(f.bytesHex) }));
  }

  /** Bring the folder's images and other files level with the log. */
  async syncFiles(input: SyncFilesInput): Promise<SyncFilesResult> {
    return (await this.rpc({ method: 'wsSyncFiles', handle: this.handle, ...input })) as SyncFilesResult;
  }

  async writeBlobBytes(content: Uint8Array, paths?: readonly string[]): Promise<TrackedFile['ref']> {
    return (await this.rpc({ method: 'wsWriteBlob', handle: this.handle, bytesHex: bytesToHex(content), ...(paths ? { paths: [...paths] } : {}) })) as TrackedFile['ref'];
  }

  async readBlobBytes(ref: TrackedFile['ref']): Promise<Uint8Array> {
    const r = (await this.rpc({ method: 'wsReadBlob', handle: this.handle, ref })) as { bytesHex: string };
    return hexToBytes(r.bytesHex);
  }

  /**
   * Keep values where they can be erased, each sealed for those who may open
   * it (everyone who reads `path`, unless `for` says otherwise). Name them in
   * the entry that says what they are (`write`'s `values`): until then no
   * other device has them.
   */
  async putValues(contents: readonly Uint8Array[], opts: { path: string; for?: ValueReaders }): Promise<ValueRef[]> {
    return ((await this.rpc({ method: 'wsValues', handle: this.handle, op: 'put', valuesHex: contents.map(bytesToHex), ...opts })) as WsValuesResult).refs!;
  }

  /** How each of these stands on this device, in order. Never waits for one: `onValues` says when one comes. */
  async readValues(refs: readonly ValueRef[]): Promise<ValueState[]> {
    const { values } = (await this.rpc({ method: 'wsValues', handle: this.handle, op: 'read', refs: [...refs] })) as WsValuesResult;
    return values!.map((v) => (v.state === 'here' ? { state: v.state, bytes: base64ToBytes(v.b64), for: v.for, ...(v.old ? { old: true as const } : {}) } : v));
  }

  /** Erase values from every device, for good, with whatever they were sealed again as. From someone who edits their path. */
  async clearValues(refs: readonly ValueRef[]): Promise<void> {
    await this.rpc({ method: 'wsValues', handle: this.handle, op: 'clear', refs: [...refs] });
  }

  /**
   * Seal values again for others and clear them as they were, in one step. The
   * old refs read as the new ones, which this returns. `entry`: what to say in
   * the log with it.
   */
  async sealValuesAgain(refs: readonly ValueRef[], opts: { for: ValueReaders; path?: string; entry?: Uint8Array }): Promise<ValueRef[]> {
    return ((await this.rpc({
      method: 'wsValues',
      handle: this.handle,
      op: 'again',
      refs: [...refs],
      for: opts.for,
      ...(opts.path === undefined ? {} : { path: opts.path }),
      ...(opts.entry === undefined ? {} : { entryHex: bytesToHex(opts.entry) }),
    })) as WsValuesResult).refs!;
  }

  /** Hear of values as they come, and as they go: what holds one that went lets go of it. */
  onValues(cb: (change: ValuesChange) => void): () => void {
    this.valuesListeners.add(cb);
    return () => {
      this.valuesListeners.delete(cb);
    };
  }

  async watchWorkingTree(
    cb: (path: string, bytes: Uint8Array | null) => void,
    options: { textExtensions?: string[] } = {},
  ): Promise<() => void> {
    this.workingTreeListeners.add(cb);
    if (this.workingTreeListeners.size === 1) {
      await this.rpc({ method: 'wsWatch', handle: this.handle, enabled: true, ...options });
    }
    return () => {
      this.workingTreeListeners.delete(cb);
      if (this.workingTreeListeners.size === 0) {
        void this.rpc({ method: 'wsWatch', handle: this.handle, enabled: false }).catch(() => {});
      }
    };
  }

  /**
   * Flush the transport form (`.workspace/store/v1/`) so the folder is a
   * complete copy. Close does this implicitly; call it before sharing.
   */
  async flushStore(): Promise<{ written: number } | null> {
    const r = (await this.rpc({ method: 'wsFlush', handle: this.handle })) as {
      written: number | null;
    };
    return r.written === null ? null : { written: r.written };
  }

  /**
   * Share one file of this workspace live, to one person: the link's value,
   * for `<web client>#share=`. Each call makes a new link; several people on
   * one file each get their own. `folder` and `identitySeedHex` are this
   * workspace's, as it was opened with; `path` is absolute.
   */
  async shareLive(opts: {
    folder: string;
    identitySeedHex: Hex;
    path: string;
    with?: string[];
    access: 'view' | 'edit';
    expiresAt: number | null;
    relay?: string;
  }): Promise<WsShareResult> {
    return (await this.rpc({ method: 'wsShare', handle: this.handle, ...opts })) as WsShareResult;
  }

  /** Turn a live share off: its guest is told, and the link stops working. */
  async revokeShare(id: string): Promise<void> {
    await this.rpc({ method: 'wsShareRevoke', id, handle: this.handle });
  }

  /**
   * Tell the guests of this device's links that the file at `path` (absolute)
   * changed. For a child that can't watch the folder itself, as on iOS.
   */
  async shareChanged(path: string): Promise<void> {
    await this.rpc({ method: 'wsShareChanged', path });
  }

  /**
   * What was at `from` is at `to` now (both absolute): renamed, moved, or made
   * a TextBundle on this device. Every link covering it follows it there.
   */
  async shareMoved(from: string, to: string): Promise<void> {
    await this.rpc({ method: 'wsShareMoved', from, to });
  }

  /**
   * How this app saves what a live share's guest wrote: as its own edit, the
   * way it saves any, made to `basedOn` (null when the guest read nothing
   * first). A rejection reaches the guest as a failed save.
   */
  onShareSave(save: (path: string, bytes: Uint8Array, basedOn: Uint8Array | null) => Promise<void>): () => void {
    this.shareSaver = save;
    return () => {
      if (this.shareSaver === save) this.shareSaver = null;
    };
  }

  private async answerShareSave(evt: ShareSaveEvent): Promise<void> {
    let error: string | undefined;
    try {
      if (!this.shareSaver) throw new Error('this app can’t save a guest’s edit yet');
      await this.shareSaver(evt.path, hexToBytes(evt.bytesHex), evt.basedOnHex === null ? null : hexToBytes(evt.basedOnHex));
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    await this.rpc(error === undefined ? { method: 'wsShareSaved', saveId: evt.saveId } : { method: 'wsShareSaved', saveId: evt.saveId, error });
  }

  /**
   * Make a link to form view `view` of the table at `path` (absolute): anyone
   * with it sees the form's questions and can add an answer, and nothing else
   * (docs/network/live-share.md, "Forms"). It works while a member whose app
   * answers for forms is online. `folder` and `identitySeedHex` are this
   * workspace's, as it was opened with. Rejects where this device can't edit.
   */
  async shareForm(opts: { folder: string; identitySeedHex: Hex; path: string; view: string; expiresAt: number | null }): Promise<WsShareResult> {
    return (await this.rpc({ method: 'wsShareForm', handle: this.handle, ...opts })) as WsShareResult;
  }

  /**
   * Answer for this workspace's forms: from now on this device serves its form
   * links, whichever member made them. `host` is given absolute paths. What it
   * throws is not told to a visitor, who hears that the form can't be reached.
   * Returns a stop.
   */
  async answerForms(opts: { folder: string; identitySeedHex: Hex }, host: FormHost): Promise<() => Promise<void>> {
    this.formHost = host;
    await this.rpc({ method: 'wsShareForms', handle: this.handle, ...opts, on: true });
    return async () => {
      if (this.formHost !== host) return;
      this.formHost = null;
      await this.rpc({ method: 'wsShareForms', handle: this.handle, ...opts, on: false });
    };
  }

  private async answerShareForm(evt: ShareFormEvent): Promise<void> {
    const answer = await Promise.resolve()
      .then(() => this.formHost?.form(evt.path, evt.view) ?? null)
      .catch(() => null);
    await this.rpc({
      method: 'wsShareFormAnswer',
      formId: evt.formId,
      ...(answer === 'closed' ? { closed: true } : answer === null ? {} : { bytesHex: bytesToHex(answer) }),
    });
  }

  private async answerShareAdd(evt: ShareAddEvent): Promise<void> {
    const result = await Promise.resolve()
      .then(() => this.formHost?.add(evt.path, evt.view, { id: evt.entryId, bytes: hexToBytes(evt.bytesHex), by: evt.by as Did, extra: evt.extra }) ?? 'unavailable')
      .catch(() => 'unavailable' as const);
    await this.rpc({ method: 'wsShareAddAnswer', addId: evt.addId, result });
  }

  private async answerShareOwn(evt: ShareOwnEvent): Promise<void> {
    const own = await Promise.resolve()
      .then(() => this.formHost?.own?.(evt.entryId) ?? false)
      .catch(() => false);
    await this.rpc({ method: 'wsShareOwnAnswer', ownId: evt.ownId, own });
  }

  /** Sync once with whoever is online, then report. See `Workspace.syncOnce`. */
  async sync(opts: { timeoutMs: number }): Promise<WsSyncResult> {
    return (await this.rpc({ method: 'wsSync', handle: this.handle, timeoutMs: opts.timeoutMs })) as WsSyncResult;
  }

  async close(): Promise<void> {
    await this.rpc({ method: 'wsClose', handle: this.handle });
    // `wsClose` releases this workspace inside the child. Whether the child
    // itself should go is a different question, and the answer is no when it
    // is shared — other workspaces are still using it.
    if (this.ownsTransport) await this.transport.close();
  }

  private rpc(params: Params): Promise<unknown> {
    const id = nextRequestId++;
    const req: Request = { id, method: params.method as Method, params };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.transport.send(encode(req));
    });
  }

  private handleMessage(msg: unknown): void {
    if (!msg || typeof msg !== 'object') return;
    if ('event' in msg) {
      const evt = msg as ChangeEvent | WorkingTreeEvent | StatusEvent | ValuesEvent | RequestEvent | RequestEndedEvent | ShareSaveEvent | ShareFormEvent | ShareAddEvent | ShareOwnEvent;
      if (evt.event === 'shareSave' && evt.handle === this.handle) {
        void this.answerShareSave(evt).catch(() => {});
        return;
      }
      if (evt.event === 'shareForm' && evt.handle === this.handle) {
        void this.answerShareForm(evt).catch(() => {});
        return;
      }
      if (evt.event === 'shareAdd' && evt.handle === this.handle) {
        void this.answerShareAdd(evt).catch(() => {});
        return;
      }
      if (evt.event === 'shareOwn' && evt.handle === this.handle) {
        void this.answerShareOwn(evt).catch(() => {});
        return;
      }
      if (evt.event === 'status' && evt.handle === this.handle) {
        const { event: _event, handle: _handle, ...status } = evt;
        this._writable = status.writable !== false;
        for (const cb of this.statusListeners) cb(status);
        return;
      }
      if (evt.event === 'values' && evt.handle === this.handle) {
        for (const cb of this.valuesListeners) cb({ arrived: evt.arrived, gone: evt.gone });
        return;
      }
      if (evt.event === 'request' && evt.handle === this.handle) {
        const { event: _event, handle: _handle, ...request } = evt;
        for (const cb of this.requestListeners) cb(request);
        return;
      }
      if (evt.event === 'requestEnded' && evt.handle === this.handle) {
        for (const cb of this.requestEndedListeners) cb(evt.id, evt.reason);
        return;
      }
      if (evt.event === 'workingTree' && evt.handle === this.handle) {
        const wt = evt as WorkingTreeEvent;
        const bytes = wt.bytesHex === null ? null : hexToBytes(wt.bytesHex);
        for (const cb of this.workingTreeListeners) cb(wt.path, bytes);
        return;
      }
      if (evt.event === 'change' && evt.handle === this.handle) {
        this._length = evt.length;
        for (const cb of this.listeners) cb();
      }
      return;
    }
    const r = msg as { id: number; ok: boolean; result?: unknown; error?: { message: string } };
    const pending = this.pending.get(r.id);
    if (!pending) return;
    this.pending.delete(r.id);
    if (r.ok) pending.resolve(r.result);
    else pending.reject(new Error(r.error?.message ?? 'IPC error'));
  }
}

/**
 * Live share from this device as its own root, for files and folders in no
 * workspace (#186 § 7): a child that holds no workspace, only links. Each link
 * is served while the child runs and nowhere else, and nothing records it but
 * the app. A guest's save is written to the file as it is.
 */
export class RemoteOwnSharing {
  private pending = new Map<number, Pending>();
  private readonly transport: Transport;
  private readonly identitySeedHex: Hex;
  /** Whether closing this closes the child too: false where the child is shared with workspaces. */
  private readonly ownsTransport: boolean;

  constructor(transport: Transport, identitySeedHex: Hex, ownsTransport = true) {
    this.transport = transport;
    this.identitySeedHex = identitySeedHex;
    this.ownsTransport = ownsTransport;
    this.transport.onMessage((msg) => {
      const r = msg as { id?: number; ok: boolean; result?: unknown; error?: { message: string } };
      if (typeof r.id !== 'number') return;
      const pending = this.pending.get(r.id);
      if (!pending) return;
      this.pending.delete(r.id);
      if (r.ok) pending.resolve(r.result);
      else pending.reject(new Error(r.error?.message ?? 'IPC error'));
    });
  }

  /**
   * Share the file or folder at `path` (absolute, inside `folder`) for one
   * person: the link's value, for `<web client>#share=`. `folder` is what the
   * link is made from, a file's own folder; `with`, more of it the link also
   * covers, as a Markdown file's `Name.assets/`.
   */
  async share(opts: { folder: string; path: string; with?: string[]; access: 'view' | 'edit'; expiresAt: number | null; relay?: string }): Promise<WsShareResult> {
    return (await this.rpc({ method: 'ownShare', identitySeedHex: this.identitySeedHex, ...opts })) as WsShareResult;
  }

  /** Turn a link off: its guest is told, and it stops working. */
  async revoke(id: string): Promise<void> {
    await this.rpc({ method: 'wsShareRevoke', id });
  }

  /** The file at `path` (absolute) changed: its guests are told. Only where the child can't watch the folder. */
  async changed(path: string): Promise<void> {
    await this.rpc({ method: 'wsShareChanged', path });
  }

  /** What was at `from` is at `to` now (both absolute): every link covering it follows it. */
  async moved(from: string, to: string): Promise<void> {
    await this.rpc({ method: 'wsShareMoved', from, to });
  }

  /** Every link stops: its guest sees this device go offline. */
  async close(): Promise<void> {
    if (this.ownsTransport) await this.transport.close();
  }

  private rpc(params: Params): Promise<unknown> {
    const id = nextRequestId++;
    const req: Request = { id, method: params.method as Method, params };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.transport.send(encode(req));
    });
  }
}

// ----- hex helpers ----------------------------------------------------------

function hexToBytes(hex: Hex): Uint8Array {
  if (hex.length % 2 !== 0) throw new Error('odd-length hex');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.substr(i * 2, 2), 16);
  }
  return out;
}

function bytesToHex(b: Uint8Array): Hex {
  let s = '';
  for (let i = 0; i < b.length; i++) {
    s += b[i]!.toString(16).padStart(2, '0');
  }
  return s;
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_VALUE = (() => {
  const table = new Uint8Array(128).fill(255);
  for (let i = 0; i < BASE64.length; i++) table[BASE64.charCodeAt(i)] = i;
  return table;
})();

/** Base64 to bytes, straight into the array: no string per byte, as hex decoding made. */
export function base64ToBytes(text: string): Uint8Array {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 61) end--; // '='
  const out = new Uint8Array(Math.floor((end * 3) / 4));
  let at = 0;
  let bits = 0;
  let held = 0;
  for (let i = 0; i < end; i++) {
    const v = BASE64_VALUE[text.charCodeAt(i)] ?? 255;
    if (v === 255) throw new Error('not base64');
    bits = (bits << 6) | v;
    held += 6;
    if (held >= 8) {
      held -= 8;
      out[at++] = (bits >> held) & 0xff;
    }
  }
  return at === out.length ? out : out.subarray(0, at);
}
