// WorkspaceChild — hosts one or more live Workspace instances, dispatching
// the wire protocol in ./protocol.ts. Mirrors @workspace.sh/p2p-runtime's
// own Child class (same wire shape: line-delimited JSON, id-correlated
// request/response, unsolicited events) but for Workspace-level operations
// instead of Log-level ones.
//
// Runs inside the spawned Node child process — the ONLY place this package's
// fs/sodium/UCAN/node:crypto-heavy code actually executes. The RN/Hermes
// side never imports @workspace.sh/workspace directly; it talks to this
// class's counterpart on the wire via RemoteWorkspace (./remote.node.ts /
// ./remote.macos.ts).

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
// Framing only — NOT the `/ipc` barrel, which re-exports NodeTransport and so
// drags node:child_process into the Bare worklet graph (#229).
import { encode, LineDecoder } from '@workspace.sh/p2p-runtime/ipc/framing';
import { decodeInvite } from '@workspace.sh/portable-bootstrap';
import { Workspace, type RelaySocketFactory } from '../index.ts';
import type { SerialisedEnvelope } from '@workspace.sh/portable-bootstrap';
import type { AskStage, JoinStage } from '../types.ts';
import type { Did } from '@workspace.sh/p2p-runtime';
import { stat } from 'fs/promises';
import b4a from 'b4a';
import { guestDidFor } from '../share/guest-key.ts';
import type {
  AskCodeEvent,
  AskProgressEvent,
  BootstrapNode,
  ChangeEvent,
  ChildToParent,
  Hex,
  JoinProgressEvent,
  Params,
  Request,
  RequestEndedEvent,
  RequestEvent,
  WsAskCancelResult,
  WsCloseResult,
  WsEntriesResult,
  WsFlushResult,
  WsSyncResult,
  WsWatchResult,
  WorkingTreeEvent,
  WsInfoResult,
  WsListResult,
  WsInviteResult,
  WsJoinCancelResult,
  WsRequestListResult,
  WsRequestRespondResult,
  WsCreateInviteResult,
  WsListInvitesResult,
  WsRevokeInviteResult,
  WsRevokeMemberResult,
  WsSetMemberRoleResult,
  WsSetRelaysAllowedResult,
  WsRevokedMembersResult,
  WsListMembersResult,
  WsAuthoredEntriesResult,
  WsDeviceNamesResult,
  WsCertificateResult,
  WsPeopleResult,
  WsGrantDeviceResult,
  WsRequestsEnabledResult,
  StatusEvent,
  WsStatusResult,
  WsWriteResult,
  WsShareResult,
  WsLinkSharesResult,
  WsShareLinkResult,
  ShareSaveEvent,
} from './protocol.ts';

/**
 * Live share's sharing side, for a platform that can run it (the Node child,
 * through @workspace.sh/share): one per folder and identity, holding that
 * folder's shares open at a relay. Supplied by the entry point, so the
 * worklet's bundle doesn't carry it.
 */
export type StartSharing = (opts: {
  seed: Uint8Array;
  /** The workspace's root DID, and this device's membership from it: a guest's grant extends it. */
  rootDid: Did;
  membership(): Uint8Array | Promise<Uint8Array>;
  isRevoked?(cid: string): boolean;
  relay: string;
  folder: string;
  /** Save a guest's write as this device's edit: `path` relative to `folder`. */
  save(path: string, bytes: Uint8Array, basedOn: Uint8Array | null): Promise<void>;
  /** How many of the workspace's devices are online now, this one included. */
  online?(): number;
}) => Promise<ChildSharing>;

export interface ChildSharing {
  share(spec: { paths: string[]; access: 'view' | 'edit'; expiresAt: number | null }): Promise<{
    id: string;
    fragment: string;
    /** Where any member waits for the guest at the relay (workspace#1088). */
    meet?: string;
    /** Whom the link was made for. */
    guest: Did;
    /** The guest's grant, for the record: with the guest's key, the link. */
    grant?: Uint8Array;
    revoke(): void;
    /** The `/ucan/revoke` of each delegation made to the guest (UCAN containers). */
    revocations(): Promise<Uint8Array[]>;
  }>;
  /**
   * Serve a link another member made, as the workspace records it: any member
   * can check its guest's grant against the workspace's root. Returns a stop.
   */
  serve?(recorded: { id: string; guest: Did; paths: string[]; access: 'view' | 'edit'; expiresAt: number | null; meet: string }): () => void;
  /** The link to a share this device made, made again: null if it didn't make it. */
  linkAgain?(recorded: { id: string; guest: Did; paths: string[]; access: 'view' | 'edit'; expiresAt: number | null; meet: string; grant: Uint8Array }): string | null;
  /** A file changed on this device, `path` relative to the folder: its guests are told. */
  changed(path: string): void;
  /** What was at `from` is at `to` now, relative to the folder: its shares follow it. */
  moved(from: string, to: string): void;
  close(): Promise<void>;
}

/** A sharing the child runs, for one folder and identity. */
interface HeldSharing {
  sharing: Promise<ChildSharing>;
  handles: string[];
  folder: string;
  ids: Set<string>;
}

/** How long a guest's save waits for the app's answer before it is refused. */
const SHARE_SAVE_MS = 30_000;

export class WorkspaceChild {
  private workspaces = new Map<string, Workspace>();
  /**
   * Workspaces opened by `wsOpen`, by what they were opened with, and the
   * handles holding each. A second `wsOpen` of the same store shares the one
   * already open rather than opening it again, which RocksDB refuses with
   * "File descriptor could not be locked" (#624). It is closed when its last
   * handle closes.
   */
  private opened = new Map<string, { ws: Workspace; handles: Set<string> }>();
  /** Stores still opening, by the same key: a second open waits for the first and shares it. */
  private opening = new Map<string, Promise<Workspace>>();
  private openedKeyOf = new Map<string, string>();
  /** Each handle's event subscriptions, dropped when that handle closes. */
  private subscriptions = new Map<string, Array<() => void>>();
  /** Active working-tree watchers, by handle. */
  private watchers = new Map<string, () => void>();
  private nextHandle = 1;
  private decoder = new LineDecoder();
  private write: (s: string) => void;
  /** Joins in progress that can be cancelled, by `joinId`. */
  private joins = new Map<string, AbortController>();
  /** Asks in progress that can be cancelled, by `askId`. */
  private asks = new Map<string, AbortController>();
  /** The DHT used when a create or open request names none. */
  private defaultBootstrap: BootstrapNode[] | undefined;
  /** The relays every workspace this child opens may meet its devices through. */
  private relays: string[];
  /** Opens a relay's WebSocket where the platform has none of its own. */
  private relaySocket: RelaySocketFactory | undefined;
  /** Live share's sharing side, where this platform runs it. */
  private startSharing: StartSharing | undefined;
  /**
   * Sharing, by folder and identity. `handles`: the open handles that asked it
   * for a link, oldest first; a guest's save goes to the newest, so a workspace
   * opened again (or by an app that reloaded) takes its guests' saves. `ids`:
   * its links.
   */
  private sharings = new Map<string, HeldSharing>();
  /** Live shares, by id. */
  private shares = new Map<string, { revoke(): void; revocations(): Promise<Uint8Array[]>; handle: string }>();
  /** Guests' saves waiting for the app's answer, by `saveId`. */
  private shareSaves = new Map<number, { resolve(): void; reject(e: Error): void }>();
  private nextSaveId = 1;

  constructor(
    write: (s: string) => void,
    options: { bootstrap?: BootstrapNode[]; relays?: string[]; relaySocket?: RelaySocketFactory; startSharing?: StartSharing } = {},
  ) {
    this.write = write;
    this.defaultBootstrap = options.bootstrap;
    this.relays = options.relays ?? [];
    this.relaySocket = options.relaySocket;
    this.startSharing = options.startSharing;
  }

  /** The sharing this child runs for a folder and identity, started the first time it's needed. */
  private heldSharing(ws: Workspace, handle: string, folder: string, seedHex: string, relay: string, startSharing: StartSharing): HeldSharing {
    const key = [folder, seedHex, relay].join('\0');
    let held = this.sharings.get(key);
    if (!held) {
      const made: HeldSharing = {
        handles: [],
        folder,
        ids: new Set(),
        sharing: startSharing({
          seed: hexToBytes(seedHex),
          rootDid: ws.rootDid,
          membership: () => ws.membership(),
          isRevoked: (cid) => ws.isRevoked(cid),
          relay,
          folder,
          save: (path, bytes, basedOn) => this.askAppToSave(made.handles.at(-1)!, `${folder}/${path}`, bytes, basedOn),
          online: () => (ws.status().peers ?? 0) + 1,
        }),
      };
      made.sharing.catch(() => this.sharings.delete(key));
      this.sharings.set(key, made);
      held = made;
    }
    held.handles = [...held.handles.filter((h) => h !== handle), handle];
    return held;
  }

  /** The links on record each open workspace serves here: its handle's stops, by share id. */
  /** What each handle was opened with, for the links this device made: its folder and identity seed. */
  private openedWith = new Map<string, { folder: string; seedHex: string }>();

  private memberServing = new Map<string, { timer: ReturnType<typeof setInterval>; served: Map<string, () => void> }>();

  /**
   * Serve every link on record that another member made (workspace#1088), so
   * a link stays up while any member who holds the files is online: the
   * sharing device going offline doesn't take it down. Looked at once now and
   * every 15 s; a link turned off or expired stops being served here.
   */
  private serveMembersLinks(ws: Workspace, handle: string, folder: string, seedHex: string): void {
    const startSharing = this.startSharing;
    const relay = this.relays[0];
    if (!startSharing || !relay || this.memberServing.has(handle)) return;
    const served = new Map<string, () => void>();
    const look = async () => {
      if (!this.workspaces.has(handle)) return;
      let links: Awaited<ReturnType<Workspace['linkShares']>>;
      try {
        links = await ws.linkShares();
      } catch {
        return;
      }
      const on = new Set<string>();
      for (const link of links) {
        if (link.meet === undefined) continue;
        on.add(link.id);
        if (served.has(link.id)) continue;
        const held = this.heldSharing(ws, handle, folder.replace(/\/+$/, ''), seedHex, relay, startSharing);
        // A link this device made is served already, by the share that made it.
        if (held.ids.has(link.id)) continue;
        const sharing = await held.sharing.catch(() => null);
        if (sharing?.serve === undefined) continue;
        served.set(
          link.id,
          sharing.serve({ id: link.id, guest: link.guest as Did, paths: [link.path, ...(link.also ?? [])], access: link.access, expiresAt: link.expiresAt, meet: link.meet }),
        );
      }
      for (const [id, stop] of served) {
        if (on.has(id)) continue;
        stop();
        served.delete(id);
      }
    };
    const timer = setInterval(() => void look(), 15_000);
    if (typeof (timer as { unref?: () => void }).unref === 'function') (timer as { unref: () => void }).unref();
    this.memberServing.set(handle, { timer, served });
    void look();
  }

  /** Stop serving other members' links for this handle. */
  private stopMembersLinks(handle: string): void {
    const serving = this.memberServing.get(handle);
    if (!serving) return;
    clearInterval(serving.timer);
    for (const stop of serving.served.values()) stop();
    this.memberServing.delete(handle);
  }

  /**
   * Close every workspace this child holds, each flushing its log into its
   * folder. For the parent going away without closing them: an app that quits.
   * A workspace that fails to close does not stop the others.
   */
  async closeAll(): Promise<void> {
    for (const handle of [...this.memberServing.keys()]) this.stopMembersLinks(handle);
    // Guests see the sharer go offline.
    const sharings = [...this.sharings.values()];
    this.sharings.clear();
    this.shares.clear();
    await Promise.all(sharings.map((s) => s.sharing.then((x) => x.close()).catch(() => {})));
    for (const stop of this.watchers.values()) stop();
    this.watchers.clear();
    // A Set: handles sharing one opened store (#624) must close it once.
    const open = [...new Set(this.workspaces.values())];
    this.workspaces.clear();
    this.opened.clear();
    this.openedKeyOf.clear();
    for (const unsubscribes of this.subscriptions.values()) for (const unsubscribe of unsubscribes) unsubscribe();
    this.subscriptions.clear();
    await Promise.all(open.map((ws) => ws.close().catch(() => {})));
  }

  /** Feed a chunk read from stdin. Dispatches each complete message. */
  async feed(chunk: string): Promise<void> {
    const messages = this.decoder.feed(chunk);
    const opens: Promise<void>[] = [];
    for (const m of messages) {
      const req = m as Request;
      // Requests run in order, except a join and its cancel. A join can take
      // minutes and nothing that follows depends on it, and a cancel must not
      // wait behind the join it cancels, even in the same chunk.
      const method = req.params?.method;
      if (method === 'wsJoin' || method === 'wsJoinCancel' || method === 'wsAskToJoin' || method === 'wsAskCancel') {
        void this.handle(req);
      } else if (method === 'wsOpen') {
        // An open can wait a minute for a member to update an older copy, and
        // the requests sent while this child started arrive as one chunk.
        opens.push(this.handle(req));
      } else await this.handle(req);
    }
    await Promise.all(opens);
  }

  private async handle(req: Request): Promise<void> {
    try {
      const result = await this.dispatch(req.params);
      this.send({ id: req.id, ok: true, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.send({ id: req.id, ok: false, error: { message } });
    }
  }

  /** Hand a guest's save to the app, and wait for its answer. */
  private askAppToSave(handle: string, path: string, bytes: Uint8Array, basedOn: Uint8Array | null): Promise<void> {
    const saveId = this.nextSaveId++;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.shareSaves.delete(saveId);
        reject(new Error('the sharer couldn’t save it'));
      }, SHARE_SAVE_MS);
      this.shareSaves.set(saveId, {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      const evt: ShareSaveEvent = {
        event: 'shareSave',
        handle,
        saveId,
        path,
        bytesHex: bytesToHex(bytes),
        basedOnHex: basedOn === null ? null : bytesToHex(basedOn),
      };
      this.send(evt);
    });
  }

  private async dispatch(params: Params): Promise<unknown> {
    switch (params.method) {
      case 'wsCreate': {
        const ws = await Workspace.create({
          createRuntime,
          folder: params.folder,
          name: params.name,
          storage: params.storage,
          rootSeed: params.rootSeedHex ? hexToBytes(params.rootSeedHex) : undefined,
          identitySeed: params.identitySeedHex
            ? hexToBytes(params.identitySeedHex)
            : undefined,
          bootstrap: params.bootstrap ?? this.defaultBootstrap,
          relays: params.relays ?? this.relays,
          ...(this.relaySocket ? { relaySocket: this.relaySocket } : {}),
        });
        return this.track(ws);
      }
      case 'wsOpen': {
        // Shared only when everything the open depends on matches: the same
        // store opened by another identity, or as admin where it was opened as
        // a member, must not quietly come back as the other.
        const key = [
          params.folder.replace(/\/+$/, ''),
          params.storage?.replace(/\/+$/, '') ?? '',
          params.identitySeedHex,
          params.rootSeedHex ?? '',
        ].join('\0');
        const already = this.opened.get(key);
        if (already !== undefined) {
          const info = this.track(already.ws);
          already.handles.add(info.handle);
          this.openedKeyOf.set(info.handle, key);
          // Every handle on it knows what it was opened with, not only the first: links made here are found through any.
          this.openedWith.set(info.handle, { folder: params.folder.replace(/\/+$/, ''), seedHex: params.identitySeedHex });
          return info;
        }
        let opening = this.opening.get(key);
        if (opening === undefined) {
          opening = Workspace.open({
            createRuntime,
            folder: params.folder,
            storage: params.storage,
            identitySeed: hexToBytes(params.identitySeedHex),
            ...(params.rootSeedHex !== undefined ? { rootSeed: hexToBytes(params.rootSeedHex) } : {}),
            bootstrap: params.bootstrap ?? this.defaultBootstrap,
            relays: params.relays ?? this.relays,
            ...(this.relaySocket ? { relaySocket: this.relaySocket } : {}),
          }).finally(() => this.opening.delete(key));
          this.opening.set(key, opening);
        }
        const ws = await opening;
        const info = this.track(ws);
        const shared = this.opened.get(key);
        if (shared !== undefined) shared.handles.add(info.handle);
        else this.opened.set(key, { ws, handles: new Set([info.handle]) });
        this.openedKeyOf.set(info.handle, key);
        // Its members' links are served from here too, while it's open.
        this.openedWith.set(info.handle, { folder: params.folder.replace(/\/+$/, ''), seedHex: params.identitySeedHex });
        this.serveMembersLinks(ws, info.handle, params.folder, params.identitySeedHex);
        return info;
      }
      case 'wsJoin': {
        const { joinId } = params;
        const controller = new AbortController();
        if (joinId !== undefined) this.joins.set(joinId, controller);
        try {
          const ws = await Workspace.join({
            createRuntime,
            link: params.link,
            folder: params.folder,
            storage: params.storage,
            identitySeed: hexToBytes(params.identitySeedHex),
            bootstrap: params.bootstrap ?? this.defaultBootstrap,
            relays: params.relays ?? this.relays,
            ...(this.relaySocket ? { relaySocket: this.relaySocket } : {}),
            ...(params.grant !== undefined ? { grant: params.grant as SerialisedEnvelope } : {}),
            ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
            ...(params.waitForMemberMs !== undefined ? { waitForMemberMs: params.waitForMemberMs } : {}),
            ...(joinId !== undefined
              ? {
                  signal: controller.signal,
                  onProgress: (stage: JoinStage) => {
                    const evt: JoinProgressEvent = { event: 'joinProgress', joinId, stage };
                    this.send(evt);
                  },
                }
              : {}),
          });
          return this.track(ws);
        } finally {
          if (joinId !== undefined) this.joins.delete(joinId);
        }
      }
      case 'wsJoinCancel': {
        const join = this.joins.get(params.joinId);
        join?.abort();
        return { cancelled: join !== undefined } satisfies WsJoinCancelResult;
      }
      case 'wsAskToJoin': {
        const { askId } = params;
        const controller = new AbortController();
        if (askId !== undefined) this.asks.set(askId, controller);
        try {
          const ws = await Workspace.askToJoin({
            createRuntime,
            link: params.link,
            folder: params.folder,
            name: params.name,
            storage: params.storage,
            identitySeed: hexToBytes(params.identitySeedHex),
            bootstrap: params.bootstrap ?? this.defaultBootstrap,
            relays: params.relays ?? this.relays,
            ...(this.relaySocket ? { relaySocket: this.relaySocket } : {}),
            ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
            ...(params.invite === undefined ? {} : { invite: decodeInvite(params.invite) }),
            ...(params.again === true ? { again: true } : {}),
            ...(askId !== undefined
              ? {
                  signal: controller.signal,
                  onStage: (stage: AskStage) => {
                    const evt: AskProgressEvent = { event: 'askProgress', askId, stage };
                    this.send(evt);
                  },
                  onCode: (code: string) => {
                    const evt: AskCodeEvent = { event: 'askCode', askId, code };
                    this.send(evt);
                  },
                }
              : {}),
          });
          return this.track(ws);
        } finally {
          if (askId !== undefined) this.asks.delete(askId);
        }
      }
      case 'wsAskCancel': {
        const ask = this.asks.get(params.askId);
        ask?.abort();
        return { cancelled: ask !== undefined } satisfies WsAskCancelResult;
      }
      case 'wsInvite': {
        const ws = this.require(params.handle);
        await ws.invite(params.recipientDid as Did, params.role);
        return { ok: true } satisfies WsInviteResult;
      }
      case 'wsRequestsEnabled': {
        const ws = this.require(params.handle);
        await ws.setRequestsEnabled(params.enabled);
        return { enabled: ws.requestsEnabled } satisfies WsRequestsEnabledResult;
      }
      case 'wsRequestList': {
        const ws = this.require(params.handle);
        return { requests: ws.listRequests() } satisfies WsRequestListResult;
      }
      case 'wsRequestRespond': {
        const ws = this.require(params.handle);
        await ws.respondToRequest(params.id, params.decision);
        return { ok: true } satisfies WsRequestRespondResult;
      }
      case 'wsCreateInvite': {
        const ws = this.require(params.handle);
        const { link, record } = await ws.createInvite({
          ...(params.uses === undefined ? {} : { uses: params.uses }),
          ...(params.expiresInMs === undefined ? {} : { expiresInMs: params.expiresInMs }),
          ...(params.label === undefined ? {} : { label: params.label }),
          ...(params.role === undefined ? {} : { role: params.role }),
        });
        return { link, invite: record } satisfies WsCreateInviteResult;
      }
      case 'wsListInvites': {
        const ws = this.require(params.handle);
        return { invites: ws.listInvites() } satisfies WsListInvitesResult;
      }
      case 'wsRevokeInvite': {
        const ws = this.require(params.handle);
        return { revoked: await ws.revokeInvite(params.id) } satisfies WsRevokeInviteResult;
      }
      case 'wsRevokeMember': {
        const ws = this.require(params.handle);
        await ws.revokeMember(params.memberDid as Did);
        return { ok: true } satisfies WsRevokeMemberResult;
      }
      case 'wsSetMemberRole': {
        const ws = this.require(params.handle);
        await ws.setMemberRole(params.memberDid as Did, params.role);
        return { ok: true } satisfies WsSetMemberRoleResult;
      }
      case 'wsSetRelaysAllowed': {
        const ws = this.require(params.handle);
        await ws.setRelaysAllowed(params.allow, params.only);
        return { ok: true } satisfies WsSetRelaysAllowedResult;
      }
      case 'wsRevokedMembers': {
        const ws = this.require(params.handle);
        // The signature is dropped: it is checked where the block is read, and
        // a caller on this side has no key to check it against anyway.
        return {
          revocations: ws.revokedMembers().map(({ subject, at }) => ({ subject, at })),
        } satisfies WsRevokedMembersResult;
      }
      case 'wsListMembers': {
        const ws = this.require(params.handle);
        return { members: await ws.listMembers() } satisfies WsListMembersResult;
      }
      case 'wsWrite': {
        const ws = this.require(params.handle);
        await ws.write(hexToBytes(params.entryHex));
        return { ok: true } satisfies WsWriteResult;
      }
      case 'wsEntries': {
        const ws = this.require(params.handle);
        const entries = await ws.entries();
        return { entriesHex: entries.map(bytesToHex) } satisfies WsEntriesResult;
      }
      case 'wsAuthoredEntries': {
        const ws = this.require(params.handle);
        const { entries, writerKey } = await ws.authoredEntries();
        return {
          entries: entries.map((e) => ({ hex: bytesToHex(e.bytes), ...(e.by ? { by: e.by } : {}) })),
          writerKey,
        } satisfies WsAuthoredEntriesResult;
      }
      case 'wsDeviceNames': {
        const ws = this.require(params.handle);
        return { names: await ws.deviceNames() } satisfies WsDeviceNamesResult;
      }
      case 'wsSetDeviceName': {
        const ws = this.require(params.handle);
        await ws.setDeviceName(params.name);
        return { ok: true } satisfies WsWriteResult;
      }
      case 'wsCertificate': {
        const ws = this.require(params.handle);
        return { cert: await ws.certificate() } satisfies WsCertificateResult;
      }
      case 'wsSetPerson': {
        const ws = this.require(params.handle);
        await ws.setPerson(params.person as Did, params.cert, params.name);
        return { ok: true } satisfies WsWriteResult;
      }
      case 'wsClearPerson': {
        const ws = this.require(params.handle);
        await ws.clearPerson();
        return { ok: true };
      }
      case 'wsLinkShares': {
        const ws = this.require(params.handle);
        const seedHex = this.openedWith.get(params.handle)?.seedHex;
        const seed = seedHex === undefined ? null : hexToBytes(seedHex);
        // Each with whether this device made it, and can send it again; the grant stays here.
        return (await ws.linkShares()).map(({ grant, ...link }) => ({
          ...link,
          madeHere: link.madeBy === ws.did,
          sendable: seed !== null && grant !== undefined && link.meet !== undefined && guestDidFor(seed, link.id) === link.guest,
        })) satisfies WsLinkSharesResult;
      }
      case 'wsShareLink': {
        const ws = this.require(params.handle);
        const opened = this.openedWith.get(params.handle);
        const startSharing = this.startSharing;
        const relay = this.relays[0];
        if (!opened || !startSharing || !relay) return { fragment: null } satisfies WsShareLinkResult;
        const link = (await ws.linkShares()).find((l) => l.id === params.id);
        if (!link || link.meet === undefined || link.grant === undefined) return { fragment: null } satisfies WsShareLinkResult;
        const sharing = await this.heldSharing(ws, params.handle, opened.folder, opened.seedHex, relay, startSharing).sharing;
        const fragment =
          sharing.linkAgain?.({
            id: link.id,
            guest: link.guest as Did,
            paths: [link.path, ...(link.also ?? [])],
            access: link.access,
            expiresAt: link.expiresAt,
            meet: link.meet,
            grant: new Uint8Array(b4a.from(link.grant, 'base64')),
          }) ?? null;
        return { fragment } satisfies WsShareLinkResult;
      }
      case 'wsPeople': {
        const ws = this.require(params.handle);
        return (await ws.people()) satisfies WsPeopleResult;
      }
      case 'wsGrantDevice': {
        const ws = this.require(params.handle);
        return { grant: await ws.grantDevice(params.did as Did) } satisfies WsGrantDeviceResult;
      }
      case 'wsWatch': {
        const ws = this.require(params.handle);
        const handle = params.handle;
        const existing = this.watchers.get(handle);
        if (!params.enabled) {
          if (existing) {
            existing();
            this.watchers.delete(handle);
          }
          return { watching: false } satisfies WsWatchResult;
        }
        if (existing) return { watching: true } satisfies WsWatchResult;
        this.watchers.set(
          handle,
          ws.watchWorkingTree(change => {
            const evt: WorkingTreeEvent = {
              event: 'workingTree',
              handle,
              path: change.path,
              bytesHex: change.bytes === null ? null : bytesToHex(change.bytes),
            };
            this.send(evt);
          }, params.textExtensions === undefined ? {} : { textExtensions: params.textExtensions }),
        );
        return { watching: true } satisfies WsWatchResult;
      }
      case 'wsList': {
        const ws = this.require(params.handle);
        const files = await ws.listWorkingTree(
          params.extensions ? { extensions: params.extensions } : undefined,
        );
        return {
          files: files.map(f => ({ path: f.path, bytesHex: bytesToHex(f.bytes) })),
        } satisfies WsListResult;
      }
      case 'wsSyncFiles': {
        const { live, seen, textExtensions } = params;
        return this.require(params.handle).syncFiles({ live, seen, textExtensions });
      }
      case 'wsWriteBlob':
        return this.require(params.handle).writeBlob(hexToBytes(params.bytesHex));
      case 'wsReadBlob':
        return { bytesHex: bytesToHex(await this.require(params.handle).readBlob(params.ref)) };
      case 'wsFlush': {
        const ws = this.require(params.handle);
        const r = await ws.flushStore();
        return { written: r === null ? null : r.written } satisfies WsFlushResult;
      }
      case 'wsSync': {
        return (await this.require(params.handle).syncOnce({ timeoutMs: params.timeoutMs })) satisfies WsSyncResult;
      }
      case 'wsStatus': {
        return this.require(params.handle).status() satisfies WsStatusResult;
      }
      case 'wsShare': {
        const ws = this.require(params.handle);
        const startSharing = this.startSharing;
        if (!startSharing) throw new Error('live share is not available here');
        const relay = params.relay ?? this.relays[0];
        if (!relay) throw new Error('live share needs a relay, and none is set');
        const folder = params.folder.replace(/\/+$/, '');
        const inFolder = (path: string) => {
          if (!path.startsWith(folder + '/')) throw new Error(`${path} is not in ${folder}`);
          return path.slice(folder.length + 1);
        };
        const paths = [inFolder(params.path), ...(params.with ?? []).map(inFolder)];
        // A whole workspace is never shared by link (ShareScope refuses it too, for any caller).
        if (paths.some((p) => p.replace(/\/+$/, '') === '')) throw new Error('a whole workspace is not shared by link');
        const held = this.heldSharing(ws, params.handle, folder, params.identitySeedHex, relay, startSharing);
        const share = await (await held.sharing).share({
          paths,
          access: params.access,
          expiresAt: params.expiresAt,
        });
        this.shares.set(share.id, { revoke: () => share.revoke(), revocations: () => share.revocations(), handle: params.handle });
        held.ids.add(share.id);
        // Recorded in the workspace's log (workspace#1088): what, with whom and how, so every member knows it.
        const now = Date.now();
        await ws
          .recordShare({
            id: share.id,
            scope: { kind: await shareKind(params.path), path: paths[0]!, ...(paths.length > 1 ? { also: paths.slice(1) } : {}) },
            ...(share.meet ? { meet: share.meet } : {}),
            ...(share.grant ? { grant: b4a.toString(share.grant, 'base64') } : {}),
            access: params.access,
            expiresAt: params.expiresAt,
            guest: share.guest,
            updatedAt: now,
          })
          .catch((error: unknown) => {
            // eslint-disable-next-line no-console
            console.warn(`[workspace] the share was made, but not recorded: ${error instanceof Error ? error.message : String(error)}`);
          });
        return { id: share.id, fragment: share.fragment } satisfies WsShareResult;
      }
      case 'wsShareRevoke': {
        const held = this.shares.get(params.id);
        held?.revoke();
        this.shares.delete(params.id);
        // Taken back the UCAN way, in the workspace's log: a /ucan/revoke of each guest delegation, so every member refuses it.
        if (held) {
          const ws = this.workspaces.get(held.handle);
          if (ws) {
            await held
              .revocations()
              .then((revocations) => ws.recordUnshare(params.id, revocations))
              .catch((error: unknown) => {
                // eslint-disable-next-line no-console
                console.warn(`[workspace] the share was turned off here, but not recorded: ${error instanceof Error ? error.message : String(error)}`);
              });
          }
        } else if (params.handle !== undefined) {
          // Made here before the app last started, so not held now: recorded as turned off all the same, so no
          // member serves it from now on (only the device that made it, or the root, may).
          await this.workspaces
            .get(params.handle)
            ?.recordUnshare(params.id, [])
            .catch((error: unknown) => {
              // eslint-disable-next-line no-console
              console.warn(`[workspace] the link could not be turned off: ${error instanceof Error ? error.message : String(error)}`);
            });
        }
        for (const held of this.sharings.values()) held.ids.delete(params.id);
        return {};
      }
      case 'wsShareChanged': {
        for (const held of this.sharings.values()) {
          if (!params.path.startsWith(held.folder + '/')) continue;
          const path = params.path.slice(held.folder.length + 1);
          held.sharing.then((s) => s.changed(path)).catch(() => {});
        }
        return {};
      }
      case 'wsShareMoved': {
        for (const held of this.sharings.values()) {
          if (!params.from.startsWith(held.folder + '/') || !params.to.startsWith(held.folder + '/')) continue;
          const from = params.from.slice(held.folder.length + 1);
          const to = params.to.slice(held.folder.length + 1);
          held.sharing.then((s) => s.moved(from, to)).catch(() => {});
        }
        return {};
      }
      case 'wsShareSaved': {
        const waiting = this.shareSaves.get(params.saveId);
        this.shareSaves.delete(params.saveId);
        if (params.error !== undefined) waiting?.reject(new Error(params.error));
        else waiting?.resolve();
        return {};
      }
      case 'wsClose': {
        const ws = this.require(params.handle);
        this.stopMembersLinks(params.handle);
        const stopWatch = this.watchers.get(params.handle);
        if (stopWatch) {
          stopWatch();
          this.watchers.delete(params.handle);
        }
        this.workspaces.delete(params.handle);
        // Its guests' saves go to another open handle that shared the folder;
        // with none left, the sharing stops and its guests see the sharer go offline.
        for (const [key, held] of this.sharings) {
          if (!held.handles.includes(params.handle)) continue;
          held.handles = held.handles.filter((h) => h !== params.handle);
          if (held.handles.length > 0) continue;
          this.sharings.delete(key);
          for (const id of held.ids) this.shares.delete(id);
          await held.sharing.then((s) => s.close()).catch(() => {});
        }
        // A workspace another handle still holds goes on emitting; this
        // handle's events stop here either way.
        for (const unsubscribe of this.subscriptions.get(params.handle) ?? []) unsubscribe();
        this.subscriptions.delete(params.handle);
        const key = this.openedKeyOf.get(params.handle);
        this.openedKeyOf.delete(params.handle);
        const shared = key === undefined ? undefined : this.opened.get(key);
        if (shared !== undefined) {
          shared.handles.delete(params.handle);
          // Another handle still holds it: this one lets go, the store stays open.
          if (shared.handles.size > 0) return { ok: true } satisfies WsCloseResult;
          this.opened.delete(key!);
        }
        await ws.close();
        return { ok: true } satisfies WsCloseResult;
      }
    }
  }

  private track(ws: Workspace): WsInfoResult {
    const handle = `ws${this.nextHandle++}`;
    this.workspaces.set(handle, ws);
    this.subscriptions.set(handle, [
      ws.on('change', () => {
        const evt: ChangeEvent = { event: 'change', handle, length: ws.length };
        this.send(evt);
      }),
      ws.onStatus((status) => {
        const evt: StatusEvent = { event: 'status', handle, ...status };
        this.send(evt);
      }),
      // Only ever fires for an admin handle; a member's Workspace has no
      // request inbox to raise these from.
      ws.onRequest((request) => {
        const evt: RequestEvent = { event: 'request', handle, ...request };
        this.send(evt);
      }),
      ws.onRequestEnded((id, reason) => {
        const evt: RequestEndedEvent = { event: 'requestEnded', handle, id, reason };
        this.send(evt);
      }),
    ]);
    return {
      handle,
      id: ws.id,
      did: ws.did,
      rootDid: ws.rootDid,
      isAdmin: ws.isAdmin,
      writable: ws.writable,
      length: ws.length,
    };
  }

  private require(handle: string): Workspace {
    const ws = this.workspaces.get(handle);
    if (!ws) throw new Error(`unknown workspace handle: ${handle}`);
    return ws;
  }

  private send(msg: ChildToParent): void {
    this.write(encode(msg));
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

/**
 * Whether a shared path is a file or a folder, as the share's record says. A
 * document stored as a folder on disk (a TextBundle, a TextPack, a `.table`) is
 * one file; any other folder is a folder. A path that can't be read is taken as
 * a file, as a link to one is the narrower share.
 */
async function shareKind(absPath: string): Promise<'file' | 'folder'> {
  try {
    if (!(await stat(absPath)).isDirectory()) return 'file';
  } catch {
    return 'file';
  }
  return /\.(textbundle|textpack|table)$/i.test(absPath.replace(/\/+$/, '')) ? 'file' : 'folder';
}
