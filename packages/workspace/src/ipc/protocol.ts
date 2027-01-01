// Wire types for the Workspace-level parent <-> child IPC.
//
// A distinct, higher-level protocol from @workspace.sh/p2p-runtime's own
// Log-level IPC (createLog/appendBlock/etc). Reuses that package's transport
// + framing primitives (@workspace.sh/p2p-runtime/ipc) but speaks its own
// method registry, because the Workspace facade does real work — fs, sodium,
// UCAN, node:crypto — that only runs inside the child process; the parent
// (RN/Hermes) never runs Workspace logic directly, only proxies calls to it.
//
// One child process can host multiple open Workspace instances, each
// identified by an opaque `handle` returned from wsCreate/wsOpen.

import type { NameParts, Role } from '../base.ts';
import type { AnswerDays, ErasedThing, EraseReason, Erasure } from '../erase.ts';
import type { ErasureProgress } from '../erase-progress.ts';
import type { FormSenders, FormToSend, OpenedFormEntry, PublishedForm } from '../forms.ts';

export type Hex = string;

export interface Request {
  id: number;
  method: Method;
  params: Params;
}

export type Response =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: { message: string } };

import type { FormAdded } from '../share/form-wire.ts';
import type { SyncFilesInput, TrackedFile } from '../files-types.ts';
import type { ValueReaders, ValueRef, ValuesChange, ValueState } from '../values-types.ts';
import type { Admission, AskStage, JoinStage, RequestEnded } from '../types.ts';

// Re-exported because the per-platform clients speak this protocol and should
// not reach past it into the package root, which pulls in fs, sodium and UCAN.
export type { AskStage, JoinStage, RequestEnded };

export type Event =
  | ChangeEvent
  | WorkingTreeEvent
  | StatusEvent
  | ValuesEvent
  | JoinProgressEvent
  | RequestEvent
  | RequestEndedEvent
  | AskProgressEvent
  | AskCodeEvent
  | ShareSaveEvent
  | ShareFormEvent
  | ShareAddEvent
  | ShareOwnEvent;

/**
 * A visitor to a form link wants its questions (docs/network/live-share.md,
 * "Forms"). The app answers with `wsShareFormAnswer` and this `formId`, within
 * 30 seconds. `path` is the table, absolute; `view` the form view's id.
 */
export interface ShareFormEvent {
  event: 'shareForm';
  handle: string;
  formId: number;
  path: string;
  view: string;
}

/**
 * A visitor to a form link answered it. The app saves the answer, then answers
 * with `wsShareAddAnswer` and this `addId`, within 30 seconds. The same
 * `entryId` can come again, to this device or another member's, when the
 * visitor didn't hear that it was saved: what is made from it is named by it.
 */
export interface ShareAddEvent {
  event: 'shareAdd';
  handle: string;
  addId: number;
  path: string;
  view: string;
  entryId: string;
  /** What the visitor's page sent, 256 KiB at most. It comes from a stranger. */
  bytesHex: Hex;
  /** The visitor's DID, whose key signed it. */
  by: string;
  /** Whether it came with the second, harder proof of work: a form that asks for one is answered `extra` without. */
  extra: boolean;
}
/**
 * A visitor is about to send answer `entryId` to a form. The app answers with
 * `wsShareOwnAnswer` and this `ownId`: whether it is sending that answer
 * itself, and so must leave it to another device.
 */
export interface ShareOwnEvent {
  event: 'shareOwn';
  handle: string;
  ownId: number;
  entryId: string;
}
/**
 * A guest of a live share saved a shared file (`wsShare`). The app saves it as
 * its own edit, the way it saves any (`writeDocument` with `basedOn`), then
 * answers with `wsShareSaved` and this `saveId`. `path` is absolute.
 * `basedOnHex`: what the guest's edit was made to, or null when it read
 * nothing first.
 */
export interface ShareSaveEvent {
  event: 'shareSave';
  handle: string;
  saveId: number;
  path: string;
  bytesHex: Hex;
  basedOnHex: Hex | null;
}

export interface ChangeEvent {
  event: 'change';
  handle: string;
  length: number;
}

/**
 * An external edit to the working tree settled. `bytesHex` is null when the
 * path no longer exists (deleted, or the temp half of an atomic save).
 */
export interface WorkingTreeEvent {
  event: 'workingTree';
  handle: string;
  path: string;
  bytesHex: Hex | null;
}

/** Values came to this device, or went from it (`Workspace.onValues`). */
export interface ValuesEvent extends ValuesChange {
  event: 'values';
  handle: string;
}

/** A workspace's peers, announce or writability changed. */
export interface StatusEvent {
  event: 'status';
  handle: string;
  peers: number;
  /**
   * Which peers, by their handshake-proven keys, hex. Additive: a client that
   * predates it ignores the field, and an older child sends none.
   */
  peerKeys?: Hex[];
  /** How each of those peers is reached, by the same key. Additive, like `peerKeys`. */
  peerRoutes?: Record<Hex, 'local' | 'internet' | 'relay' | 'unknown'>;
  /** Which relay each relayed peer is reached through, by the same key: its URL. Additive. */
  peerRelays?: Record<Hex, string>;
  /** The workspace's rule on relays, set by its admin. Additive. */
  relays?: 'allowed' | 'listed' | 'direct-only';
  /** The only relays allowed, when `relays` is `listed`. Additive. */
  relayList?: Array<{ url: string; kind: 'serverless' | 'server'; host: string; operator: string }>;
  announce: 'pending' | 'announced' | 'failed' | 'local-only';
  /** Values the log points to that aren't on this device yet. Absent for none. */
  missingValues?: number;
  writable: boolean;
  /**
   * What this device may do, once its admission has reached it. Additive:
   * absent from an older child. See `WorkspaceStatus.role`.
   */
  role?: Role;
  /**
   * When this device's access was revoked, epoch ms, once it has read that.
   * Additive: absent from an older child, and absent too for a device revoked
   * while offline — see `WorkspaceStatus.accessRevokedAt`.
   */
  accessRevokedAt?: number;
  /** Since when every member reached has refused this device, epoch ms: `WorkspaceStatus.refusedAt`. */
  refusedAt?: number;
}

/** A join named by `joinId` reached `stage`. */
export interface JoinProgressEvent {
  event: 'joinProgress';
  joinId: string;
  stage: JoinStage;
}

/**
 * A workspace an admin is answering requests on heard one
 * (docs/permissions/join-by-link.md § Requesting access). `name` is the asker's own
 * words — quote it, never present it as an identity. `code` is the six
 * digits to compare with them over a channel already shared.
 */
export interface RequestEvent {
  event: 'request';
  handle: string;
  /** The asking device's key, hex. Stable across a device asking again. */
  id: string;
  did: string;
  name: string;
  code: string;
  at: number;
}

/** A request named by `handle` + `id` is no longer pending, and why. */
export interface RequestEndedEvent {
  event: 'requestEnded';
  handle: string;
  id: string;
  reason: RequestEnded;
}

/** An ask named by `askId` reached `stage`. */
export interface AskProgressEvent {
  event: 'askProgress';
  askId: string;
  stage: AskStage;
}

/** An ask named by `askId` has the six digits to show. This is the cue to show them. */
export interface AskCodeEvent {
  event: 'askCode';
  askId: string;
  code: string;
}

export type ChildToParent = Response | Event;
export type ParentToChild = Request;

// ----------------------------------------------------------------------------
// Method registry
// ----------------------------------------------------------------------------

export type Method =
  | 'wsCreate'
  | 'wsOpen'
  | 'wsJoin'
  | 'wsJoinCancel'
  | 'wsAskToJoin'
  | 'wsAskCancel'
  | 'wsInvite'
  | 'wsRequestsEnabled'
  | 'wsRequestList'
  | 'wsRequestRespond'
  | 'wsCreateInvite'
  | 'wsListInvites'
  | 'wsRevokeInvite'
  | 'wsRevokeMember'
  | 'wsSetMemberRole'
  | 'wsShareWithMember'
  | 'wsHoldersOf'
  | 'wsUnshareWithMember'
  | 'wsMoveShared'
  | 'wsShareWithGroup'
  | 'wsUnshareWithGroup'
  | 'wsSetRelaysAllowed'
  | 'wsRevokedMembers'
  | 'wsListMembers'
  | 'wsGroup'
  | 'wsListGroups'
  | 'wsForm'
  | 'wsErase'
  | 'wsWrite'
  | 'wsEntries'
  | 'wsEntriesSince'
  | 'wsAuthoredEntries'
  | 'wsDeviceNames'
  | 'wsSetDeviceName'
  | 'wsCertificate'
  | 'wsSetPerson'
  | 'wsSeparateIdentity'
  | 'wsClearPerson'
  | 'wsPeople'
  | 'wsLinkShares'
  | 'wsShareLink'
  | 'wsGrantDevice'
  | 'wsFlush'
  | 'wsSync'
  | 'wsWatch'
  | 'wsList'
  | 'wsSyncFiles'
  | 'wsWriteBlob'
  | 'wsReadBlob'
  | 'wsValues'
  | 'wsStatus'
  | 'wsClose'
  | 'wsShare'
  | 'ownShare'
  | 'wsShareRevoke'
  | 'wsShareSaved'
  | 'wsShareChanged'
  | 'wsShareMoved'
  | 'wsShareForm'
  | 'wsShareForms'
  | 'wsShareFormAnswer'
  | 'wsShareAddAnswer'
  | 'wsShareOwnAnswer'
  | 'formLink';

export type { FormAdded };

export interface BootstrapNode {
  host: string;
  port: number;
}

export type Params =
  | {
      method: 'wsCreate';
      folder: string;
      name?: string;
      rootSeedHex?: Hex;
      /**
       * The CREATOR's device identity — distinct from the workspace's root
       * identity, which `rootSeedHex` fixes. Optional so an omitted value
       * falls back to the root seed, preserving the pre-#317 shape for any
       * caller that has not been updated.
       */
      identitySeedHex?: Hex;
      /** Required — no invariant-4-violating default at this layer. Caller
       *  (native/app code) must compute an app-container path. */
      storage: string;
      /** Private DHT bootstrap nodes. Omit for the public DHT (production). */
      bootstrap?: BootstrapNode[];
      /** Relays this device allows, in order; the child's own list when absent. */
      relays?: string[];
    }
  | {
      method: 'wsOpen';
      folder: string;
      identitySeedHex: Hex;
      /** The workspace's root seed, from the device that created it. Makes the handle an admin. */
      rootSeedHex?: Hex;
      /** Also when an earlier version made it. See WorkspaceOpenOptions. */
      earlier?: boolean;
      storage: string;
      bootstrap?: BootstrapNode[];
      /** Relays this device allows, in order; the child's own list when absent. */
      relays?: string[];
    }
  | {
      method: 'wsJoin';
      /** `workspace://v1/<id>`. */
      link: string;
      /** Where to make the workspace folder. */
      folder: string;
      identitySeedHex: Hex;
      storage: string;
      bootstrap?: BootstrapNode[];
      /** Relays this device allows, in order; the child's own list when absent. */
      relays?: string[];
      /** This device's grant, when a linked device already made one: the DHT is not asked. */
      grant?: WireGrant;
      timeoutMs?: number;
      /** See `WorkspaceJoinOptions.waitForMemberMs`; `null` waits until cancelled. */
      waitForMemberMs?: number | null;
      /** Names this join in `joinProgress` events and `wsJoinCancel`. Without one, neither is available. */
      joinId?: string;
    }
  /** Stop the join named `joinId`. It fails with `JOIN_CANCELLED`. */
  | { method: 'wsJoinCancel'; joinId: string }
  | {
      method: 'wsAskToJoin';
      /** `workspace://v1/<id>` — the plain link, no invite needed. */
      link: string;
      /** Where to make the workspace folder. */
      folder: string;
      identitySeedHex: Hex;
      /** What to call this device in the request. The asker's own words. */
      name: string;
      storage: string;
      bootstrap?: BootstrapNode[];
      /** Relays this device allows, in order; the child's own list when absent. */
      relays?: string[];
      timeoutMs?: number;
      /** Names this ask in `askProgress`/`askCode` events and `wsAskCancel`. Without one, neither is available. */
      askId?: string;
      /**
       * A bearer invite from the link's `#invite=` fragment, **as the link
       * spells it** — z-base-32 text, not bytes.
       *
       * Given, this presents the invite rather than opening a request: no
       * code to compare, and no `askCode` event, because whoever handed out
       * the link has already decided.
       *
       * Text rather than hex, which is the opposite of `identitySeedHex` and
       * `rootSeedHex` beside it, for a reason worth stating. Those are bytes
       * the app already holds. An invite is text the app read out of a URL,
       * so hexing it would mean decoding it first — and the only strict
       * decoder lives in `portable-bootstrap`, which reaches sodium and Bare
       * builtins. Asking an app to decode this drags native crypto across a
       * bundler that cannot have it, to produce bytes this side turns
       * straight back. The child already links the canonical decoder.
       *
       * It matters more than tidiness for a bearer token: every near-miss —
       * a character outside the alphabet, a non-canonical spelling, the
       * wrong length — must refuse rather than guess, and that judgement
       * belongs next to the thing that knows what a valid invite is, in one
       * copy.
       */
      invite?: string;
      /** Ask into a copy of this workspace already in `folder`. See WorkspaceAskOptions. */
      again?: boolean;
      /** Also when an earlier version made it. See WorkspaceOpenOptions. */
      earlier?: boolean;
    }
  /** Stop the ask named `askId`. It fails with `JOIN_CANCELLED`. */
  | { method: 'wsAskCancel'; askId: string }
  | { method: 'wsInvite'; handle: string; recipientDid: string; role?: Role }
  /** Start or stop answering requests to join. The Owner's, an Admin's or a Manager's device. */
  | { method: 'wsRequestsEnabled'; handle: string; enabled: boolean }
  /** Requests currently waiting to be answered, oldest first. */
  | { method: 'wsRequestList'; handle: string }
  /** Accept seals and sends a grant; decline sends nothing. */
  | { method: 'wsRequestRespond'; handle: string; id: string; decision: 'accept' | 'decline' }
  /** Mint an invite link, for a role up to this device's own. The Owner's, an Admin's or a Manager's device. The secret exists only in the link it returns. */
  | {
      method: 'wsCreateInvite';
      handle: string;
      /** How many times it may be claimed. Default single-use. */
      uses?: number;
      /** How long it lasts, ms. Default seven days. */
      expiresInMs?: number;
      /** The admin's own words, so a list of invites can be told apart. */
      label?: string;
      /** What whoever claims it may do. Default editor. */
      role?: Role;
      /** A folder (ending `/`) or file: whoever claims it is a member of that path alone. Never with Admin. */
      path?: string;
    }
  /** Invites still worth showing, newest first: every one in the workspace's log and this device's own. Never their secrets. */
  | { method: 'wsListInvites'; handle: string }
  /** Take back an invite nobody has claimed yet: from the device that made it, or the Owner's or an Admin's. */
  | { method: 'wsRevokeInvite'; handle: string; id: string }
  /** Stop admitting a device. The Owner's, an Admin's or a Manager's device, and forward-only — see `Workspace.revokeMember`. */
  | { method: 'wsRevokeMember'; handle: string; memberDid: string }
  /** Give a member a role up to this device's own. The Owner's, an Admin's or a Manager's device. See `Workspace.setMemberRole`. */
  | { method: 'wsSetMemberRole'; handle: string; memberDid: string; role: Role }
  | { method: 'wsShareWithMember'; handle: string; path: string; memberDid: string; role: Exclude<Role, 'admin'> }
  | { method: 'wsHoldersOf'; handle: string; path: string }
  /** What was at `from` (a folder ends `/`) is at `to`: its keys and grants go with it. See `Workspace.moveShared`. */
  | { method: 'wsMoveShared'; handle: string; from: string; to: string }
  | { method: 'wsUnshareWithMember'; handle: string; path: string; memberDid: string }
  /** Give a folder (ending `/`) or a file to a group, at a role: its members hold it, and its key is sealed under the group's. */
  | { method: 'wsShareWithGroup'; handle: string; path: string; group: string; role: Exclude<Role, 'admin'> }
  /** Take a folder or file back from a group. */
  | { method: 'wsUnshareWithGroup'; handle: string; path: string; group: string }
  /** Allow or refuse relays for the workspace. Admin-only. See `Workspace.setRelaysAllowed`. */
  | { method: 'wsSetRelaysAllowed'; handle: string; allow: boolean; only?: Array<{ url: string; kind: 'serverless' | 'server'; host: string; operator: string }> }
  /** Everyone this workspace has been told is no longer a member, oldest first. */
  | { method: 'wsRevokedMembers'; handle: string }
  /** Everyone in the workspace and how each got in, newest first. The Owner's, an Admin's or a Manager's device. */
  | { method: 'wsListMembers'; handle: string }
  /**
   * Change a group (see `Workspace.createGroup` and the rest): make one (`create`, with `name`), rename it, add or
   * take out a member (`did`), give it a role on the workspace or none (`role`, null for none), or delete it. The
   * Owner's, an Admin's or a Manager's device; changing who is in it or what it gives needs reach over its role.
   */
  | { method: 'wsGroup'; handle: string; op: 'create' | 'rename' | 'add' | 'remove' | 'delete' | 'role'; id?: string; name?: string; did?: string; role?: Role | null }
  /** The workspace's groups, from its log. */
  | { method: 'wsListGroups'; handle: string }
  /**
   * Forms inside the workspace (see `Workspace.publishForm` and the rest): publish one (`publish`, with `definition`
   * and `senders`) or take it back (`unpublish`), read it as published (`published`), list what this device may send
   * to (`forSending`), send an entry (`send`, with `entry`), read the entries on a table (`entries`, with `path`), and
   * say one became a row (`taken`).
   */
  | {
      method: 'wsForm';
      handle: string;
      op: 'publish' | 'unpublish' | 'published' | 'all' | 'forSending' | 'send' | 'entries' | 'taken';
      path?: string;
      form?: string;
      definition?: Record<string, unknown>;
      senders?: FormSenders;
      entry?: Record<string, unknown>;
      entryId?: string;
    }
  /**
   * Erasing from tables for good (../erase.ts): whether this device's member may on a path (`may`), erase (`erase`, with
   * the entry that ends the values it was in, as `wsWrite` takes one), erase an answer they sent (`own`), what has been
   * erased (`list`, with the `stamp` it was last answered with, which answers with no list where nothing changed), say
   * that this device has carried some out (`done`), where the answers members sent are (`sent`), and which answers a member (`did`) sent by name (`by`),
   * how far each erasure has got (`progress`), which of `ids` may not be erased for now (`kept`), and the last `count`
   * entries of other devices, which say what day it is (`others`); and give answers another last day (`days`).
   */
  | {
      method: 'wsErase';
      handle: string;
      op: 'may' | 'erase' | 'own' | 'list' | 'done' | 'sent' | 'by' | 'progress' | 'kept' | 'others' | 'days';
      did?: string;
      path?: string;
      reason?: EraseReason;
      at?: number;
      what?: ErasedThing[];
      whole?: true;
      waits?: true;
      request?: string;
      then?: { entryHex: Hex; paths?: string[]; editors?: true; values?: ValueRef[]; clears?: ValueRef[]; replaces?: Array<{ from: ValueRef; to: ValueRef }> };
      entry?: string;
      stamp?: string;
      ids?: string[];
      count?: number;
      days?: AnswerDays[];
    }
  /**
   * A form link answered from this device the way a web page answers it: as a visitor with a key of its own,
   * never as a member, so nothing in the answer says which member or device sent it. `new` makes an answer's
   * key, and the id it gives the answer; `open` returns the questions; `add` sends `answerHex` (the answer's
   * bytes, as the web page sends them, with that id in them) signed with the key: a try made again with the
   * same one is the same answer.
   */
  | { method: 'formLink'; op: 'new' }
  | { method: 'formLink'; op: 'open'; link: string; timeoutMs?: number }
  | { method: 'formLink'; op: 'add'; link: string; answerHex: Hex; seedHex: Hex; timeoutMs?: number }
  /**
   * `group`: sealed under that group's key, which only its members hold; the writer must be one. `editors`: to
   * those who edit its one path. `values`: the values it brings, which `wsValues` put; `clears`, `replaces`,
   * `moved` and `made` as `Workspace.write` says.
   */
  | { method: 'wsWrite'; handle: string; entryHex: Hex; paths?: string[]; readers?: string[]; group?: string; editors?: boolean; values?: ValueRef[]; clears?: ValueRef[]; replaces?: Array<{ from: ValueRef; to: ValueRef }>; moved?: Array<{ from: string; to: string }>; made?: true }
  | { method: 'wsEntries'; handle: string }
  | { method: 'wsEntriesSince'; handle: string; from: number; epoch?: string }
  /** Every entry with the writer key it came from, and this device's own writer key. */
  | { method: 'wsAuthoredEntries'; handle: string }
  /** What each writer's device calls itself, by writer key. */
  | { method: 'wsDeviceNames'; handle: string }
  /** Name this device for the others (nothing appended when unchanged). */
  | { method: 'wsSetDeviceName'; handle: string; name: string }
  /** This device's own grant in the workspace, base64. */
  | { method: 'wsCertificate'; handle: string }
  /** Say whose device this is: the person, their certificate for it, and their name. */
  | { method: 'wsSetPerson'; handle: string; person: string; cert: string; name: string; parts?: NameParts }
  | { method: 'wsClearPerson'; handle: string }
  /** In a person's own workspace: their separate identity for one workspace, and a device's certificate for it (#208). */
  | { method: 'wsSeparateIdentity'; handle: string; workspaceRootDid: string; device?: string }
  /** Whose device each writer is, and what each person goes by. */
  | { method: 'wsPeople'; handle: string }
  | { method: 'wsLinkShares'; handle: string }
  | { method: 'wsShareLink'; handle: string; id: string }
  /** Make a grant for another device of the person at this one. */
  | { method: 'wsGrantDevice'; handle: string; did: string }
  | { method: 'wsFlush'; handle: string }
  /** Sync once with whoever is online, then report. See `Workspace.syncOnce`. */
  | { method: 'wsSync'; handle: string; timeoutMs: number }
  | { method: 'wsWatch'; handle: string; enabled: boolean; textExtensions?: string[] }
  | { method: 'wsList'; handle: string; extensions?: string[]; except?: string[] }
  | ({ method: 'wsSyncFiles'; handle: string } & SyncFilesInput)
  | { method: 'wsWriteBlob'; handle: string; bytesHex: string; paths?: string[] }
  | { method: 'wsReadBlob'; handle: string; ref: TrackedFile['ref'] }
  /** Values that can be erased (values.ts): `put`, `read`, `clear` and `again`, as the methods of `Workspace` say. */
  | { method: 'wsValues'; handle: string; op: 'put'; path: string; for?: ValueReaders; valuesHex: Hex[] }
  | { method: 'wsValues'; handle: string; op: 'read' | 'clear'; refs: ValueRef[] }
  | { method: 'wsValues'; handle: string; op: 'again'; refs: ValueRef[]; for: ValueReaders; path?: string; entryHex?: Hex }
  | { method: 'wsStatus'; handle: string }
  | { method: 'wsClose'; handle: string }
  /**
   * Share one file of an open workspace live, through a relay, to one person:
   * the link the web client opens (docs/network/live-share.md). Each call makes
   * a new link; several people on one file each get their own. `folder` and
   * `identitySeedHex` are the workspace's, as sent to open it; `path` is
   * absolute and inside `folder`. `relay`: the relay to hold it at, by
   * default the first of this child's.
   */
  | {
      method: 'wsShare';
      handle: string;
      folder: string;
      identitySeedHex: Hex;
      path: string;
      /**
       * More of the folder the link also covers, absolute: the document's
       * pictures, as a plain Markdown file's `Name.assets/`.
       */
      with?: string[];
      access: 'view' | 'edit';
      /** Milliseconds since epoch, or null for no end. */
      expiresAt: number | null;
      relay?: string;
    }
  /**
   * Share a file or folder that is in no workspace, live, from this device as
   * its own root (#186 § 7): no log, no membership, the guest's grant
   * delegated by this device directly. Served only while this child runs;
   * nothing records the link but the app. `folder` is the folder the link is
   * made from (a file's own folder), `path` absolute and inside it. A guest's
   * save is written to the file as it is. Turned off with `wsShareRevoke`.
   */
  | {
      method: 'ownShare';
      folder: string;
      identitySeedHex: Hex;
      path: string;
      with?: string[];
      access: 'view' | 'edit';
      expiresAt: number | null;
      relay?: string;
    }
  /** Turn a live share off: its guest is told, and its link stops working. */
  | { method: 'wsShareRevoke'; id: string; handle?: string }
  /** The app's answer to a `shareSave` event: saved, or why not. */
  | { method: 'wsShareSaved'; saveId: number; error?: string }
  /**
   * A file changed on this device (`path` absolute): its guests are told. Only
   * where the child can't watch the folder itself, as on iOS.
   */
  | { method: 'wsShareChanged'; path: string }
  /**
   * What was at `from` is at `to` now (both absolute): renamed, moved, or made
   * a TextBundle. Every link covering it follows it, and its guest is told.
   */
  | { method: 'wsShareMoved'; from: string; to: string }
  /**
   * Make a link to a form: anyone with it sees the questions of form view
   * `view` of the table at `path` (absolute), and can add an answer
   * (docs/network/live-share.md, "Forms"). Refused where this device can't
   * edit. Listed, sent again and turned off as other links are.
   */
  | { method: 'wsShareForm'; handle: string; folder: string; identitySeedHex: Hex; path: string; view: string; expiresAt: number | null }
  /**
   * Whether this app answers `shareForm` and `shareAdd`. While it does, this
   * device serves the workspace's form links, its own and other members'.
   */
  | { method: 'wsShareForms'; handle: string; folder: string; identitySeedHex: Hex; on: boolean }
  /** The app's answer to a `shareForm` event: the questions, 256 KiB at most; `closed` when the form takes no answers; neither when it can't say. */
  | { method: 'wsShareFormAnswer'; formId: number; bytesHex?: Hex; closed?: boolean }
  /**
   * The app's answer to a `shareAdd` event. `already`: this entry was added
   * before, by the same visitor. `invalid`: it doesn't fit the form, or the
   * entry is another visitor's. `changed`: the questions are different now.
   */
  | { method: 'wsShareAddAnswer'; addId: number; result: FormAdded }
  /** The app's answer to a `shareOwn` event. */
  | { method: 'wsShareOwnAnswer'; ownId: number; own: boolean };

// Per-method response result shapes.
export interface WsInfoResult {
  handle: string;
  id: string;
  did: string;
  rootDid: string;
  isAdmin: boolean;
  /** Whether this device can append to the data log. False for an invited member. */
  writable: boolean;
  length: number;
}
export type WsStatusResult = Omit<StatusEvent, 'event' | 'handle'>;
export interface WsShareResult {
  /** Names the share for `wsShareRevoke`. */
  id: string;
  /** What follows `#share=` in the web client's address. */
  fragment: string;
}
/**
 * The links on now, each with whether this device made it, and whether it can
 * send it again: one made here before guest keys were derived can't be.
 */
export type WsLinkSharesResult = Array<Omit<import('../types.ts').LinkShare, 'grant'> & { madeHere: boolean; sendable: boolean; off?: boolean }>;
/** A link this device made, made again: what follows `#share=`, or null if it can't be. */
export interface WsShareLinkResult {
  fragment: string | null;
}
export interface WsJoinCancelResult {
  /** False when no join by that id was running: it had already finished. */
  cancelled: boolean;
}
export interface WsAskCancelResult {
  /** False when no ask by that id was running: it had already finished. */
  cancelled: boolean;
}
export interface WsInviteResult {
  ok: true;
}
export interface WsRequestsEnabledResult {
  enabled: boolean;
}
/** One request over the wire — the same shape `RequestEvent` carries, minus `handle`. */
export interface WireRequest {
  id: string;
  did: string;
  name: string;
  code: string;
  at: number;
}
export interface WsRequestListResult {
  requests: WireRequest[];
}
export interface WsRequestRespondResult {
  ok: true;
}
/** One invite over the wire. Carries no secret — the store does not hold one. */
export interface WireInvite {
  id: string;
  createdAt: number;
  expiresAt: number;
  usesLeft: number;
  revoked: boolean;
  label?: string;
  /** Absent is an editor. */
  role?: Role;
  /** The folder or file it admits to alone; absent for the whole workspace. */
  path?: string;
  /** The device that made it, for an invite read from the workspace's log (made on any device). */
  maker?: string;
  /** True for an invite listed after it lapsed (kept in the list a week). */
  expired?: boolean;
}
export interface WsCreateInviteResult {
  /**
   * The workspace link with the invite on it.
   *
   * The only copy of the secret. This device keeps its hash, so an invite
   * shown once cannot be shown again — Copy Invite Link mints a new one.
   */
  link: string;
  invite: WireInvite;
}
export interface WsListInvitesResult {
  invites: WireInvite[];
}
export interface WsRevokeInviteResult {
  /** False when there was no such invite to take back. */
  revoked: boolean;
}
/** Who holds a path (#186 step 3), as `Workspace.holdersOf` says. */
export interface WsHoldersOfResult {
  /** `group`: the group that gave it, when a group did. */
  holders: Array<{ did: string; role: Role; via: string; group?: string }>;
}

export interface WsSetMemberRoleResult {
  ok: true;
}
export interface WsSetRelaysAllowedResult {
  ok: true;
}
export interface WsRevokeMemberResult {
  ok: true;
}
/** One revocation over the wire, without the signature a caller cannot check anyway. */
export interface WireRevocation {
  subject: string;
  at: number;
}
export interface WsRevokedMembersResult {
  revocations: WireRevocation[];
}
export interface WireMember {
  did: string;
  /** How it got in. Absent for a member admitted before this was recorded. */
  admission?: Admission;
  /** When it was let in, epoch ms, when that is known. */
  at?: number;
  /** When it was revoked, epoch ms. Refused from its next connection, not before. */
  revokedAt?: number;
  /** Whether a device of theirs writes yet (multi-writer plan § 3.3). */
  writes?: boolean;
  /** What it may do. Additive: absent from an older child, which had only editors. */
  role?: Role;
  /** The ids of the groups it's in. */
  groups?: string[];
  /** When it joined, and when it left or was removed, epoch ms. */
  joined?: number;
  left?: number;
}
export interface WsListMembersResult {
  members: WireMember[];
}
export interface WsGroupResult {
  ok: true;
  /** The new group's id, for `create`. */
  id?: string;
}
/** One group over the wire. */
export interface WireGroup {
  id: string;
  name: string;
  /** What it is given on the workspace, or null. */
  role: Role | null;
  /** What it is given on folders and files. */
  paths: Array<{ path: string; role: Role }>;
  members: string[];
  /** The epoch of its key new writes use (-1 before one is minted), and whether someone left since. */
  epoch: number;
  needsEpoch: boolean;
}
/** What `wsForm` answers: `published`, `forms`, `entries` or `entry`, by its op. */
export interface WsFormResult {
  ok: true;
  published?: PublishedForm | null;
  /** `all`: every form published now. */
  all?: PublishedForm[];
  forms?: FormToSend[];
  entries?: OpenedFormEntry[];
  entry?: string;
}

/** What `wsErase` answers, by its op. */
export interface WsEraseResult {
  ok: true;
  may?: boolean;
  cid?: string;
  stamp?: string;
  /** Absent where the stamp asked with is still the one. */
  erasures?: Erasure[];
  days?: Array<AnswerDays & { path: string }>;
  sent?: Array<{ path: string; entry: string; refs: ValueRef[] }>;
  by?: Array<{ path: string; form: string; entry: string; at: number }>;
  progress?: ErasureProgress[];
  kept?: string[];
  /** Entries, in hex. */
  others?: string[];
}

type OmitEach<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** What `RemoteWorkspace.formLink` asks. */
export type FormLinkParams = OmitEach<Extract<Params, { method: 'formLink' }>, 'method'>;

/** A form link's answer: what `new`, `open` or `add` gives, or why it couldn't (the web page's reasons, `FormUnavailableReason`). */
export type FormLinkResult =
  | { ok: true; questionsHex?: Hex; expiresAt?: number | null; entry?: string; seedHex?: Hex }
  | { ok: false; reason: import('../share/form.ts').FormUnavailableReason; message: string };

/** What `wsValues` answers: `refs` for `put` and `again`, `values` for `read`, by its op. Bytes as base64, as entries are. */
export interface WsValuesResult {
  ok: true;
  refs?: ValueRef[];
  values?: Array<(Omit<Extract<ValueState, { state: 'here' }>, 'bytes'> & { b64: string }) | Exclude<ValueState, { state: 'here' }>>;
}

/** `again`: someone may read where it is now who can't open what was written before (see `Workspace.moveShared`). */
export interface WsMoveSharedResult {
  ok: true;
  again: boolean;
}

export interface WsListGroupsResult {
  groups: WireGroup[];
}
export interface WsWriteResult {
  ok: true;
}
export interface WsEntriesResult {
  entriesHex: Hex[];
}
/**
 * The log from a reader's place on (Workspace.entriesSince): only what it
 * doesn't hold. Entries as base64, which crosses the bridge at 4/3 of their
 * size where hex took twice.
 */
export interface WsEntriesSinceResult {
  from: number;
  epoch: string;
  length: number;
  final: number;
  entries: Array<{ i: number; b64: string; by?: string }>;
  /** This device's own. */
  writerKey: string;
  unreadable?: number;
}
export interface WsAuthoredEntriesResult {
  entries: Array<{ hex: Hex; by?: string }>;
  writerKey: string;
}
export interface WsDeviceNamesResult {
  names: Record<string, string>;
}
export interface WsCertificateResult {
  cert: string;
}
export interface WsSeparateIdentityResult {
  person: string;
  cert?: string;
}
export interface WsPeopleResult {
  devices: Record<string, { did: string; person: string }>;
  names: Record<string, string>;
  /** By person, when they gave them: the parts of their name. */
  parts: Record<string, NameParts>;
  authorship: {
    names: Array<{ key: string; name: string; at: number }>;
    bindings: Array<{ key: string; person: string | null; name: string; at: number }>;
  };
}
/** A grant as it travels: an envelope with its bytes in base64. */
export interface WireGrant {
  recipient: string;
  resource: string;
  ucan: string;
  wrappedKey: string;
}
export interface WsGrantDeviceResult {
  grant: WireGrant;
}
export interface WsWatchResult {
  watching: boolean;
}
/**
 * One pass over the working tree. Hex-encoded for the same reason entries are:
 * this protocol is newline-delimited JSON, so bytes cannot travel raw.
 */
export interface WsListResult {
  files: { path: string; bytesHex: Hex }[];
}

/** What one `wsSync` did (`Workspace.syncOnce`). */
export interface WsSyncResult {
  /** Peers connected at the end; 0 means nothing was synced. */
  peers: number;
  /** Data-log entries that arrived from peers during the sync. */
  received: number;
  /** The data log's length on this device afterwards. */
  length: number;
  /** Whether every log reached the longest length a peer had, in time. */
  caughtUp: boolean;
  /** Whether a connected peer holds every block this device has written since it opened the workspace. */
  confirmed: boolean;
}

export interface WsFlushResult {
  /** Transport-form files written, or null on a runtime without a corestore. */
  written: number | null;
}

export interface WsCloseResult {
  ok: true;
}
