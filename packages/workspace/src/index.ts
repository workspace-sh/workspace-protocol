// @workspace.sh/workspace — the app-facing Workspace SDK.
//
// One object that composes the proven primitives (runtime + bundle +
// envelopes + encrypted log + membership gate) so the app codes against a
// single surface instead of wiring crypto by hand. Compare the ~200-line
// demos to the workspace-sdk demo that uses this.
//
//   const ws = await Workspace.create({ createRuntime, name: 'Acme', folder });
//   await ws.invite(bobDid);
//   await ws.write(enc.encode('hello'));
//   ws.on('change', render);
//
//   const ws2 = await Workspace.open({ createRuntime, folder, identitySeed });
//
// Platform-agnostic by design: it never imports a platform runtime. The
// caller injects `createRuntime` (from `@workspace.sh/p2p-runtime/node`, or a
// test double). That keeps this package free of native deps and unit-testable.
//
// Format 3: the data log is a multi-writer Autobase encrypted with K0_org,
// and every member writes (workspace-sh/workspace docs/internal/multi-writer-plan.md, ./base.ts).
// The membership gate is auto-wired and the .workspace folder is the
// persistence. Still to come: per-format merges (ADR 0002) and the
// document/section model.

// Randomness via sodium rather than `node:crypto` or the `crypto` global, so
// this module packs into a Bare worklet for the mobile path (#229).
import b4a from 'b4a';
import { mkdir, readdir, readFile, stat } from 'fs/promises';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
import sodiumModule from 'sodium-universal';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sodium = sodiumModule as any;

import { readBlob, readBlobChunks, writeBlob, writeBlobChunks, type BlobRef } from './blobs.ts';
import { readFileValues, tableOfAttachment, writeFileValues } from './file-values.ts';
import { sealValue, valuesHeader, Values } from './values.ts';
import { readRuns, runsOf } from './value-runs.ts';
import type { ValueReaders, ValueRef, ValuesChange, ValueState } from './values-types.ts';
import { editorKeysToGive, editorLeft, editorsEpoch, editorsKey } from './editors.ts';
import { newFileMemory, syncWorkingFiles, type FileMemory, type SyncFilesInput, type SyncFilesResult } from './files.ts';
import { appendKey, appendManaging, appendWithEntry, asFolder, boxedTo, keyRecords, signedOrSelf } from './base.ts';
import { idOfLinkId, linkIdOf } from './link-id.ts';
import {
  closesOf,
  MAX_DEFINITION_BYTES,
  formKey,
  formsIn,
  maySend,
  newSealer,
  onePerMember,
  openSealer,
  dayOf,
  entryOf,
  entryValues,
  ENTRY_ID,
  FORM_PUBLISH,
  FORM_SUBMIT,
  FORM_TAKE,
  type FormEntryRecord,
  type FormRecord,
  type FormSenders,
  type FormsRecord,
  type FormToSend,
  type OpenedFormEntry,
  type PublishedForm,
} from './forms.ts';
import { ANSWER_DAYS, answerDaysIn, ERASE, ERASE_DONE, ERASE_OWN, erasuresIn, isKeptBack, MOST_DONE, MOST_ERASED, sealAnswerDays, sealErased, type AnswerDays, type ErasedThing, type EraseReason, type Erasure, type Said } from './erase.ts';
import { erasureProgress, LastMet, type ErasureProgress } from './erase-progress.ts';
export type { PathHolder } from './access.ts';
import { holdersOf as holdersOfIn, keyForWrite, linkedKeysToGive, narrowestScope, needsNewEpoch, moveShared as moveSharedIn, shareWithMember as shareWithMemberIn, unshareWithMember as unshareWithMemberIn, type Actor, type PathHolder } from './access.ts';
import { scopeName } from './keys.ts';
import { changeGroup, groupPathKeysToGive, groupRecord, groupScope, groupsOf, lackingGroupKey, listGroups, recordGroupUngrant, shareWithGroup as shareWithGroupIn, GROUPS, type GroupInfo } from './groups.ts';
import { boxTo, MAX_BOXES, contentLog, isWorkspacePath, keyId, openBlock, openKeyring, readBlock, ROOT_SCOPE, sealBlock, sealBlockTo, type KeyRef, type Keyring } from './keys.ts';
import { admitMember, answeringDevices, askToWrite, BOXES_PER_DEVICE, isRole, pathRank, recordInvite, takenBack, uninvite, rankOnAll, servingRank, type LinkScope, OWNER_RANK, deliverGrant, deliveredRoles, grantRole, rankNow, reachOf, removalHolds, RANK, type SystemRecord, recordShare as appendShare, recordUnshare as appendUnshare, roleOf, setRole, JOIN, MEMBERS_ADD, type Role, type Signer, authorship, readmitted, baseDataLog, bindPerson, cleanDeviceName, deviceNames, membership, nameDevice, people, removeMember, setRelaysAllowed, MAX_WORKSPACE_RELAYS, systemRecords, unbindPerson, unwrapData, vouchForDevice, workspaceApply, type Authorship, type Membership, type NameParts } from './base.ts';
import {
  listWorkingTree,
  watchWorkingTree,
  type ListOptions,
  type WorkingTreeChange,
  type WorkingTreeEntry,
} from './watcher.ts';

import {
  sha256Hex,
  encryptedLog,
  didFromSeed,
  didFromPublicKey,
  keyPairFromSeed,
  open as openWith,
  seal as sealWith,
  sign,
  verify,
  publicKeyFromDid,
  wrap,
  unwrap,
  type RecordKeyPair,
  sha256,
  type P2PRuntime,
  type RelayMeeting,
  type Log,
  type MultiLog,
  type LogKey,
  type Did,
  type CreateRuntimeOptions,
  type RequestChannel,
  type PeerRoute,
  type ConnectionAuth,
  type RequestHandling,
} from '@workspace.sh/p2p-runtime';
import { workspaceSeed } from '@workspace.sh/p2p-runtime/derive';
import { UNFINISHED_PREFIX } from '@workspace.sh/p2p-runtime/whole-file';
import {
  chainContainer,
  checkInvocation,
  delegate,
  invocationContainer,
  invoke,
  isContainer,
  principalFromSeed,
  proofCids,
  chainFor,
  type Delegated,
  readChain,
  readChains,
  replayStore,
  type CapabilityDescriptor,
  type Principal,
} from '@workspace.sh/ucan-boundary';
import {
  createBundle,
  consumeBundle,
  createEnvelope,
  delegateEnvelope,
  serialiseEnvelope,
  deserialiseEnvelope,
  writeBundleFolder,
  readBundleFolder,
  updateBundleFolder,
  decodeDelivery,
  scanDeliveries,
  ROLE_COMMANDS,
  type MemberRole,
  verifyMembership,
  presentMembership,
  workspaceIdForRoot,
  MAX_ANSWERING,
  MAX_GRANTS,
  consumeEnvelope,
  decodeGrant,
  decodeGrantIndex,
  readGrantIndex,
  decodeWelcome,
  encodeWelcome,
  encodeGrant,
  encodeGrantIndex,
  findGrant,
  grantTag,
  topicIdForRoot,
  requestTopicForRoot,
  createRevocations,
  publishRevocation,
  chainAskMessage,
  encodeInvite,
  inviteChainKey,
  INVITE_COMMAND,
  INVITE_SEED_BYTES,
  type InviteToken,
  type Bundle,
  type Envelope,
  type SerialisedEnvelope,
  type ClaimRefusal,
  type Manifest,
  type Revocation,
  type Welcome,
  FORMAT_VERSION,
  MADE_LATER,
  revocationHolds,
} from '@workspace.sh/portable-bootstrap';
import { RevokedMembers, type Removal } from './revoked.ts';
import { AdminRecord } from './admin-records.ts';
import { DEFAULT_INVITE_USES, INVITE_LIFETIME_MS, InviteStore, type ClaimVerdict, type InviteRecord } from './invites.ts';
import { MemberStore, type Admission, type MemberRecord } from './members.ts';
import {
  Ask,
  Claim,
  RequestInbox,
  REQUEST_EXPIRY_MS,
  type AskStage,
  type PendingRequest,
  type RequestEnded,
} from './requests.ts';
import type { JoinStage } from './types.ts';
import type { WsSyncResult } from './ipc/protocol.ts';
// Re-exported: `askToJoin` and the request inbox are part of this module's
// public surface, and a consumer (the IPC layer, an app) should not need to
// reach into `./requests.ts` directly to name their types.
export { REQUEST_EXPIRY_MS, MAX_PENDING } from './requests.ts';
export { ENTRY_ID as FORM_ENTRY_ID, FORM_PUBLISH, FORM_SUBMIT, FORM_TAKE, type FormSenders, type FormToSend, type OpenedFormEntry, type PublishedForm } from './forms.ts';
export { askToErase, ERASE, ERASE_DONE, ERASE_OWN, isKeptBack, MOST_ERASED, type AnswerDays, type ErasedThing, type EraseReason, type Erasure } from './erase.ts';
export type { ErasureDevice, ErasureProgress } from './erase-progress.ts';
export type { AskStage, PendingRequest, RequestEnded } from './requests.ts';

/** A factory that builds a platform runtime — inject from the platform package. */
export type RuntimeFactory = (opts: CreateRuntimeOptions) => Promise<P2PRuntime>;

/** The log from a reader's place on (Workspace.entriesSince). */
export interface EntriesSince {
  /** The block the reply starts at: the reader's place, or lower where what it held was rewritten. The reader drops what it holds from here. */
  from: number;
  /** Pass back with the next call. */
  epoch: string;
  /** Blocks read: the reader's place after this. */
  length: number;
  /** Below this nothing can change: a place a reader may keep across restarts. */
  final: number;
  /** Each entry this device can open from `from` on, with its block. */
  entries: Array<{ i: number; bytes: Uint8Array; by?: LogKey }>;
  /** This device's own writer key: an entry `by` it was written here. */
  writerKey: LogKey;
  /** Entries from `from` on sealed under a key this device doesn't hold. */
  unreadable?: number;
}

type Bootstrap = Array<{ host: string; port: number }>;

/** Opens a browser-shaped WebSocket to a relay URL: see `@workspace.sh/p2p-runtime`'s relay.ts. */
export type RelaySocketFactory = NonNullable<NonNullable<CreateRuntimeOptions['relay']>['socket']>;

export interface WorkspaceCreateOptions {
  /** Platform runtime factory, e.g. `createRuntime` from `@workspace.sh/p2p-runtime/node`. */
  createRuntime: RuntimeFactory;
  /** Path to the `.workspace` folder to create. */
  folder: string;
  /** Friendly name (metadata only, for now). */
  name?: string;
  /**
   * 32-byte seed fixing the WORKSPACE's root identity. Defaults to random.
   *
   * One workspace, one root keypair — `workspace-format.md` resolves this
   * explicitly: "Orgs with multiple workspaces create multiple `.workspace`
   * folders, each with its own root keypair." The root public key IS the
   * workspaceId, and the swarm topic is a hash of it, so sharing a root seed
   * between workspaces gives them one identity and one topic.
   *
   * Pass this only to make a workspace reproducible in a test. Never pass a
   * device's identity seed: that is a different identity (see `identitySeed`).
   */
  rootSeed?: Uint8Array;
  /**
   * 32-byte seed for the CREATOR's own peer identity — this device.
   *
   * Distinct from `rootSeed` by design. `identity-recovery.md`: "A device's
   * identity is an ed25519 keypair whose public half is its `did:key`; the
   * private half never leaves the device." The root identity belongs to the
   * workspace; this one belongs to the machine, and one machine can create
   * many workspaces.
   *
   * Defaults to `rootSeed`, which is the pre-#317 behaviour and is what the
   * tests rely on. Real callers should pass their device seed.
   */
  identitySeed?: Uint8Array;
  /** Working-store path (app-private). Unset → the runtime's temp default. */
  storage?: string;
  /** DHT bootstrap nodes (omit for the public DHT). */
  bootstrap?: Bootstrap;
  /**
   * Relays to meet member devices through when no direct connection comes,
   * as wss:// base URLs, in order. Unset or empty, none is used.
   * `WORKSPACE_RELAYS` names the ones Workspace runs.
   */
  relays?: string[];
  /** Opens a WebSocket to a relay, where the platform has no global one (Bare). */
  relaySocket?: RelaySocketFactory;
}

export interface WorkspaceOpenOptions {
  createRuntime: RuntimeFactory;
  /** Path to an existing `.workspace` folder. */
  folder: string;
  /** This peer's 32-byte identity seed. An envelope for its DID must exist. */
  identitySeed: Uint8Array;
  /**
   * The workspace's 32-byte root seed, held by the device that created it.
   * Given, and matching the workspace, it makes the opened handle an admin
   * that can invite. A seed for a different workspace is refused.
   */
  rootSeed?: Uint8Array;
  /**
   * Also when an earlier version made it. Only for a workspace holding nothing
   * that version's `apply` and this one's read differently: a person's own
   * record of their devices, which has no tables in it.
   */
  earlier?: boolean;
  /** Working-store path (app-private). Unset → the runtime's temp default. */
  storage?: string;
  bootstrap?: Bootstrap;
  /**
   * Relays to meet member devices through when no direct connection comes,
   * as wss:// base URLs, in order. Unset or empty, none is used.
   * `WORKSPACE_RELAYS` names the ones Workspace runs.
   */
  relays?: string[];
  /** Opens a WebSocket to a relay, where the platform has no global one (Bare). */
  relaySocket?: RelaySocketFactory;
}

export interface WorkspaceJoinOptions {
  createRuntime: RuntimeFactory;
  /** The workspace's link, `workspace://v1/<id>`, as any member shares it. */
  link: string;
  /** Where to make the workspace folder. Refused if it already holds a workspace. */
  folder: string;
  /** This device's 32-byte identity seed. The workspace must have been shared with its DID. */
  identitySeed: Uint8Array;
  /** Working-store path (app-private). Unset → the runtime's temp default. */
  storage?: string;
  bootstrap?: Bootstrap;
  /**
   * Relays to meet member devices through when no direct connection comes,
   * as wss:// base URLs, in order. Unset or empty, none is used.
   * `WORKSPACE_RELAYS` names the ones Workspace runs.
   */
  relays?: string[];
  /** Opens a WebSocket to a relay, where the platform has no global one (Bare). */
  relaySocket?: RelaySocketFactory;
  /** How long to look for this device's grant and for a member to let it in. Default 60 s. */
  timeoutMs?: number;
  /**
   * How long to wait for a member once the grant is found. Default: until
   * `timeoutMs` runs out. `null` waits until `signal` aborts, for an app that
   * shows the wait and offers Cancel.
   */
  waitForMemberMs?: number | null;
  /** Told each stage as the join reaches it. */
  onProgress?: (stage: JoinStage) => void;
  /** Aborting stops the join with `JOIN_CANCELLED`. Nothing is written into the folder. */
  signal?: AbortSignal;
  /**
   * This device's grant, when it already has it: one a linked device made for
   * it (`grantDevice`). The DHT is then not asked for one.
   */
  grant?: SerialisedEnvelope;
}

export interface WorkspaceAskOptions {
  createRuntime: RuntimeFactory;
  /** The workspace's link, `workspace://v1/<id>` — the plain link, no invite needed. */
  link: string;
  /** Where to make the workspace folder. Refused if it already holds a workspace. */
  folder: string;
  /** This device's 32-byte identity seed. */
  identitySeed: Uint8Array;
  /**
   * What to call this device in the request — the asker's own words, shown to
   * the admin verbatim and never treated as an identity. At most 64
   * characters; longer is truncated rather than refused, since asking is the
   * one place a stranger should never be turned away by a detail like this.
   */
  name: string;
  /**
   * A bearer invite from the link's `#invite=` fragment.
   *
   * Given, this presents the invite instead of opening a request: no code to
   * compare and nobody asked to decide, because whoever handed out the link
   * decided already. Everything after admission is identical, which is why
   * this is an option here rather than a method of its own.
   */
  invite?: InviteToken;
  /**
   * The folder already holds this workspace: a copy this device can no longer
   * get into, such as one whose access was revoked. Ask into it, keeping its
   * documents and store; a folder holding any other workspace is still
   * refused.
   */
  again?: boolean;
  /**
   * Also when an earlier version made it. Only for a workspace holding nothing
   * that version's `apply` and this one's read differently: a person's own
   * record of their devices, which has no tables in it.
   */
  earlier?: boolean;
  /** Working-store path (app-private). Unset → the runtime's temp default. */
  storage?: string;
  bootstrap?: Bootstrap;
  /**
   * Relays to meet member devices through when no direct connection comes,
   * as wss:// base URLs, in order. Unset or empty, none is used.
   * `WORKSPACE_RELAYS` names the ones Workspace runs.
   */
  relays?: string[];
  /** Opens a WebSocket to a relay, where the platform has no global one (Bare). */
  relaySocket?: RelaySocketFactory;
  /**
   * How long to wait for an admin to come online and accept, and separately
   * how long to wait for a member to admit this device once accepted.
   * Default: `REQUEST_EXPIRY_MS` (ten minutes) — the same mark a request
   * expires at on the admin's side, so this device does not wait past the
   * point its request has already been forgotten.
   */
  timeoutMs?: number;
  /** Told each stage as the ask reaches it. */
  onStage?: (stage: AskStage) => void;
  /** The six digits to show, the moment they exist — the cue to show the comparison screen. */
  onCode?: (code: string) => void;
  /** Aborting stops the ask with `JOIN_CANCELLED`. Nothing is written into the folder. */
  signal?: AbortSignal;
}

/** Said when no admin answered before an ask's timeout. */
/** What a refused invite means, in the words a person is shown (#494). */
export const INVITE_REFUSED: Record<ClaimRefusal, string> = {
  // Not the same as expired: only the admin that made an invite knows it,
  // and that admin may be offline while another answers (#887).
  unknown: 'no one online knows this invite yet — the person who sent it may need to be online',
  expired: 'this invite has expired — ask for a new one',
  used: 'this invite has already been used — ask for a new one',
  revoked: 'this invite was revoked — ask for a new one',
};

/**
 * How long a claim keeps going after an admin has said it doesn't know the
 * invite, for the admin that made it to answer. Every admin taking requests
 * answers a claim, and only the one that made the invite knows it.
 */
export const UNKNOWN_INVITE_GRACE_MS = 45_000;

/** How long a device let in by an invite can present it again, by another route, and be given the same grant. */
const JUST_LET_IN_MS = 60_000;

/** Nobody was answering invites for that workspace before the wait ran out. */
export const NO_ADMIN_FOR_INVITE =
  'no one who can answer that invite is online right now — try again, or ask the person who sent it';

/** One member, as an admin sees them. */
export interface Member {
  readonly did: Did;
  /** How they got in — absent for someone admitted before this device kept a record. */
  readonly admission?: Admission;
  /** When they were let in, epoch ms, if recorded. */
  readonly at?: number;
  /** When they were revoked, epoch ms, if they have been. */
  readonly revokedAt?: number;
  /** Whether a device of theirs has become a writer (multi-writer plan § 3.3). */
  readonly writes: boolean;
  /** What they may do. A device a member vouched for has that member's role. */
  readonly role: Role;
  /** The member that vouched for this device, when the admin did not admit it itself. */
  readonly via?: Did;
  /** The ids of the groups they're in (a linked device: its member's). */
  readonly groups: string[];
  /** When they joined, and when they left or were removed, epoch ms (§ Members: for Managers and above, as this list is). */
  readonly joined?: number;
  readonly left?: number;
}

/** Whose device each writer is, and what each person goes by. */
export interface People {
  /** By writer key: the device's DID and the person it belongs to. */
  devices: Record<LogKey, { did: Did; person: Did }>;
  /** By person: the name they go by, as they chose to be shown (vCard's FN). */
  names: Record<Did, string>;
  /** By person, when they gave them: the parts of their name (vCard's N), never derived from `names`. */
  parts: Record<Did, NameParts>;
  /** By writer key: the device that writes there, from its writer record, whose or not. */
  writers: Record<LogKey, Did>;
  /** Every name and binding in order, with where in the log each took effect: who wrote what, as it was then. */
  authorship: Authorship;
}

export type { Admission } from './members.ts';
export type { GroupInfo } from './groups.ts';
export type { LinkShare } from './types.ts';
import type { LinkShare } from './types.ts';
export type { Authorship, NameParts } from './base.ts';
import type { RelayDescription } from './relays.ts';
export { WORKSPACE_RELAY_SIGNER, isWorkspaceRelay, relayMessage } from './relay-signature.ts';
export {
  WORKSPACE_RELAYS,
  WORKSPACE_RELAY_DIRECTORY,
  DEFAULT_RELAY_PREFERENCES,
  RELAYS_ENV,
  parseRelayPreferences,
  parseRelays,
  relayLabel,
  relaysFor,
  relaysEnvFor,
  relayProblem,
  type RelayDescription,
  type RelayKind,
  type RelayPreferences,
  type SignedRelay,
} from './relays.ts';

/** `grantDevice` from a member that cannot write yet: try again once it can. */
/** Erasing anything by choice takes managing the path it is on. */
export const NOT_YOURS_TO_ERASE = 'only someone who manages that table can erase from it';
export const NOT_YET_A_WRITER = 'this device cannot write to the workspace yet';
/** Said when this device writes before the workspace's content key has reached it (#186). */
export const NO_CONTENT_KEY_YET = 'this device has no key for this workspace’s documents yet';
/** Why a device that came in on another device's grant makes none: only a member the admin let in vouches. */
export const LINKED_DEVICE_CANNOT_GRANT = 'a device that joined on another device’s grant cannot pass it on';

export const NO_ADMIN_ONLINE =
  "no one in that workspace is answering requests to join right now — try again, or ask someone in it for an invite link";

/**
 * Said when a folder's own record is in a format this version doesn't read:
 * whole, but written by another version. Never said for a folder that is
 * missing, damaged, busy or locked, so an application may act on it (set the
 * folder aside and start again) without risking one that would open later.
 */
export const UNREADABLE_FORMAT = 'this workspace was written by another version of Workspace, in a format this one cannot read';

/**
 * Said on joining a workspace an earlier version made, which is refused before
 * its folder is made here: there is nothing of it on this device to keep.
 */
export const MADE_EARLIER = 'this workspace was made by an earlier version of Workspace, so this device cannot join it';

export { MADE_LATER };
export type { JoinStage } from './types.ts';

/** How long `connecting` lasts before a join says it is waiting for a member. */
const WAITING_AFTER_MS = 5_000;

/** Said when a join's signal aborts. */
export const JOIN_CANCELLED = 'the join was cancelled';

/** Said when a workspace lists no grant for this device. */
export const NO_ACCESS =
  "this device doesn't have access to that workspace — ask someone in it to share it with this device's ID";

/** Said when nothing for the workspace can be found on the network. */
export const NOT_FOUND =
  'no one in that workspace has been online to share it — try again while someone in it is';

/**
 * Said when a device has its grant but has not reached a member.
 *
 * Deliberately not "no one is online": that was said in four failures where
 * the other device was announced and serving throughout, and a message that
 * asserts something false sends the reader to look in the wrong place
 * (workspace-sh/workspace#505).
 */
export const NO_MEMBER_ONLINE =
  "this device has access, but it could not reach anyone in that workspace — they may be offline, or the two devices' networks may not have found each other yet";

/**
 * The root DID a `workspace://v1/<id>` link names. Anything after the id — a
 * path, a query, a fragment — names something inside the workspace and does
 * not change which workspace it is.
 */
export function rootDidFromLink(link: string): Did {
  const prefix = 'workspace://v1/';
  const trimmed = link.trim();
  if (!trimmed.startsWith(prefix)) throw new Error(`not a workspace link: ${trimmed}`);
  // The id as links write it (52 z-base-32 characters, link-id.ts), or as they were written before.
  const id = idOfLinkId(trimmed.slice(prefix.length).split(/[/?#]/, 1)[0]!);
  if (id === null) throw new Error(`not a workspace link: ${trimmed}`);
  const rootDid = `did:key:${id}` as Did;
  try {
    workspaceIdForRoot(rootDid);
  } catch {
    throw new Error(`not a workspace link: ${trimmed}`);
  }
  return rootDid;
}

type ChangeListener = () => void;

/** Where this workspace's swarm announce stands. */
export type AnnounceState = 'pending' | 'announced' | 'failed' | 'local-only';

/** What an entry is sealed for, and what it says of values: see `Workspace.write`. */
export interface WriteOptions {
  paths?: readonly string[];
  readers?: readonly Did[];
  group?: string;
  editors?: boolean;
  values?: readonly ValueRef[];
  clears?: readonly ValueRef[];
  replaces?: ReadonlyArray<{ from: ValueRef; to: ValueRef }>;
  moved?: ReadonlyArray<{ from: string; to: string }>;
  made?: boolean;
}

/** What one `syncOnce` did. Defined with the IPC surface, so the apps' hosts need not load the engine for it. */
export type WorkspaceSyncResult = WsSyncResult;

/** What a person would want to know about a workspace's connection. */
export interface WorkspaceStatus {
  /**
   * Peers this device has admitted for this workspace.
   *
   * Not a promise that blocks are flowing: the gate is mutual and each half
   * decides alone, so a device the other end has refused still counts that
   * end here (workspace-sh/workspace#545).
   */
  peers: number;
  /**
   * Which devices those are: their Noise static keys, hex, proven by the
   * handshake. Empty when the runtime does not track them.
   *
   * A count answers "is anyone there"; this answers "who", which is what a
   * connection that should exist and does not needs before it can be
   * diagnosed (workspace-sh/workspace#505).
   */
  peerKeys: string[];
  /**
   * How each of those devices is reached, by the same key: `local` over a
   * private address, `internet` over a public one, `unknown` where the
   * runtime does not say. Empty when the runtime does not track routes.
   */
  peerRoutes: Record<string, PeerRoute>;
  /** Which relay each relayed device is reached through, by the same key: the relay's URL. */
  peerRelays: Record<string, string>;
  /**
   * The workspace's rule on relays, set by its admin: `allowed` (those each
   * device allows), `listed` (only `relayList`), or `direct-only` (none).
   */
  relays: 'allowed' | 'listed' | 'direct-only';
  /** The only relays allowed, when `relays` is `listed`. */
  relayList?: RelayDescription[];
  announce: AnnounceState;
  /** False when this device has no network at all. Absent when it has one, or can't tell. */
  online?: false;
  /**
   * Blocks this device has written since it opened the workspace, text and
   * files alike, that no connected peer is known to have. Absent where the
   * runtime can't tell.
   */
  unshared?: number;
  /** Values the log points to that aren't on this device yet (values.ts). Absent for none. */
  missingValues?: number;
  /** Whether this device can append to the workspace. */
  writable: boolean;
  /**
   * What this device may do, once its admission has reached it. A viewer is
   * read-only for good, until an admin makes it an editor; an editor that is
   * not yet `writable` is waiting for its join to be applied.
   */
  role?: Role;
  /**
   * When THIS device's access was revoked, epoch ms, once it has read the
   * revocation. Absent otherwise — including for a device revoked while it
   * was offline, which never reaches anyone to read it from: members refuse
   * it. So absence does not mean "not revoked"; presence means it certainly
   * was, and anything shown should say so rather than "looking for peers".
   */
  accessRevokedAt?: number;
  /**
   * Since when every member this device reached has refused it, epoch ms,
   * with nothing signed to say why. Seen as it connected, and never proof
   * that it was removed. Goes as soon as one lets it in. Absent while nobody
   * has been reached, and where `accessRevokedAt` says more.
   */
  refusedAt?: number;
}

/** How long an invite's claim stays good, in seconds: long enough to cross a relay, short enough not to keep. */
const CLAIM_TTL_S = 120;

/**
 * An invite's claim, as the joining device makes it: a `/workspace/manage/members/invite`
 * invocation signed with the invite's key, naming this device and the role the
 * invite gives, with the link's chain as its proofs. Made fresh for each admin
 * asked, so none sees it twice.
 */
/** How long a joiner holding an invite's seed alone waits for a device to answer before looking the chain up on the DHT. */
const INVITE_CHAIN_LOOKUP_AFTER_MS = 3_000;

/** An invite's chain from the DHT, kept on the invite when found: sealed under a key from the seed, under the invite key. */
/** The most invites a device waits for joiners of at a relay: each is a connection held open. */
const MAX_INVITE_MEETINGS = 8;

/**
 * Where an invite's joiner meets a device that can answer it, at a relay:
 * made from the invite's public key, which a joiner has from the link and a
 * member from the log. So a first join needs no lookup on the DHT, which some
 * networks don't pass and a phone's hotspot has no room for. Being there
 * proves nothing: the claim is checked as it is over any other connection.
 */
export function inviteMeetKey(inviteKey: Uint8Array): string {
  return b4a.toString(sha256(b4a.concat([b4a.from('workspace invite meet\0'), inviteKey])), 'hex');
}

async function lookUpInviteChain(runtime: P2PRuntime, invite: InviteToken): Promise<void> {
  if (runtime.getSignedRecord === undefined) return;
  try {
    const found = await runtime.getSignedRecord(keyPairFromSeed(invite.seed).publicKey);
    if (found === null || invite.chain !== undefined) return;
    invite.chain = openWith(found.value, inviteChainKey(invite.seed));
  } catch {
    // Not there, or not readable: the device that answers gives the chain instead.
  }
}

async function claimInvitation(invite: InviteToken, selfDid: Did, rootDid: Did): Promise<Uint8Array> {
  if (invite.chain === undefined) throw new Error('an invite is claimed with its chain');
  const key = await principalFromSeed(invite.seed);
  const chain = await readChain(invite.chain);
  const leaf = chain.at(-1)!;
  // Any of the four roles: the invite's policy holds it to the one it gives.
  const role = isRole(leaf.meta?.role) ? leaf.meta.role : 'editor';
  // And a path invite's path, which its policy pins as it pins the role.
  const path = typeof leaf.meta?.path === 'string' ? { path: leaf.meta.path } : {};
  const invocation = await invoke({
    issuer: key,
    subject: rootDid,
    cmd: INVITE_COMMAND,
    args: { did: selfDid, role, ...path },
    proofs: chain,
    ttl: CLAIM_TTL_S,
  });
  return invocationContainer(invocation);
}

/**
 * The gate, shared by every way a workspace comes into being.
 *
 * One function rather than the four near-identical closures this replaces.
 * The four never differed in substance, and every argument the gate takes was
 * one that four copies could disagree about — which is not hypothetical:
 * `askToJoin` shipped missing its `scope` and joined nothing (#536), and
 * `isRevoked` stayed optional long enough to be forgettable (#548). Both are
 * the same shape, and both stop being expressible once there is one call.
 */
function membershipGate(args: {
  rootDid: Did;
  revoked: RevokedMembers;
  /** This device's seed: it signs what it presents, and is the executor a peer's invocation must name. */
  identitySeed: Uint8Array;
  /** This device's membership as it holds it now: a chain in a container, empty until it has one. */
  membership: () => Uint8Array;
}): Pick<ConnectionAuth, 'verify' | 'present' | 'watchAdmitted' | 'refusal' | 'onRefused'> {
  const self = didFromSeed(args.identitySeed);
  const principal = principalFromSeed(args.identitySeed);
  // Invocations already accepted, kept until they expire: a copied one is refused.
  const seen = replayStore();
  const present = async (remotePublicKey: Uint8Array) =>
    presentMembership({ self: await principal, membership: args.membership(), rootDid: args.rootDid, remotePublicKey });
  const verify = async (remotePublicKey: Uint8Array, remoteProof: Uint8Array): Promise<boolean> => {
    // Read any revocation that has become readable since the last connection,
    // before deciding this one. A scan stops at the log's contiguous prefix,
    // so a gap can hide a revocation, and nothing signals a gap filling —
    // asking here is what makes it eventually seen rather than possibly never
    // (#545). Costs an integer comparison when there is nothing new.
    await args.revoked.catchUp().catch((error: unknown) => {
      // A read that fails leaves the gate deciding on what it already knows,
      // which is the same position it was in a moment ago. Refusing everyone
      // because a log block could not be read would turn one bad block into
      // an outage.
      // eslint-disable-next-line no-console
      console.warn(`[workspace] could not read revocations: ${error instanceof Error ? error.message : String(error)}`);
    });
    const keyHex = b4a.toString(b4a.from(remotePublicKey), 'hex');
    refused.delete(keyHex);
    // Removed in the log, by whoever may: refused whatever its delegations say.
    const removed = removalOf(remotePublicKey);
    if (removed !== undefined) {
      // eslint-disable-next-line no-console
      console.warn(`[workspace] refused a connection: removed from this workspace`);
      refused.set(keyHex, []);
      return false;
    }
    return verifyMembership({
      proof: remoteProof,
      remotePublicKey,
      rootDid: args.rootDid,
      self,
      replayStore: seen,
      isRevoked: (cid) => args.revoked.isRevoked(cid),
    }).then((verdict) => {
      // A chain through someone the log removed: a removed Manager or Admin
      // lets nobody in, whatever it delegated before or since.
      if (verdict.ok && throughRemoved(verdict.holders ?? [])) {
        verdict = { ok: false, reason: 'its membership runs through someone removed from this workspace' };
      }
      // Said on stderr: a peer that never connects looks like no peer at all,
      // and the reason is the one thing worth knowing.
      // eslint-disable-next-line no-console
      if (!verdict.ok) console.warn(`[workspace] refused a connection: ${verdict.reason}`);
      if (verdict.ok) admitted.set(keyHex, { proofs: verdict.proofs ?? [], holders: verdict.holders ?? [] });
      return verdict.ok ? true : proofCids(remoteProof).then((cids) => {
        refused.set(keyHex, cids);
        return false;
      });
    });
  };
  // The log's removal of a peer, by the DID its key is: it, or the member that vouched for it.
  const removalOf = (remotePublicKey: Uint8Array) => args.revoked.removal(didFromPublicKey(b4a.from(remotePublicKey)));
  // Whether a membership passes through someone the log removed: any holder on its chain but the root.
  const throughRemoved = (holders: readonly Did[]) => holders.some((did) => did !== args.rootDid && args.revoked.isRemoved(did));
  // The signed revocations a chain runs through, and the signed removal of
  // the peer: what a peer refused or dropped for one is sent, so it can tell
  // for itself that it was revoked or removed.
  const revocationsIn = (cids: readonly string[], remotePublicKey: Uint8Array): Uint8Array[] => [
    ...cids.flatMap((cid) => {
      const r = args.revoked.revocation(cid);
      return r === undefined ? [] : [r.container];
    }),
    ...(removalOf(remotePublicKey)?.container ? [removalOf(remotePublicKey)!.container!] : []),
    // And a grant that still holds, when the log has delivered one since: a
    // member cut off because whoever granted it was revoked or removed comes
    // back on it without waiting to replicate a log it can no longer reach.
    ...(removalOf(remotePublicKey) === undefined ? [args.revoked.freshGrant(didFromPublicKey(b4a.from(remotePublicKey)))].filter((g): g is Uint8Array => g !== undefined) : []),
  ];
  // The chain CIDs of the last refused proof, by connection key, until `refusal` asks.
  const refused = new Map<string, string[]>();
  const refusal = (remotePublicKey: Uint8Array): Uint8Array[] => {
    const keyHex = b4a.toString(b4a.from(remotePublicKey), 'hex');
    const cids = refused.get(keyHex) ?? [];
    refused.delete(keyHex);
    return revocationsIn(cids, remotePublicKey);
  };
  // A reason is believed only as far as it checks: a revocation signed by
  // someone entitled to make it, about this workspace, or a removal of this
  // device by someone its own log says reaches that far. Anything else is
  // ignored; a peer cannot talk a device out of its access.
  const onRefused = (_from: Uint8Array, why: Uint8Array) => {
    // A delivery (JSON) is a fresh grant, checked as any grant is before it is taken up.
    if (why[0] === 0x7b) {
      void args.revoked.consider(why).catch(() => {});
      return;
    }
    void revocationHolds(why, args.rootDid)
      .then(async (revocation) => {
        if (revocation === null) await args.revoked.consider(why);
        else if (!args.revoked.isRevoked(revocation.cid)) args.revoked.add(revocation);
      })
      .catch(() => {});
  };
  // What each admitted peer's membership rests on, by its connection key: the
  // gate decides once, when a connection opens, so a revocation learnt later
  // is checked against these and ends the connections it covers. Kept per
  // key, replaced when the peer connects again.
  const admitted = new Map<string, { proofs: string[]; holders: Did[] }>();
  const watchAdmitted = (drop: (remotePublicKey: Uint8Array, why: Uint8Array[]) => void) =>
    args.revoked.onChange(() => {
      for (const [key, { proofs, holders }] of admitted) {
        const remotePublicKey = b4a.from(key, 'hex');
        if (!proofs.some((cid) => args.revoked.isRevoked(cid)) && removalOf(remotePublicKey) === undefined && !throughRemoved(holders)) continue;
        admitted.delete(key);
        // eslint-disable-next-line no-console
        console.warn(`[workspace] dropped a connection whose membership was revoked or removed`);
        drop(remotePublicKey, revocationsIn(proofs, remotePublicKey));
      }
    });
  return { verify, present, watchAdmitted, refusal, onRefused };
}

const CAP: (resource: string) => CapabilityDescriptor = (resource) => ({
  can: 'workspace',
  with: resource,
});

/**
 * How long a workspace must be quiet before its log is copied into the folder.
 *
 * Long enough that a burst of edits costs one flush, short enough that the
 * folder is never far behind. The materialiser debounces disk writes on a
 * similar scale for the same reason.
 */
const FLUSH_DEBOUNCE_MS = 2_000;

/**
 * How often an open workspace publishes its grant records again. DHT nodes
 * keep a record for up to 48 hours; publishing every 6 keeps a pending grant
 * findable while the admin's device is online for a fraction of that.
 */
const GRANT_REFRESH_MS = 6 * 60 * 60 * 1000;

/** How long each device after the first waits, in turn, before giving a key a box it still lacks. */
const KEY_GIVE_WAIT_MS = 3_000;
/** How long a file's stored copy may show no progress arriving before the first device in turn stores the file again; each other waits as long again for its place. */
const STORE_AGAIN_WAIT_MS = 15_000;

/** Transport-form directory for one log (workspace-format.md § store/). */
function transportDir(folder: string, key: string): string {
  return `${folder}/.workspace/store/v1/${key}`;
}

/**
 * Hydrate every log the folder's transport form holds. Best-effort per log, by
 * design: a folder with no store, or a torn tail, hydrates what it can and
 * replication heals the rest.
 */
async function hydrateAll(runtime: P2PRuntime, folder: string): Promise<void> {
  if (!runtime.hydrateLogFromDir) return;
  let keys: string[];
  try {
    keys = await readdir(`${folder}/.workspace/store/v1`);
  } catch {
    return;
  }
  for (const key of keys) {
    if (!/^[0-9a-f]{64}$/.test(key)) continue;
    try {
      await runtime.hydrateLogFromDir(key, transportDir(folder, key));
    } catch {
      /* hydration is best-effort by design */
    }
  }
}

/**
 * Open a workspace's logs from its manifest: the base (`data`), the
 * key delivery log, and the blob log this device writes to. That is the
 * manifest's when this device can write it (the creator's store), and this
 * device's own otherwise, named by the base so it is the same one each time.
 */
async function openWorkspaceLogs(
  runtime: P2PRuntime,
  manifest: Manifest,
  k0: Uint8Array,
  _isAdmin: boolean,
  identitySeed: Uint8Array,
  folder: string,
): Promise<{
  base: MultiLog;
  identitySecretKey: Uint8Array;
  keyDeliveryLog: Log;
  blobLog: Log | null;
  manifestBlobKey: LogKey | null;
  values: Values | null;
}> {
  const logs = manifest.logs!;
  if (!runtime.openBase) throw new Error('this runtime has no multi-writer bases');
  const base = await runtime.openBase(logs.data, { encryptionKey: k0, apply: workspaceApply(() => logs.data, manifest.rootDid) });
  // Apply what this device already holds (from its store, or hydrated from the
  // folder) before anything reads the view.
  await base.update();
  const keyDeliveryLog = await runtime.openLog(logs.keyDelivery);
  let blobLog: Log | null = null;
  if (logs.blobs) {
    const manifestBlobs = await runtime.openLog(logs.blobs);
    blobLog = manifestBlobs.writable ? manifestBlobs : await runtime.createLog(`blobs/${logs.data}`);
  }
  return {
    base,
    identitySecretKey: keyPairFromSeed(identitySeed).secretKey,
    keyDeliveryLog,
    blobLog: blobLog === null ? null : encryptedLog(blobLog, k0),
    manifestBlobKey: logs.blobs ?? null,
    values: logs.values === undefined ? null : await openValues(runtime, base, folder, k0, manifest.rootDid, logs.values),
  };
}

/** The values the base points to (values.ts), on a runtime that keeps them. `creators`: the log the manifest names. */
async function openValues(runtime: P2PRuntime, base: MultiLog, folder: string, k0: Uint8Array, rootDid: Did, creators?: LogKey): Promise<Values | null> {
  if (!runtime.openValues) return null;
  return Values.open({ base, openValues: (opts) => runtime.openValues!(base.key, opts), folder, k0, rootDid, creators });
}

/**
 * A live workspace handle. Obtain one via `Workspace.create` or
 * `Workspace.open`; release it with `close()`.
 */

/**
 * Announce this workspace on the swarm — WITHOUT waiting for it.
 *
 * Measured on a cellular connection: opening the corestore takes 73 ms and
 * flushing the DHT announce takes **40 seconds**. Awaiting the announce before
 * returning a workspace made every local operation wait on a network round
 * trip, which is not what local-first means. The logs are open and readable
 * long before the announce lands; peers arrive when they arrive.
 *
 * See the spike repo's `docs/network/network-conditions.md` for the measurements and
 * for why a resolved `joinTopic` does not currently prove the announce
 * succeeded.
 *
 * The returned promise is handed to the caller AND observed here, so a failed
 * announce can be inspected without ever becoming an unhandled rejection.
 * Attaching a handler is what marks it observed — a caller that ignores it is
 * therefore safe.
 */
function announceInBackground(runtime: P2PRuntime, topic: string): Promise<void> {
  // `swarm: false` runtimes are local-only and joining would throw. Nothing
  // else — logs, flush, hydrate, the folder on disk — is affected; the
  // workspace simply has no peers.
  if (runtime.replicates === false) return Promise.resolve();

  const announced = runtime.joinTopic(topic);
  announced.catch((e: unknown) => {
    // Terminal-visible, because a workspace that silently never announces
    // looks exactly like one with no peers nearby.
    // eslint-disable-next-line no-console
    console.warn(
      `[workspace] announce failed for ${topic.slice(0, 8)}…: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  });
  return announced;
}

/** A member's grant as another device sees it: the role it gives, and its chains, to check they still hold. */
interface KnownGrant {
  role: Role;
  chains: Awaited<ReturnType<typeof readChains>>;
}

/** A grant's role and chains from its container, or null if it gives no role. */
async function knownGrant(ucan: Uint8Array): Promise<KnownGrant | null> {
  const chains = await readChains(ucan);
  const role = grantRole(chains);
  return role === null ? null : { role, chains };
}

/** A form link's host key's DID, from the seed its record keeps (hex, workspace-protocol#213). */
function hostDidOfSeed(seed: string): Did {
  return didFromPublicKey(keyPairFromSeed(new Uint8Array(b4a.from(seed, 'hex'))).publicKey) as Did;
}

/**
 * A link's revocation, if it holds: one by the workspace's members, rooted in the workspace, or, for a form link,
 * one by the link's own host key, rooted in that key (its delegations were made by it).
 */
async function shareRevocationHolds(container: Uint8Array, rootDid: Did, host: Did | undefined): Promise<Awaited<ReturnType<typeof revocationHolds>>> {
  return (await revocationHolds(container, rootDid)) ?? (host === undefined ? null : await revocationHolds(container, host));
}

export class Workspace {
  /** Stable workspace identifier — the root DID's multibase key. */
  readonly id: string;
  /** This peer's DID. */
  readonly did: Did;
  /** The workspace root authority DID. */
  readonly rootDid: Did;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly runtime: P2PRuntime;
  private readonly k0: Uint8Array;
  private readonly resource: string;
  private readonly folder: string;
  private readonly dataLog: Log; // the base's data view (multi-writer plan)
  /** Every writer's blocks in one order: documents, and who may write. */
  private readonly base: MultiLog;
  /** This device's identity key, to sign the block that asks to write. */
  private readonly identitySecretKey: Uint8Array;
  /** Blob logs other writers write to, opened when an image of theirs is read. */
  private readonly otherBlobLogs = new Map<LogKey, Log>();
  /** The manifest's blob log: the admin's, which a reference without a log means. */
  private readonly manifestBlobKey: LogKey | null;
  /** Whether this session has asked to write, so it asks once. */
  private askedToWrite = false;
  /** This device's role, from the base's records; undefined until its admission reaches it. */
  private ownRole: Role | undefined;
  private offWritable: (() => void) | null = null;
  private readonly keyDeliveryLog: Log;
  /** Where this device writes binary content, K0_org-encrypted. */
  private readonly blobLog: Log | null;
  /** Per-session content-hash cache, so one image written twice costs one copy. */
  private readonly blobsSeen = new Map<string, BlobRef>();
  /** The blob log as K0 alone seals it: blobs written under a path's key are sealed again on their way in (#186). */
  private readonly blobStore: Log | null;
  /** What entries point to, kept where it can be erased (values.ts); null where the workspace or the runtime has none. */
  private readonly values: Values | null;
  /** What each scope's key has already sealed, by content: a blob is stored again under another scope's key, never shared across them. */
  private readonly blobsSeenIn = new Map<string, Map<string, BlobRef>>();
  private readonly fileHashes = new Map<string, { size: number; mtimeMs: number; id: string }>();
  /** What the file pass remembers between runs. See ./files.ts. */
  private readonly fileMemory: FileMemory;
  /** Devices an invite let in moments ago, by invite and device, each with its grant once it's being made. */
  private readonly justLetIn = new Map<string, { /** Whether its use is on the disk. */ spent: Promise<boolean>; grant?: Promise<{ ucan: Uint8Array; wrappedKey: Uint8Array }> }>();
  // Root principal + secret are present only for the admin (creator); a
  // plain member opens without them and therefore cannot invite.
  private readonly root: Principal | null;
  /** The root keypair, for signing the grant index. Present with `root`. */
  private readonly rootKeyPair: RecordKeyPair | null;
  /** Stops reading which devices answer for the workspace (followAnswering). */
  private stopAnswering: (() => void) | null = null;
  private grantRefresh: ReturnType<typeof setInterval> | null = null;
  private inviteRefresh: ReturnType<typeof setInterval> | null = null;
  /** The sequence number of the last grant index published. */
  private grantSeq = 0;
  private readonly listeners = new Set<ChangeListener>();
  /** Pending debounced flush, if a write has scheduled one. */
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** Set once close() has run, so a late timer cannot write to a closed log. */
  private closed = false;
  /**
   * Resolves once the swarm announce has landed; rejects if it failed.
   *
   * Nothing needs to await this to use the workspace — that is the point. It
   * exists so a caller that genuinely wants to know (a test, or a UI showing
   * "local only" versus "syncing") can ask, rather than guessing from silence.
   */
  readonly announced: Promise<void>;
  private offChange: (() => void) | null = null;
  private stopWatching: (() => void) | null = null;
  private offPeers: (() => void) | null = null;
  private offNetwork: (() => void) | null = null;
  private offRefused: (() => void) | null = null;
  private announceState: AnnounceState;
  private readonly statusListeners = new Set<(status: WorkspaceStatus) => void>();
  /**
   * Access requests (`docs/permissions/join-by-link.md` § Requesting access).
   * Every device has one; only the Owner's, an Admin's or a Manager's turns
   * requests on (`setRequestsEnabled` checks).
   *
   * A plain object rather than private fields, because the runtime's `auth`
   * closures are built before `this` exists (see `create`/`open`) and need
   * something to close over; the constructor is handed the same object those
   * closures already read.
   */
  private readonly requestHolder: RequestHolder | null;
  /** Who the root has said is no longer a member; the same object the gate reads. */
  private readonly revoked: RevokedMembers;
  private readonly membershipNow: () => Uint8Array;
  /** Hands the gate a grant this device took up, so it presents that one from then on. */
  private readonly presentAtGate: ((ucan: Uint8Array) => void) | null;

  /**
   * This device's membership: its delegations from the workspace root, in a
   * UCAN container, as it presents them at the gate. What it shares, it
   * delegates on from these (a live share's chain is workspace → member → guest).
   */
  membership(): Uint8Array {
    return this.membershipOverride ?? this.membershipNow();
  }
  /** The invites this device has minted; the same object the gate's door reads. */
  private readonly invites: InviteStore;
  /** Invite claims already answered, kept until they expire: a copied one is refused. */
  private readonly claimsSeen = replayStore();
  /** How each member this device admitted got in; the same object `sealAndPersist` writes. */
  private readonly members: MemberStore;
  /** Where those are kept: what has to be on the disk before anything follows from it is waited for there. */
  private readonly records: AdminRecords;
  /** Whether this device is currently announcing itself on the request topic. */
  private onRequestTopic = false;
  private readonly requestListeners = new Set<(request: PendingRequest) => void>();
  private readonly requestEndedListeners = new Set<(id: string, reason: RequestEnded) => void>();

  private constructor(args: {
    runtime: P2PRuntime;
    id: string;
    did: Did;
    rootDid: Did;
    k0: Uint8Array;
    resource: string;
    folder: string;
    /** This device's own storage, for what must outlive a session and never travel with the folder. */
    storage?: string | undefined;
    base: MultiLog;
    identitySecretKey: Uint8Array;
    keyDeliveryLog: Log;
    blobLog: Log | null;
    manifestBlobKey: LogKey | null;
    values: Values | null;
    root: Principal | null;
    rootKeyPair: RecordKeyPair | null;
    announced: Promise<void>;
    requestHolder?: RequestHolder | null;
    revoked: RevokedMembers;
    /** This device's membership as it presents it now: its chains from the root, in a UCAN container. */
    membership: () => Uint8Array;
    /** Present `ucan` at the gate from now on: a grant this device took up. Absent where it never takes one up (the root's device). */
    present?: (ucan: Uint8Array) => void;
    invites: InviteStore;
    members: MemberStore;
    records: AdminRecords;
  }) {
    this.membershipNow = args.membership;
    this.presentAtGate = args.present ?? null;
    this.runtime = args.runtime;
    this.id = args.id;
    this.did = args.did;
    this.rootDid = args.rootDid;
    this.k0 = args.k0;
    this.resource = args.resource;
    this.folder = args.folder;
    this.met = new LastMet(args.storage === undefined ? null : `${args.storage}/files/${args.id}-met.json`);
    this.fileMemory = newFileMemory(args.storage === undefined ? null : `${args.storage}/files/${args.id}.json`);
    this.base = args.base;
    this.dataLog = baseDataLog(args.base);
    this.identitySecretKey = args.identitySecretKey;
    this.keyDeliveryLog = args.keyDeliveryLog;
    this.blobStore = args.blobLog;
    this.blobLog = args.blobLog === null ? null : contentLog(args.blobLog, this.blobKeys);
    this.manifestBlobKey = args.manifestBlobKey;
    this.values = args.values;
    this.values?.onWaiting(() => this.emitStatus());
    this.values?.onChange(({ arrived }) => {
      if (arrived.length === 0) return;
      if (this.formToRenew) {
        this.formToRenew = false;
        this.logReadAt = -1;
        this.readLogSoon();
      }
      // Whoever lists forms reads them again as the workspace changes: one left out is there now.
      if (this.formAwaited) {
        this.formAwaited = false;
        for (const cb of this.listeners) cb();
      }
    });
    this.root = args.root;
    this.rootKeyPair = args.rootKeyPair;
    this.announced = args.announced;
    this.revoked = args.revoked;
    // Hearing this device's own revocation changes what it should say about
    // itself; anyone else's changes nothing in `status()`, and costs one call.
    this.revoked.onChange(() => {
      this.emitStatus();
      // A revocation or removal may leave members on grants that no longer hold.
      this.regrantOnSightSoon();
    });
    // The log's removals, for the gate: read again before it decides, and a
    // removal a refusing peer sends this device checked against this log.
    this.revoked.followRemovals(() => this.readRemovals());
    this.revoked.judgeRemovalsWith((container) => (container[0] === 0x7b ? this.takeUpOffered(container) : this.judgeRemoval(container)));
    this.revoked.offerGrantsWith((did) => this.freshGrantFor(did));
    this.invites = args.invites;
    this.members = args.members;
    this.records = args.records;
    this.requestHolder = args.requestHolder ?? null;
    if (this.requestHolder !== null) {
      this.requestHolder.inbox = new RequestInbox(
        {
          rootDid: this.rootDid,
          did: this.did,
          randomNonce: () => {
            const nonce = b4a.alloc(32);
            sodium.randombytes_buf(nonce);
            return nonce;
          },
          claimInvite: (invitation, claimer) => this.answerClaim(invitation, claimer),
          inviteChain: (key, signature, claimer) => this.inviteChainFor(key, signature, claimer),
        grantFor: async (recipientDid, admission) => {
            const seal = () => this.sealAndPersist(recipientDid, admission).then(({ ucan, wrappedKey }) => ({ ucan, wrappedKey }));
            if (admission.via !== 'invite') return seal();
            // A device met by two routes at once is let in once, and given the same grant by both.
            const letIn = this.justLetIn.get(`${admission.inviteId} ${recipientDid}`);
            return letIn === undefined ? seal() : (letIn.grant ??= seal());
          },
        },
        {
          onRequest: (request) => {
            for (const cb of this.requestListeners) cb(request);
          },
          onEnded: (id, reason) => {
            for (const cb of this.requestEndedListeners) cb(id, reason);
          },
        },
      );
    }

    // Fan the base's updates out to registered listeners, and ask to write
    // once this device's admission has reached it.
    this.offChange = this.dataLog.on('append', () => {
      for (const cb of this.listeners) cb();
      this.askToWriteInBackground();
      this.noteReadmissions();
      this.noteUnshares();
      this.regrantOnSightSoon();
      this.readLogSoon();
    });
    // A grant delivered for a new role may arrive after the record that gave it.
    this.offDelivery = this.keyDeliveryLog.on('append', () => this.askToWriteInBackground());
    // The view rewritten from a block on (writers' blocks reordered as they merge): what readers hold from there is read again.
    this.offTruncate = this.base.on('truncate', (to) => this.rewritten(to));
    // Becoming a writer changes what the apps offer (and what they reconcile).
    this.offWritable = this.base.on('writable', () => {
      // Made a viewer, or removed: if it is made an editor, or let back in, it asks again.
      if (!this.base.writable) {
        this.askedToWrite = false;
        this.askToWriteInBackground();
      }
      this.emitStatus();
      for (const cb of this.listeners) cb();
    });
    // What this device's delegations let it manage, as it opens with them.
    void this.learnRole();
    this.askToWriteInBackground();
    this.noteReadmissions();
    this.regrantOnSightSoon();
    this.readLogSoon();
    // The devices that answer for the workspace, its creator's among them, from the root-signed
    // index on the DHT. No record in the base names them, so without this a member that opened the
    // workspace after joining never looks for them through a relay, and never meets them where a
    // direct connection can't be made. The device holding the root publishes the index itself.
    if (this.rootKeyPair === null && this.runtime.replicates !== false) {
      this.stopAnswering = followAnswering(this.runtime, this.rootDid, () => this.noteReadmissions());
    }

    // Each workspace has its own runtime today, so the runtime's peers are
    // this workspace's peers.
    this.announceState = this.runtime.replicates === false ? 'local-only' : 'pending';
    if (this.announceState === 'pending') {
      this.announced.then(
        () => this.setAnnounce('announced'),
        () => this.setAnnounce('failed'),
      );
    }
    this.offPeers = this.runtime.onPeersChanged?.(() => this.emitStatus()) ?? null;
    this.offRefused = this.runtime.onRefusedChanged?.(() => this.emitStatus()) ?? null;
    this.offNetwork = this.runtime.onNetworkChanged?.(() => this.emitStatus()) ?? null;

    if (this.publishesGrants()) {
      this.publishGrantsInBackground();
      this.grantRefresh = setInterval(() => this.publishGrantsInBackground(), GRANT_REFRESH_MS);
      // A timer must not keep a process alive that is otherwise done.
      (this.grantRefresh as { unref?: () => void }).unref?.();
    }
    // The chains of invites made here, on the DHT, as the grant records are kept (workspace-protocol#197).
    this.inviteRefresh = setInterval(() => void this.republishInviteChains().catch(() => {}), GRANT_REFRESH_MS);
    (this.inviteRefresh as { unref?: () => void }).unref?.();
  }

  /**
   * Tell the revocation list who the admin has let back in since revoking
   * them, from the base's records: the gate, this device's status and the
   * member lists all ask it.
   */
/**
   * Revocations carried by unshare records (workspace#1088): each guest
   * delegation a link was made with, revoked by whoever made the link, held
   * with the rest so every member refuses it. Checked before it is believed.
   */
  private noteUnshares(): void {
    void systemRecords(this.base)
      .then(async (records) => {
        // A form link's delegations are its own host key's (workspace-protocol#213), so are their revocations.
        const hosts = new Map<string, Did>();
        for (const r of records) if (r.t === 'share' && r.hostDid !== undefined) hosts.set(r.id, r.hostDid);
        for (const r of records) {
          if (r.t !== 'unshare') continue;
          for (const text of r.revocations) {
            const revocation = await shareRevocationHolds(new Uint8Array(b4a.from(text, 'base64')), this.rootDid, hosts.get(r.id));
            if (revocation !== null && !this.revoked.isRevoked(revocation.cid)) this.revoked.add(revocation);
          }
        }
      })
      .catch(() => {});
  }

  /** Record a live share this device made (workspace#1088), as this device, from its own delegations. */
  async recordShare(share: Omit<Parameters<typeof appendShare>[3], 'hostDid' | 'hostBoxes'> & { host?: string }): Promise<void> {
    const { host, ...rest } = share;
    if (host === undefined) throw new Error('a link is recorded with its own key');
    await this.base.update();
    const state = membership(await systemRecords(this.base));
    // The seed goes in the record sealed to the devices that may serve the link, and to nobody else.
    const seed = new Uint8Array(b4a.from(host, 'hex'));
    const hostBoxes = this.linkServers(state, rest.scope, rest.access).map((did) => boxTo(seed, did));
    const signer = await this.asDevice();
    // A record carries so many boxes: the rest follow in records of their own, which add to it.
    for (let at = 0; at < hostBoxes.length; at += MAX_BOXES) {
      await appendShare(this.base, signer, this.rootDid, { ...rest, hostDid: hostDidOfSeed(host), hostBoxes: hostBoxes.slice(at, at + MAX_BOXES) });
    }
  }

  /** The devices that may serve a link: who may view everything it covers, for a view link; who may edit it, else. */
  private linkServers(state: Membership, scope: LinkScope, access: 'view' | 'edit' | 'form'): Did[] {
    const may = [...state.members].filter((did) => !state.removed.has(did) && rankOnAll(state, this.rootDid, did, scope) >= servingRank(access));
    return [...new Set([this.did, this.rootDid, ...may])];
  }

  /**
   * The devices given a link's key that may no longer serve it: removed, or since unable to view its path (a
   * view link) or to edit it (else). A key already given can't be taken back, so the link has to be replaced.
   */
  private formerHoldersOf(state: Membership, record: Extract<SystemRecord, { t: 'share' }>): Did[] {
    const out = new Set<Did>();
    for (const b of record.hostBoxes ?? []) {
      if (!('to' in b) || b.to === this.rootDid) continue;
      const member = state.via.get(b.to) ?? b.to;
      // A device the log never named (the Owner's own) has lost nothing.
      if (!state.members.has(member) && !state.removed.has(b.to)) continue;
      if (state.removed.has(b.to) || state.removed.has(member) || rankOnAll(state, this.rootDid, b.to, record.scope) < servingRank(record.access)) out.add(b.to);
    }
    return [...out];
  }

  /** A link's own key's seed (hex), where its record has one sealed to this device that is the link's. */
  private linkHost(record: Extract<SystemRecord, { t: 'share' }>): string | undefined {
    for (const self of this.selves()) {
      for (const b of record.hostBoxes ?? []) {
        if (!('to' in b) || b.to !== self.did) continue;
        try {
          const seed = b4a.toString(unwrap(new Uint8Array(b4a.from(b.box, 'base64')), self.secretKey), 'hex');
          if (seed.length === 64 && hostDidOfSeed(seed) === record.hostDid) return seed;
        } catch {
          // Not a box this key opens: another may.
        }
      }
    }
    return undefined;
  }

  /** The links' keys already given out here, by link and device, so a box the log turned down isn't sent again and again. */
  private readonly keyGiven = new Set<string>();

  /** Seal each link's key to those who may serve it and haven't got it: they joined, or were given access, after it was made. */
  private async giveLinkHosts(state: Membership): Promise<void> {
    if (state.removed.has(this.did)) return;
    const records = await systemRecords(this.base);
    const on = new Map<string, Extract<SystemRecord, { t: 'share' }>>();
    for (const r of records) {
      if (r.t === 'share') on.set(r.id, r);
      else if (r.t === 'unshare') on.delete(r.id);
    }
    for (const r of on.values()) {
      if (r.expiresAt !== null && r.expiresAt <= Date.now()) continue;
      if (rankOnAll(state, this.rootDid, this.did, r.scope) < RANK.editor && !this.root) continue;
      const host = this.linkHost(r);
      if (host === undefined) continue;
      // A box another member gave may not open: this one adds its own, while there's room.
      const me = state.via.get(this.did) ?? this.did;
      const full = (did: Did) => {
        const theirs = (r.hostBoxes ?? []).filter((b) => 'to' in b && b.to === did);
        return theirs.length >= BOXES_PER_DEVICE || theirs.some((b) => 'to' in b && b.by === me);
      };
      const to = this.linkServers(state, r.scope, r.access).filter((did) => did !== this.did && !full(did) && !this.keyGiven.has(`${r.id}\0${did}`));
      if (to.length === 0 || this.closed) continue;
      for (const did of to) this.keyGiven.add(`${r.id}\0${did}`);
      const seed = new Uint8Array(b4a.from(host, 'hex'));
      const signer: Signer = this.root ? { principal: this.root, membership: null } : await this.asDevice();
      const { id, scope, access, expiresAt, guest, updatedAt, meet, grant, hostDid } = r;
      for (let at = 0; at < to.length; at += MAX_BOXES) {
        await appendShare(this.base, signer, this.rootDid, { id, scope, access, expiresAt, guest, updatedAt, ...(meet ? { meet } : {}), ...(grant ? { grant } : {}), ...(hostDid ? { hostDid } : {}), hostBoxes: to.slice(at, at + MAX_BOXES).map((did) => boxTo(seed, did)) });
      }
    }
  }

  /** Record that a live share this device made was turned off, with the revocations of its guest's delegations. */
  async recordUnshare(id: string, revocations: readonly Uint8Array[]): Promise<void> {
    // Named with its path, for the `.path` policy of a grant limited to one (#186).
    const made = (await systemRecords(this.base)).filter((r): r is Extract<SystemRecord, { t: 'share' }> => r.t === 'share' && r.id === id).at(-1);
    const path = made === undefined ? undefined : made.scope.kind === 'folder' ? asFolder(made.scope.path) : made.scope.path;
    await appendUnshare(this.base, await this.asDevice(), this.rootDid, id, Date.now(), revocations, path);
    // Held here at once, as a revocation published to the key log is: a guest asking in the same breath is refused.
    const host = made?.hostDid;
    for (const container of revocations) {
      const revocation = await shareRevocationHolds(container, this.rootDid, host);
      if (revocation !== null) this.revoked.add(revocation);
    }
  }

  private noteReadmissions(): void {
    if (this.closed) return;
    const length = this.base.systemLength;
    systemRecords(this.base)
      .then((records) => {
        this.revoked.readmit(readmitted(records));
        this.noteRemovals(records, length);
        void this.noteDeliveries(records);
        this.takeUpGrantInBackground(records);
        const state = membership(records);
        this.noteRelayPeers(state);
        const only = state.relaysOnly;
        if (state.relaysAllowed !== this.relaysAllowed || JSON.stringify(only) !== JSON.stringify(this.relaysOnly)) {
          this.relaysAllowed = state.relaysAllowed;
          this.relaysOnly = only;
          this.runtime.setRelayUrls?.(only ? only.map((r) => r.url) : null);
          this.runtime.setRelayAllowed?.(state.relaysAllowed);
          this.emitStatus();
        }
        const role = state.members.has(this.did) && !state.removed.has(this.did) ? roleOf(state, this.did) : undefined;
        if (role !== this.ownRole) {
          this.ownRole = role;
          this.emitStatus();
        }
      })
      .catch(() => {
        /* read again on the next update */
      });
  }

  /** The log's membership as last read for the gate. */
  private stateNow: Membership | null = null;

  /** The system view's length when the log's removals were last read. */
  private removalsAt = -1;

  /** Read the log's removals again, if its records have changed: the gate asks before it decides. */
  /**
   * Read the removals the log holds. The gate asks this before deciding on a
   * connection, so it reads only what this device already holds: a block it
   * would have to fetch could only come over a connection the gate hasn't
   * admitted yet, and the two would wait on each other for good
   * (workspace-protocol#210). What arrives later is read on the next call.
   */
  private async readRemovals(): Promise<void> {
    const length = Math.min(this.base.systemLength, this.base.systemHeld ?? this.base.systemLength);
    if (this.closed || length === this.removalsAt) return;
    this.noteRemovals(await systemRecords(this.base, length), length);
  }

  /**
   * Tell the gate who the log has removed (a removed member, and the devices
   * it had vouched for), with the signed removal each refusal sends. Someone
   * let back in since is tried again on the connections this device has.
   */
  private noteRemovals(records: readonly SystemRecord[], length: number): void {
    this.removalsAt = length;
    const state = membership(records);
    this.stateNow = state;
    const removals = new Map<Did, Removal>();
    for (const [did, r] of state.removals) {
      removals.set(did, {
        cid: r.cid ?? '',
        ...(r.ucan ? { container: new Uint8Array(b4a.from(r.ucan, 'base64')) } : {}),
        ...(typeof r.at === 'number' ? { at: r.at } : {}),
      });
    }
    const known = new Set<string>();
    for (const r of records) if (r.t === 'remove' && r.cid) known.add(r.cid);
    const before = this.revoked.removals();
    const letBack = [...before.keys()].some((did) => !removals.has(did));
    this.revoked.setRemovals(removals, known);
    if (letBack) this.runtime.refreshAuth?.();
  }

  /**
   * A removal a peer sent as its reason for refusing this device: believed
   * only if it is a valid `remove` of this device, or of the member that
   * vouched for it, by someone who reaches that far as this device's log
   * knows. Then this device says it was removed, until its log says otherwise.
   */
  private async judgeRemoval(container: Uint8Array): Promise<void> {
    if (this.closed) return;
    const about: Did[] = [this.did];
    try {
      for (const chain of await readChains(this.membership())) {
        const leaf = chain.at(-1)!;
        // A device a member vouched for holds a powerline from that member.
        if (leaf.subject === null && leaf.issuer !== this.rootDid) about.push(leaf.issuer);
      }
    } catch {
      /* no membership to read: only this device's own removal counts */
    }
    const removal = await removalHolds(container, this.rootDid, about, await systemRecords(this.base));
    if (removal === null) return;
    this.revoked.hear(this.did, { cid: removal.cid, container, ...(removal.at === null ? {} : { at: removal.at }) });
  }

  /**
   * Tell the runtime which devices to look for through a relay: every member
   * and writer the base knows, except removed ones and this device.
   */
  private noteRelayPeers(state: Membership): void {
    if (!this.runtime.setRelayPeers) return;
    const dids = new Set<Did>([...state.members, ...state.writers.keys()]);
    // The devices the index named while this one joined, until the base lists them itself.
    for (const key of answeringOf.get(this.runtime) ?? []) dids.add(didFromPublicKey(key));
    for (const did of state.removed) dids.delete(did);
    dids.delete(this.did);
    const keys: Uint8Array[] = [];
    for (const did of dids) {
      try {
        keys.push(publicKeyFromDid(did));
      } catch {
        /* not a device key */
      }
    }
    this.runtime.setRelayPeers(keys);
  }

  /**
   * Ask to write, once this session, when this device is a member that isn't
   * a writer yet and its admission has reached it (multi-writer plan § 6).
   */
  private askingToWrite = false;
  /** The admin's last word on relays for this workspace, as this device has read it. */
  private relaysAllowed = true;
  /** The only relays the admin allows for this workspace, when it named some. */
  private relaysOnly: RelayDescription[] | null = null;
  private askToWriteInBackground(): void {
    if (this.closed || this.askedToWrite || this.base.writable) return;
    // Asked again while asking: what changed meanwhile (a grant delivered) is looked at once this one is done.
    if (this.askingToWrite) {
      this.askAgain = true;
      return;
    }
    this.askingToWrite = true;
    this.askAgain = false;
    this.mayJoin()
      .then(async (may) => (may || (await this.takeUpDeliveredGrant())) && (await this.asDevice()))
      .then((signer) => (signer ? askToWrite(this.base, signer, this.rootDid, this.blobLog?.key, this.values?.own.key) : false))
      .then((asked) => {
        if (asked) this.askedToWrite = true;
      })
      .catch((e: unknown) => {
        // eslint-disable-next-line no-console
        console.warn(`[workspace] could not ask to write: ${e instanceof Error ? e.message : String(e)}`);
      })
      .finally(() => {
        this.askingToWrite = false;
        if (this.askAgain) this.askToWriteInBackground();
      });
  }
  private askAgain = false;

  private setAnnounce(state: AnnounceState): void {
    if (this.closed) return;
    this.announceState = state;
    this.emitStatus();
  }

  /** When this device last met each other one. */
  private readonly met: LastMet;

  private emitStatus(): void {
    const status = this.status();
    if (!this.closed) this.met.connected(status.peerKeys.map((key) => didFromPublicKey(b4a.from(key, 'hex'))));
    for (const cb of this.statusListeners) cb(status);
  }

  /** Peers, announce and writability, as they are now. */
  status(): WorkspaceStatus {
    const revoked = this.revoked.of(this.did);
    return {
      peers: this.runtime.peerCount?.() ?? 0,
      peerKeys: this.runtime.peerKeys?.() ?? [],
      peerRoutes: this.runtime.peerRoutes?.() ?? {},
      peerRelays: this.runtime.peerRelays?.() ?? {},
      relays: !this.relaysAllowed ? 'direct-only' : this.relaysOnly ? 'listed' : 'allowed',
      ...(this.relaysOnly ? { relayList: this.relaysOnly } : {}),
      announce: this.announceState,
      ...(this.runtime.hasNetwork?.() === false ? { online: false as const } : {}),
      ...this.unsharedBlocks(),
      ...(this.values !== null && this.values.missing > 0 ? { missingValues: this.values.missing } : {}),
      writable: this.writable,
      ...(this.ownRole === undefined ? {} : { role: this.ownRole }),
      ...this.refused(revoked?.at),
    };
  }

  /** When this device's access ended: its revocation's time, else its removal's. */
  private accessRevoked(revokedAt: number | undefined): { accessRevokedAt?: number } {
    const at = revokedAt ?? this.revoked.removedAt(this.did);
    return at === undefined ? {} : { accessRevokedAt: at * 1000 };
  }

  /** What a device that isn't let in can say: its access ended, or else only that everyone it reached refused it. */
  private refused(revokedAt: number | undefined): Pick<WorkspaceStatus, 'accessRevokedAt' | 'refusedAt'> {
    const ended = this.accessRevoked(revokedAt);
    const since = this.runtime.refusedSince?.() ?? null;
    return ended.accessRevokedAt !== undefined || since === null ? ended : { refusedAt: since };
  }

  private unsharedBlocks(): { unshared?: number } {
    const own = this.base.unshared;
    if (own === undefined) return {};
    return { unshared: own + (this.blobLog?.writable ? (this.blobLog.unshared ?? 0) : 0) + (this.values?.own.unshared ?? 0) };
  }

  /** Hear when `status()` changes. Returns an unsubscribe. */
  onStatus(cb: (status: WorkspaceStatus) => void): () => void {
    this.statusListeners.add(cb);
    return () => {
      this.statusListeners.delete(cb);
    };
  }

  /**
   * True if this device manages the workspace: it holds the root key, or an
   * Admin's or Manager's delegation (`/workspace`, `/workspace/manage`).
   */
  get isAdmin(): boolean {
    return this.root !== null || this.manages;
  }

  /** Whether this device's delegations let it manage members and settings: read once its membership is known. */
  private manages = false;
  private devicePrincipalHeld: Promise<Principal> | null = null;

  private devicePrincipal(): Promise<Principal> {
    return (this.devicePrincipalHeld ??= principalFromSeed(this.identitySecretKey.subarray(0, 32)));
  }

  /** This device signing as itself, with its delegations from the root: a writer's join, whose device it is. */
  private async asDevice(): Promise<Signer> {
    return { principal: await this.devicePrincipal(), membership: this.membership() };
  }

  /** Whoever signs what a manager records: the root key on its own authority, else this device's delegations. */
  private async asManager(): Promise<Signer> {
    if (this.root) return { principal: this.root, membership: null };
    if (!this.manages) await this.learnRole();
    if (!this.manages) throw new Error('only the Owner, an Admin or a Manager of this workspace can do that');
    return this.asDevice();
  }

  /** Whether this device's delegations cover joining as a writer. */
  private async mayJoin(): Promise<boolean> {
    try {
      return chainFor(await readChains(this.membership()), JOIN) !== undefined;
    } catch {
      return false;
    }
  }

  /** Read whether this device's delegations let it manage. */
  private async learnRole(): Promise<void> {
    try {
      const chains = await readChains(this.membership());
      this.manages = chainFor(chains, MEMBERS_ADD) !== undefined;
    } catch {
      this.manages = false;
    }
  }

  /**
   * True if this device can append to the workspace's data log. In v1 that is
   * the store that created it; a device that was invited reads.
   */
  get writable(): boolean {
    return this.dataLog.writable;
  }

  // -------------------------------------------------------------------------
  // Create
  // -------------------------------------------------------------------------

  static async create(opts: WorkspaceCreateOptions): Promise<Workspace> {
    const rootSeed = opts.rootSeed ?? randomSeed();
    // The creator's peer identity, which is NOT the workspace's root identity.
    // Defaults to the root seed so existing callers and tests are unchanged.
    const identitySeed = opts.identitySeed ?? rootSeed;
    const selfDid = didFromSeed(identitySeed);
    const root = await principalFromSeed(rootSeed);
    const rootKeyPair = keyPairFromSeed(rootSeed);
    const rootSecretKey = rootKeyPair.secretKey; // 64-byte sodium form
    const rootDid = root.did();
    const workspaceId = workspaceIdForRoot(rootDid);
    const resource = `workspace://v1/${workspaceId}`;

    // The workspace base key. The creator (admin) holds it; members receive
    // it via a sealed envelope.
    const k0 = randomBytes32();

    // The creator's own envelope. Built up front because the auth gate needs
    // the membership proof at runtime-construction time, and KEPT because
    // `open` recovers K0_org from exactly this envelope.
    //
    // It used to be built here, have its `.ucan` taken, and be discarded — so
    // the folder was written with no envelopes at all and the creator could
    // never reopen their own workspace. The creator's peer identity IS the
    // root identity in v1, but being root is not what `open` checks: it looks
    // for an envelope addressed to the opening DID, exactly as it does for
    // anyone else.
    //
    // Addressed to the CREATOR'S DEVICE, not to the root. Root issuing a
    // capability to a device is precisely the delegation `identity-recovery.md`
    // describes ("root → device, scoped + expiring"), and it is what lets the
    // two identities differ at all: `open` looks for an envelope addressed to
    // the opening device, so addressing it to the root only worked while the
    // two seeds were the same value (#317).
    const selfEnvelope = await createEnvelope(
      { did: selfDid, resource, key: k0 },
      root,
    );
    const localProof = selfEnvelope.ucan;
    // What an admitted peer is sent: set once the manifest exists, below.
    let welcome: Uint8Array | null = null;
    // Access requests: off until `setRequestsEnabled(true)`. The closure the
    // gate reads and the object the constructor hands to `RequestInbox` are
    // the SAME object, so toggling it here is visible there with no wiring.
    const { invites, members, records } = await adminStores(opts.storage, workspaceId);

    const requestHolder: RequestHolder = { on: false, inbox: null, logInvites: [] };

    // Who the root has said is no longer a member. The gate closure below
    // reads this object, and the workspace fills it from the key delivery log
    // — the same shape `requestHolder` uses, and for the same reason: the
    // runtime must exist before the workspace that knows the answer does.
    const revoked = new RevokedMembers();

    const runtime = await opts.createRuntime({
      // No folder-based default: RocksDB must never live inside the
      // workspace folder (ADR 0003). Unset falls through to the runtime's
      // own default, a private temp directory.
      storage: opts.storage,
      // The device's identity on the swarm — the root keypair is the
      // workspace's identity and is not a peer.
      identitySeed,
      // Names this workspace's membership exchange on a connection the device
      // may be sharing with other workspaces (#525).
      scope: workspaceId,
      ...(opts.bootstrap ? { bootstrap: opts.bootstrap } : {}),
      ...(opts.relays?.length ? { relay: { urls: opts.relays, ...(opts.relaySocket ? { socket: opts.relaySocket } : {}) } } : {}),
      auth: {
        localProof,
        ...membershipGate({ rootDid, revoked, identitySeed, membership: () => localProof }),
        // The manifest and attestation, for a peer that joined from a link.
        welcome: () => welcome,
        requests: requestDoor(requestHolder, invites),
      },
    });

    // Well-known logs: a primary data log, the live key delivery log, and a
    // separate log for binary content. Blobs are kept out of the data log
    // because `entries()` reads that log in full on every change — see
    // ./blobs.ts.
    // The base: this device is its first writer and only indexer, and its key
    // is the base's key (multi-writer plan § 6, finding 2).
    if (!runtime.createBase) throw new Error('this runtime has no multi-writer bases');
    let baseKey = '';
    const base = await runtime.createBase({ encryptionKey: k0, apply: workspaceApply(() => baseKey, rootDid) });
    baseKey = base.key;
    const keyDeliveryLog = await runtime.createLog();
    const rawBlobLog = await runtime.createLog();
    const values = await openValues(runtime, base, opts.folder, k0, rootDid);
    // Read who has been revoked before this workspace can answer for itself.
    // Awaited rather than left running: an admin's own device should know who
    // it removed before it will say whether a peer is a member.
    await revoked.follow(keyDeliveryLog, rootDid);

    // Persist the bundle (manifest + attestation + log keys) to the folder.
    const bundle = await createBundle({
      root,
      rootSecretKey,
      recipients: [],
      logs: {
        // Format 3: the base's key, not a single writer's log.
        data: base.key,
        keyDelivery: keyDeliveryLog.key,
        blobs: rawBlobLog.key,
        ...(values === null ? {} : { values: values.own.key }),
      },
    });
    // Same push `invite` uses — the creator is a member of their own
    // workspace, and is recorded the same way every other member is.
    bundle.envelopes.push(selfEnvelope);
    await writeBundleFolder(bundle, opts.folder);
    welcome = encodeWelcome({ manifest: bundle.manifest, attestation: bundle.attestation });

    const announced = announceInBackground(runtime, bundle.manifest.topicId);

    const ws = new Workspace({
      runtime,
      announced,
      id: workspaceId,
      did: selfDid,
      rootDid,
      k0,
      resource,
      folder: opts.folder,
      storage: opts.storage,
      base,
      identitySecretKey: keyPairFromSeed(identitySeed).secretKey,
      keyDeliveryLog,
      blobLog: encryptedLog(rawBlobLog, k0),
      manifestBlobKey: rawBlobLog.key,
      values,
      root,
      rootKeyPair,
      requestHolder,
      revoked,
      membership: () => localProof,
      invites,
      members,
      records,
    });
    // Materialise the (empty) transport dirs now: a created folder has the
    // full on-disk shape from its first second, not only after a first flush.
    await ws.ensureRootKey();
    await ws.flushStore();
    await ws.resumeAnsweringInvites();
    return ws;
  }

  // -------------------------------------------------------------------------
  // Open
  // -------------------------------------------------------------------------

  static async open(opts: WorkspaceOpenOptions): Promise<Workspace> {
    const bundle = await readBundleFolder(opts.folder);
    const manifest: Manifest = bundle.manifest;
    // Before a runtime is made or anything is applied: this version's `apply`
    // must not meet the log of a workspace made for another's.
    if (!manifest.logs || (manifest.formatVersion < FORMAT_VERSION && opts.earlier !== true)) {
      throw new Error(UNREADABLE_FORMAT);
    }

    const selfDid = didFromSeed(opts.identitySeed);
    // Every grant this device holds here starts as no container does. Bytes
    // cut short or empty are damage, not another format.
    const own = bundle.envelopes.filter((e) => e.recipient === selfDid);
    if (own.length > 0 && own.every((e) => e.ucan.length > 0 && !isContainer(e.ucan))) {
      throw new Error(UNREADABLE_FORMAT);
    }
    const selfSecretKey = keyPairFromSeed(opts.identitySeed).secretKey;

    // Consume the bundle: verify attestation, find our envelope, recover K0_org.
    const consumed = await consumeBundle(bundle, selfDid, selfSecretKey);
    if (!consumed.mine) {
      throw new Error(
        `no envelope addressed to ${selfDid} in this workspace — ask an admin to invite you`,
      );
    }
    const k0 = consumed.mine.key;
    const rootDid = consumed.rootDid;
    const workspaceId = consumed.workspaceId;
    const resource = consumed.mine.resource;

    // The root key, when this device holds it. Checked before anything is
    // opened against the root DID the bundle's attestation verified, which is
    // also the workspace's id.
    let root: Awaited<ReturnType<typeof principalFromSeed>> | null = null;
    if (opts.rootSeed !== undefined) {
      const candidate = await principalFromSeed(opts.rootSeed);
      if (candidate.did() !== rootDid) {
        throw new Error(`the root seed given does not belong to workspace ${workspaceId}`);
      }
      root = candidate;
    }
    const rootKeyPair = root === null ? null : keyPairFromSeed(opts.rootSeed!);

    // Our membership proof is the UCAN from our newest envelope: a device let
    // back in after a revocation holds a fresh delegation, and its old ones
    // stay revoked for good.
    const myEnvelope = [...bundle.envelopes].reverse().find((e) => e.recipient === selfDid)!;
    let localProof = myEnvelope.ucan;
    // What an admitted peer is sent: this folder's manifest and attestation,
    // which consumeBundle has just verified.
    const welcome = encodeWelcome({ manifest, attestation: bundle.attestation });
    // Access requests and invites: answered by the Owner's device, an Admin's
    // or a Manager's (`setRequestsEnabled` and `createInvite` check which).
    const { invites, members, records } = await adminStores(opts.storage, workspaceId);

    const requestHolder: RequestHolder = { on: false, inbox: null, logInvites: [] };

    // Who the root has said is no longer a member. The gate closure below
    // reads this object, and the workspace fills it from the key delivery log
    // — the same shape `requestHolder` uses, and for the same reason: the
    // runtime must exist before the workspace that knows the answer does.
    const revoked = new RevokedMembers();

    const runtime = await opts.createRuntime({
      // No folder-based default: RocksDB must never live inside the
      // workspace folder (ADR 0003). Unset falls through to the runtime's
      // own default, a private temp directory.
      storage: opts.storage,
      identitySeed: opts.identitySeed,
      scope: manifest.workspaceId,
      ...(opts.bootstrap ? { bootstrap: opts.bootstrap } : {}),
      ...(opts.relays?.length ? { relay: { urls: opts.relays, ...(opts.relaySocket ? { socket: opts.relaySocket } : {}) } } : {}),
      auth: {
        get localProof() {
          return localProof;
        },
        ...membershipGate({ rootDid, revoked, identitySeed: opts.identitySeed, membership: () => localProof }),
        // The manifest and attestation, for a peer that joined from a link.
        welcome: () => welcome,
        // Every member's device has the door; only the Owner's, an Admin's or
        // a Manager's ever opens it (`setRequestsEnabled`, `createInvite`).
        requests: requestDoor(requestHolder, invites),
      },
    });

    // Who let it in, until the DHT or the log says who else there is.
    const met = await loadAdminState<string>(adminStatePathFor(opts.storage, 'met', workspaceId));
    if (met.length > 0) answeringOf.set(runtime, met.map((key) => b4a.from(key, 'hex')));

    // Hydrate the working store from the folder's transport form FIRST —
    // this is what makes a plain-copied folder open on a device that has
    // never met the writer (invariant 5). Tolerant per log: a folder with no
    // store, or a torn tail, hydrates what it can; replication heals the
    // rest.
    // Every log the folder carries: the base's writers' input cores (which
    // rebuild its view, multi-writer plan § 6 finding 5), the key delivery
    // log and the blob logs.
    await hydrateAll(runtime, opts.folder);

    const opened = await openWorkspaceLogs(runtime, manifest, k0, root !== null, opts.identitySeed, opts.folder);
    const keyDeliveryLog = opened.keyDeliveryLog;
    await revoked.follow(keyDeliveryLog, rootDid);

    // The topic the manifest names, which consumeBundle checked the root signed.
    const announced = announceInBackground(runtime, manifest.topicId);

    const ws = new Workspace({
      runtime,
      announced,
      id: workspaceId,
      did: selfDid,
      rootDid,
      k0,
      resource,
      folder: opts.folder,
      storage: opts.storage,
      ...opened,
      root,
      rootKeyPair,
      requestHolder,
      revoked,
      membership: () => localProof,
      present: (ucan) => {
        localProof = ucan;
      },
      invites,
      members,
      records,
    });
    // Whether it manages, before anyone asks `isAdmin`.
    await ws.learnRole();
    // Not awaited: joining the request topic waits for the DHT announce
    // (40 s on cellular, as above), and opening a workspace is local.
    ws.resumeAnsweringInvitesInBackground();
    await ws.ensureRootKey();
    // Revoked and since let back in: the fresh grant is where join-by-link finds
    // one, on the DHT, since a connection is what the old one can no longer make.
    // Looked for when this device knows its grant is revoked: on opening, from
    // the log, or later, when a peer that refuses it says why — a device cut
    // off as it was revoked never holds the revocation's block at all.
    let renewing = false;
    const renewIfRevoked = async () => {
      if (renewing || root !== null || ws.closing.signal.aborted) return;
      if (!(await readChains(localProof)).some((chain) => chain.some((d) => revoked.isRevoked(d.cid)))) return;
      if (renewing) return;
      renewing = true;
      void renewGrant({ runtime, rootDid, selfDid, resource, secretKey: selfSecretKeyOf(opts.identitySeed), folder: opts.folder, revoked, signal: ws.closing.signal })
        .then((ucan) => {
          localProof = ucan;
          runtime.refreshAuth?.();
        })
        .catch((error: unknown) => {
          // eslint-disable-next-line no-console
          if (!ws.closing.signal.aborted) console.warn(`[workspace] no new grant found after a revocation: ${error instanceof Error ? error.message : String(error)}`);
        })
        .finally(() => {
          renewing = false;
        });
    };
    await renewIfRevoked();
    const stopRenewing = revoked.onChange(() => void renewIfRevoked().catch(() => {}));
    ws.closing.signal.addEventListener('abort', stopRenewing, { once: true });

    return ws;
  }

  // -------------------------------------------------------------------------
  // Join
  // -------------------------------------------------------------------------

  /**
   * Join a workspace from its link alone (docs/permissions/join-by-link.md, Decide 2).
   *
   * 1. Find this device's grant on the DHT: the index under the link's root
   *    key, then the grant it lists for this device.
   * 2. Open the grant, which checks its UCAN against that root and unwraps the
   *    workspace key.
   * 3. Join the workspace's topic and present the grant's UCAN at members'
   *    gates. The member that admits this device sends the manifest and
   *    attestation, checked against the root before a field is trusted.
   * 4. Write `.workspace/` into `folder` and open the workspace as a member.
   *
   * Throws NO_ACCESS when the workspace lists no grant for this device,
   * NOT_FOUND when nothing for it is on the network, and NO_MEMBER_ONLINE
   * when no member lets this device in before the timeout.
   */
  static async join(opts: WorkspaceJoinOptions): Promise<Workspace> {
    const rootDid = rootDidFromLink(opts.link);
    const workspaceId = workspaceIdForRoot(rootDid);
    const resource = `workspace://v1/${workspaceId}`;
    const selfDid = didFromSeed(opts.identitySeed);
    const selfSecretKey = keyPairFromSeed(opts.identitySeed).secretKey;
    const deadline = Date.now() + (opts.timeoutMs ?? 60_000);
    const { signal } = opts;
    const progress = (stage: JoinStage) => opts.onProgress?.(stage);
    throwIfCancelled(signal);

    if (await isDirectory(`${opts.folder}/.workspace`)) {
      throw new Error(`${opts.folder} already holds a workspace`);
    }

    // The proof is this device's grant, found below, before the topic is
    // joined: no connection exists to be shown the empty one. A runtime reads
    // `localProof` when a connection opens.
    let proof: Uint8Array = new Uint8Array(0);
    let welcomed: Welcome | null = null;
    /** Set when the workspace this device is let into was made by a later version. */
    let madeLater: Error | null = null;
    let welcome: Uint8Array | null = null;
    // Who the root has said is no longer a member. The gate closure below
    // reads this object, and the workspace fills it from the key delivery log
    // — the same shape `requestHolder` uses, and for the same reason: the
    // runtime must exist before the workspace that knows the answer does.
    const revoked = new RevokedMembers();
    // Kept where `open` reads them: a device that joins as an Admin or a
    // Manager makes invites and admits members, and answers for them after a restart.
    const { invites, members, records, rememberMet } = await adminStores(opts.storage, workspaceId);
    const requestHolder: RequestHolder = { on: false, inbox: null, logInvites: [] };

    const runtime = await opts.createRuntime({
      storage: opts.storage,
      identitySeed: opts.identitySeed,
      scope: workspaceId,
      ...(opts.bootstrap ? { bootstrap: opts.bootstrap } : {}),
      ...(opts.relays?.length ? { relay: { urls: opts.relays, ...(opts.relaySocket ? { socket: opts.relaySocket } : {}) } } : {}),
      auth: {
        get localProof() {
          return proof;
        },
        ...membershipGate({ rootDid, revoked, identitySeed: opts.identitySeed, membership: () => proof }),
        welcome: () => welcome,
        onWelcome: (from, bytes) => {
          if (welcomed !== null) return;
          try {
            welcomed = decodeWelcome(bytes, rootDid);
            rememberMet(runtime, from);
          } catch (e) {
            if (e instanceof Error && e.message === MADE_LATER) madeLater = e;
            // eslint-disable-next-line no-console
            console.warn(`[workspace] refused a welcome: ${e instanceof Error ? e.message : String(e)}`);
          }
        },
        // Shut until this device, joined, makes an invite or takes requests.
        requests: requestDoor(requestHolder, invites),
      },
    });

    const stopAnswering = followAnswering(runtime, rootDid);
    try {
      progress('finding-grant');
      const envelope = opts.grant
        ? deserialiseEnvelope(opts.grant)
        : await findOwnGrant(runtime, rootDid, selfDid, resource, deadline, signal);
      const consumed = await consumeEnvelope(envelope, selfDid, selfSecretKey, rootDid);
      proof = envelope.ucan;
      // The runtime may already be connected to the members it is about to ask
      // to be let in: until now it had nothing to present.
      runtime.refreshAuth?.();

      progress('connecting');
      await cancellable(runtime.joinTopic(topicIdForRoot(rootDid)), signal);
      const connectedAt = Date.now();
      const memberDeadline =
        opts.waitForMemberMs === null
          ? Infinity
          : opts.waitForMemberMs === undefined
            ? deadline
            : connectedAt + opts.waitForMemberMs;
      let waiting = false;
      let lookedAgainAt = Date.now();
      while (welcomed === null) {
        throwIfCancelled(signal);
        if (madeLater !== null) throw madeLater as Error;
        if (Date.now() > memberDeadline) throw new Error(NO_MEMBER_ONLINE);
        if (!waiting && Date.now() - connectedAt > WAITING_AFTER_MS) {
          waiting = true;
          progress('waiting-for-member');
        }
        // Look again rather than wait on one lookup. A lookup that finds
        // nobody is not proof that nobody is there, and three joins in a row
        // failed this way while the other device was serving throughout (#505).
        if (Date.now() - lookedAgainAt > DISCOVERY_REFRESH_MS) {
          lookedAgainAt = Date.now();
          void runtime.refreshDiscovery?.();
        }
        await sleep(200, signal);
      }
      throwIfCancelled(signal);
      progress('opening');
      const { manifest, attestation } = welcomed as Welcome;
      if (!manifest.logs) throw new Error('the workspace this device was welcomed into names no logs');
      if (manifest.formatVersion < FORMAT_VERSION) throw new Error(MADE_EARLIER);
      // From now on this device welcomes others as any member does.
      welcome = encodeWelcome({ manifest, attestation });

      await writeBundleFolder({ manifest, attestation, envelopes: [envelope] }, opts.folder);

      const opened = await openWorkspaceLogs(runtime, manifest, consumed.key, false, opts.identitySeed, opts.folder);
      await revoked.follow(opened.keyDeliveryLog, rootDid);

      const ws = new Workspace({
        runtime,
        // Joined above, before the welcome could arrive.
        announced: Promise.resolve(),
        id: workspaceId,
        did: selfDid,
        rootDid,
        k0: consumed.key,
        resource,
        folder: opts.folder,
        storage: opts.storage,
        ...opened,
        root: null,
        rootKeyPair: null,
        requestHolder,
        revoked,
        membership: () => proof,
        present: (ucan) => {
          proof = ucan;
        },
        invites,
        members,
        records,
      });
      // Whether it manages, before anyone asks `isAdmin`.
      await ws.learnRole();
      stopAnswering();
      return ws;
    } catch (e) {
      stopAnswering();
      await runtime.close().catch(() => {});
      throw e;
    }
  }

  // -------------------------------------------------------------------------
  // Ask to join
  // -------------------------------------------------------------------------

  /**
   * Ask to join a workspace that has not shared its link with this device
   * (docs/permissions/join-by-link.md § Requesting access).
   *
   * Where `join` presents a proof it already has, this device has none: it
   * finds an admin on the workspace's REQUEST topic (a device with
   * `setRequestsEnabled(true)`), exchanges the commit-then-reveal nonces that
   * make the six-digit code safe, and waits to be accepted. Once accepted it
   * has exactly what `join` starts with — an envelope — and finishes exactly
   * as `join` does: present the proof, wait for the welcome, materialise.
   */
  static async askToJoin(opts: WorkspaceAskOptions): Promise<Workspace> {
    const rootDid = rootDidFromLink(opts.link);
    const workspaceId = workspaceIdForRoot(rootDid);
    const resource = `workspace://v1/${workspaceId}`;
    const selfDid = didFromSeed(opts.identitySeed);
    const selfSecretKey = keyPairFromSeed(opts.identitySeed).secretKey;
    const deadline = Date.now() + (opts.timeoutMs ?? REQUEST_EXPIRY_MS);
    const { signal } = opts;
    const stage = (s: AskStage) => opts.onStage?.(s);
    throwIfCancelled(signal);

    // A folder made by Export Folder… is this workspace's identity and nothing
    // else — sent so whoever receives it can ask to join INTO it. Anything
    // more, or another workspace's, is still refused.
    if (
      (await isDirectory(`${opts.folder}/.workspace`)) &&
      !(await holdsOnlyIdentityOf(opts.folder, workspaceId)) &&
      !(opts.again === true && (await holdsWorkspace(opts.folder, workspaceId)))
    ) {
      throw new Error(`${opts.folder} already holds a workspace`);
    }

    // Nothing to present until an admin accepts; found below, exactly as
    // `join`'s own comment explains for its own `proof`.
    let proof: Uint8Array = new Uint8Array(0);
    let welcomed: Welcome | null = null;
    /** Set when the workspace this device is let into was made by a later version. */
    let madeLater: Error | null = null;
    let welcome: Uint8Array | null = null;
    let grantEnvelope: Envelope | null = null;
    // Read by the auth getter below on every new connection: true while this
    // device is still looking for an admin, false once one has accepted, so a
    // later connection (made to actually join) presents `proof` instead of
    // opening a second request.
    let askActive = true;
    let askStarted = false;
    /** Set when an invite was presented and not honoured. Ends the wait. */
    let refusal: ClaimRefusal | null = null;
    // An admin that never minted this invite answers `unknown`: any admin
    // taking requests to join answers every claim, and only the one that
    // made the invite knows it. So `unknown` is one admin's answer, not the
    // workspace's; the claim keeps going to the others, and is said to be
    // unknown only if no admin has granted it within UNKNOWN_INVITE_GRACE_MS
    // of the first such answer, or by the deadline.
    let heardUnknownAt: number | null = null;

    // Who the root has said is no longer a member. The gate closure below
    // reads this object, and the workspace fills it from the key delivery log
    // — the same shape `requestHolder` uses, and for the same reason: the
    // runtime must exist before the workspace that knows the answer does.
    const revoked = new RevokedMembers();
    // Kept where `open` reads them: a device that joins as an Admin or a
    // Manager makes invites and admits members, and answers for them after a restart.
    const { invites, members, records, rememberMet } = await adminStores(opts.storage, workspaceId);
    const requestHolder: RequestHolder = { on: false, inbox: null, logInvites: [] };
    const door = requestDoor(requestHolder, invites);

    const runtime = await opts.createRuntime({
      storage: opts.storage,
      identitySeed: opts.identitySeed,
      // Names this workspace's membership exchange on a connection the device
      // may be sharing with other workspaces (#525) — the same reason `join`
      // passes it. Without it this device opens the unnamed channel while the
      // admin, created with a scope, opens the named one, and the two never
      // complete a membership exchange over the connection they do make.
      scope: workspaceId,
      ...(opts.bootstrap ? { bootstrap: opts.bootstrap } : {}),
      ...(opts.relays?.length ? { relay: { urls: opts.relays, ...(opts.relaySocket ? { socket: opts.relaySocket } : {}) } } : {}),
      auth: {
        get localProof() {
          return proof;
        },
        ...membershipGate({ rootDid, revoked, identitySeed: opts.identitySeed, membership: () => proof }),
        welcome: () => welcome,
        onWelcome: (from, bytes) => {
          if (welcomed !== null) return;
          try {
            welcomed = decodeWelcome(bytes, rootDid);
            rememberMet(runtime, from);
          } catch (e) {
            if (e instanceof Error && e.message === MADE_LATER) madeLater = e;
            // eslint-disable-next-line no-console
            console.warn(`[workspace] refused a welcome: ${e instanceof Error ? e.message : String(e)}`);
          }
        },
        // A getter, not a fixed object: once `askActive` goes false a new
        // connection presents its proof instead, which is what makes joining
        // the main topic after acceptance an ordinary join rather than a
        // second request.
        get requests() {
          // Joined, this device answers as any member's does.
          if (!askActive) return door;
          return {
            ask: true,
            onChannel: (channel: RequestChannel) => {
              if (opts.invite !== undefined) {
                // A claim goes to every admin that opens a channel, at once:
                // only the admin that made the invite can grant it, and the
                // first to answer may be another, which knows nothing of it.
                if (grantEnvelope !== null || refusal !== null) {
                  channel.close();
                  return;
                }
                // An invite answers itself, so there is no code and no wait
                // for a person: a grant, or a refusal that says which no it
                // is.
                const invite = opts.invite;
                new Claim({
                  channel,
                  name: opts.name,
                  invitation: () => claimInvitation(invite, selfDid, rootDid),
                  // A link holds the seed alone (workspace-protocol#197): until the DHT or a device gives the chain,
                  // prove the key to the device answering, and it sends the chain back.
                  chainAsk: () => {
                    if (invite.chain !== undefined) return null;
                    const pair = keyPairFromSeed(invite.seed);
                    return { key: pair.publicKey, signature: sign(chainAskMessage(selfDid), pair.secretKey) };
                  },
                  onChain: (chain) => {
                    invite.chain ??= chain;
                  },
                  callbacks: {
                    onGrant: (grant) => {
                      if (grantEnvelope !== null) return;
                      grantEnvelope = { recipient: selfDid, resource, ucan: grant.ucan, wrappedKey: grant.wrappedKey };
                    },
                    onRefused: (reason) => {
                      if (reason === 'unknown') heardUnknownAt ??= Date.now();
                      else refusal = reason;
                    },
                    onClosed: () => {},
                  },
                });
                return;
              }
              // One admin's answer is all that matters. Any other channel
              // that reaches us while the first is in flight, or has already
              // won, is closed rather than started.
              if (askStarted) {
                channel.close();
                return;
              }
              askStarted = true;
              const nonce = b4a.alloc(32);
              sodium.randombytes_buf(nonce);
              new Ask({
                channel,
                name: opts.name,
                nonce,
                rootDid,
                selfDid,
                callbacks: {
                  onStage: stage,
                  onCode: (code) => opts.onCode?.(code),
                  onGrant: (grant) => {
                    grantEnvelope = { recipient: selfDid, resource, ucan: grant.ucan, wrappedKey: grant.wrappedKey };
                  },
                  // Declined, ignored, or just dropped — the wire does not
                  // say which. Either way this admin is done with this
                  // request; allow a fresh connection (the same admin
                  // reconnecting, or a different one) to start a new one
                  // rather than being permanently blocked by `askStarted`.
                  onClosed: () => {
                    askStarted = false;
                  },
                },
              });
            },
          };
        },
      },
    });

    const stopAnswering = followAnswering(runtime, rootDid);
    // An invite link holds its seed alone (workspace-protocol#197). A device that answers gives the chain;
    // when none has within a few seconds, it is looked up on the DHT too, so the invite can be read while
    // waiting. Not at once: a lookup beside finding a device to answer slowed joining (about 0.4 s on a
    // local testnet), and nothing waits on it.
    const invite = opts.invite;
    if (invite !== undefined) runtime.setRelayMeetings?.([{ key: inviteMeetKey(keyPairFromSeed(invite.seed).publicKey), role: 'reach' }]);
    const lookUpLater =
      invite !== undefined && invite.chain === undefined
        ? setTimeout(() => {
            if (invite.chain === undefined && grantEnvelope === null) void lookUpInviteChain(runtime, invite);
          }, INVITE_CHAIN_LOOKUP_AFTER_MS)
        : null;
    (lookUpLater as { unref?: () => void } | null)?.unref?.();
    try {
      stage('finding-admin');
      const requestTopic = requestTopicForRoot(rootDid);
      // Looked up without announcing: an asking device is not itself
      // something to be found by another asker (docs/permissions/join-by-link.md §
      // Requests and the gate).
      await cancellable(runtime.joinTopic(requestTopic, { announce: false }), signal);

      let lookedForAdminAt = Date.now();
      const waitStarted = Date.now();
      let saidWaiting = false;
      while (grantEnvelope === null) {
        throwIfCancelled(signal);
        if (refusal !== null) throw new Error(INVITE_REFUSED[refusal]);
        if (heardUnknownAt !== null && Date.now() > heardUnknownAt + UNKNOWN_INVITE_GRACE_MS) {
          throw new Error(INVITE_REFUSED.unknown);
        }
        if (Date.now() > deadline) {
          throw new Error(opts.invite === undefined ? NO_ADMIN_ONLINE : NO_ADMIN_FOR_INVITE);
        }
        // A claim that has not met an admin yet is WAITING, and should say so.
        // An invite lasts a week, so the admin being offline is the ordinary
        // case, and a screen still saying "presenting the invite" minutes
        // later reads as stuck. Claims only: an ask hears `waiting-for-admin`
        // from `Ask` once an admin's channel opens, where it means a person
        // is looking at the request — a different thing, not to be conflated.
        if (opts.invite !== undefined && !saidWaiting && Date.now() - waitStarted > WAITING_AFTER_MS) {
          saidWaiting = true;
          stage('waiting-for-admin');
        }
        // Look again rather than rest on the lookup that opened this wait.
        // Nobody being there when the wait STARTED is the ordinary case, not
        // the failing one: an invite lasts a week, so the admin is usually
        // offline when someone opens the link and comes back later. Without
        // this, a device that arrives a minute after the lookup is never
        // noticed and the wait times out beside it — the same mistake `join`
        // made against the main topic (#505), one topic over.
        if (Date.now() - lookedForAdminAt > DISCOVERY_REFRESH_MS) {
          lookedForAdminAt = Date.now();
          void runtime.refreshDiscovery?.();
        }
        await sleep(200, signal);
      }
      askActive = false;
      await runtime.leaveTopic(requestTopic).catch(() => {});

      const envelope: Envelope = grantEnvelope;
      const consumed = await consumeEnvelope(envelope, selfDid, selfSecretKey, rootDid);
      proof = envelope.ucan;
      // A connection another workspace here keeps open is asked again; the one that brought the grant has ended.
      runtime.refreshAuth?.();

      // From here it is exactly `join`'s tail: the connection that carried
      // the grant is already gone (the admin ends it on accepting), so this
      // is a fresh connection to a member, gated on the proof just unwrapped.
      await cancellable(runtime.joinTopic(topicIdForRoot(rootDid)), signal);
      const connectedAt = Date.now();
      const memberDeadline = connectedAt + (opts.timeoutMs ?? 60_000);
      let lookedAgainAt = Date.now();
      while (welcomed === null) {
        throwIfCancelled(signal);
        if (madeLater !== null) throw madeLater as Error;
        if (Date.now() > memberDeadline) throw new Error(NO_MEMBER_ONLINE);
        // Look again rather than wait on one lookup, for the same reason
        // `join` does (#505): a lookup that finds nobody is not proof that
        // nobody is there.
        if (Date.now() - lookedAgainAt > DISCOVERY_REFRESH_MS) {
          lookedAgainAt = Date.now();
          void runtime.refreshDiscovery?.();
        }
        await sleep(200, signal);
      }
      const { manifest, attestation } = welcomed as Welcome;
      if (!manifest.logs) throw new Error('the workspace this device was welcomed into names no logs');
      if (manifest.formatVersion < FORMAT_VERSION && opts.earlier !== true) throw new Error(MADE_EARLIER);
      welcome = encodeWelcome({ manifest, attestation });

      await writeBundleFolder({ manifest, attestation, envelopes: [envelope] }, opts.folder);

      // In: from here it meets its members as they are listed.
      runtime.setRelayMeetings?.([]);
      const opened = await openWorkspaceLogs(runtime, manifest, consumed.key, false, opts.identitySeed, opts.folder);
      await revoked.follow(opened.keyDeliveryLog, rootDid);

      if (lookUpLater !== null) clearTimeout(lookUpLater);
      stopAnswering();
      const ws = new Workspace({
        runtime,
        announced: Promise.resolve(),
        id: workspaceId,
        did: selfDid,
        rootDid,
        k0: consumed.key,
        resource,
        folder: opts.folder,
        storage: opts.storage,
        ...opened,
        root: null,
        rootKeyPair: null,
        requestHolder,
        revoked,
        membership: () => proof,
        present: (ucan) => {
          proof = ucan;
        },
        invites,
        members,
        records,
      });
      // Whether it manages, before anyone asks `isAdmin`.
      await ws.learnRole();
      return ws;
    } catch (e) {
      if (lookUpLater !== null) clearTimeout(lookUpLater);
      stopAnswering();
      await runtime.close().catch(() => {});
      throw e;
    }
  }

  // -------------------------------------------------------------------------
  // Membership
  // -------------------------------------------------------------------------

  /** True when this handle holds the root key and its runtime stores DHT records. */
  private publishesGrants(): boolean {
    return (
      this.rootKeyPair !== null &&
      this.runtime.replicates !== false &&
      this.runtime.putRecord !== undefined &&
      this.runtime.putSignedRecord !== undefined
    );
  }

  /**
   * Publish a grant record for each device this workspace has been shared
   * with, and the root-signed index that lists them, so a device holding only
   * the workspace's link finds its own grant (docs/permissions/join-by-link.md, Decide 2).
   *
   * Returns how many grants the index lists: 0 without the root key or DHT
   * records, or when the workspace has been shared with no other device.
   */
  async publishGrants(): Promise<number> {
    if (this.closed || !this.publishesGrants()) return 0;
    const { envelopes } = await readBundleFolder(this.folder);
    const shared = envelopes.filter((e) => e.recipient !== this.did);
    if (shared.length > MAX_GRANTS) {
      // eslint-disable-next-line no-console
      console.warn(
        `[workspace] shared with ${shared.length} devices; a link finds the grants of the first ${MAX_GRANTS}`,
      );
    }
    const entries = [];
    for (const envelope of shared.slice(0, MAX_GRANTS)) {
      const hash = await this.runtime.putRecord!(encodeGrant(envelope, this.rootDid));
      entries.push({ tag: grantTag(this.rootDid, envelope.recipient), hash: b4a.from(hash, 'hex') });
    }
    // Each publish needs a higher sequence number than the last one stored.
    this.grantSeq = Math.max(Date.now(), this.grantSeq + 1);
    // Published even with no grants: it also names the devices answering for
    // the workspace, this one first, which a device joining from a link or an
    // invite meets through a relay when it cannot reach them directly.
    // And the Admins' and Managers' devices, which answer invites and requests too: a joiner meets
    // whichever is online through a relay. Capped so the index stays one DHT record (answeringDevices).
    const answering = answeringDevices(membership(await systemRecords(this.base)), this.rootDid, this.did, MAX_ANSWERING);
    this.answeringPublished = answering.join(' ');
    await this.runtime.putSignedRecord!(this.rootKeyPair!, encodeGrantIndex(entries, answering.map(publicKeyFromDid)), this.grantSeq);
    return entries.length;
  }

  private publishGrantsInBackground(): void {
    this.publishGrants().catch((e: unknown) => {
      // eslint-disable-next-line no-console
      console.warn(`[workspace] could not publish grant records: ${e instanceof Error ? e.message : String(e)}`);
    });
  }

  /**
   * Admit `recipientDid` as `role` (a Collaborator when none is given): the
   * record in the base, and its grant delivered there. From an Admin or a
   * Manager too, up to its own role.
   *
   * Returns the grant (null when this device can't make it, in which case an
   * Admin's or the Owner's device delivers one on sight). A device that is
   * not yet a member can't read the base, so from any device but the
   * Owner's, whose folder and grant records a link finds carry it, the grant
   * reaches the invitee only if the caller hands it over on a channel it has
   * to that device (`Workspace.join`'s `grant`).
   */
  async invite(recipientDid: Did, role?: Role): Promise<Envelope | null> {
    if (this.root) return this.sealAndPersist(recipientDid, { via: 'share' }, role);
    return this.admitAndDeliver(recipientDid, role ?? 'editor');
  }

  /**
   * Change what a member may do, while they are connected or not. A viewer's
   * writes stop being applied from this record on, on every device; an editor's
   * devices ask to write again by themselves. A device a member vouched for
   * follows that member, so only members this device admitted have a role.
   */
  /**
   * Allow or refuse relays for this workspace. Refused, every member's device
   * meets the others only directly, and drops any relayed connection it has
   * for this workspace: some devices may then never connect. Allowed with
   * `only`, devices use those relays alone for it (an organisation's own),
   * never the public ones they list themselves. Admin only.
   */
  async setRelaysAllowed(allow: boolean, only?: RelayDescription[]): Promise<void> {
    const signer = await this.asManager();
    if (!this.base.writable) throw new Error(NOT_YET_A_WRITER);
    if (only !== undefined && (only.length === 0 || only.length > MAX_WORKSPACE_RELAYS)) {
      throw new Error(`a workspace names between 1 and ${MAX_WORKSPACE_RELAYS} relays`);
    }
    await setRelaysAllowed(this.base, signer, this.rootDid, allow, only);
  }

  /**
   * Change what a member may do, while they are connected or not, from the
   * Owner's device or an Admin's or Manager's, up to its own role. A viewer's
   * writes stop being applied from this record on, on every device; an
   * editor's devices ask to write again by themselves. A device a member
   * vouched for follows that member, so only members admitted themselves have
   * a role. The fresh grant the role needs follows the record in the base; one
   * this device can't make (its own grant no longer covers the role) is made
   * by the next Admin's or the Owner's device that sees the member without it.
   */
  async setMemberRole(memberDid: Did, role: Role): Promise<void> {
    const signer = await this.asManager();
    if (memberDid === this.did) throw new Error('a device cannot change its own role');
    await this.base.update();
    const state = membership(await systemRecords(this.base));
    const { members, removed, via } = state;
    if (!members.has(memberDid) || removed.has(memberDid)) throw new Error('that device is not a member of this workspace');
    if (via.has(memberDid)) throw new Error('a linked device has the role of the device it was linked from');
    await this.mayReach(state, memberDid, role);
    // The role is also the command its delegations carry: an editor's cover
    // joining as a writer, a viewer's only reading. The record first, then
    // the grant: the log takes a grant only for the role it gives the member.
    this.delivering.add(memberDid);
    try {
      await setRole(this.base, signer, this.rootDid, memberDid, role);
      if (await this.mints(role)) await this.regrant(memberDid, role);
    } finally {
      this.delivering.delete(memberDid);
    }
  }

  /**
   * How far this device reaches when it manages: the Owner's, else what its
   * delegations give it, never above the role the log gives it (the rule
   * `apply` holds every managing record to).
   */
  private async reach(state: Membership): Promise<number> {
    if (this.root) return reachOf({ issuer: this.rootDid, held: null }, this.rootDid, state);
    try {
      const chain = chainFor(await readChains(this.membership()), MEMBERS_ADD);
      return reachOf({ issuer: this.did, held: chain?.at(-1)?.cmd ?? null, limited: chain?.some((d) => d.policy.length > 0) ?? false }, this.rootDid, state);
    } catch {
      return -1;
    }
  }

  /** Throws unless this device may give `did` the role `role` (or remove it, with none): neither above its own reach. */
  private async mayReach(state: Membership, did: Did, role?: Role): Promise<void> {
    const reach = await this.reach(state);
    if (did === this.rootDid) throw new Error('nobody changes the Owner’s access');
    if (rankNow(state, this.rootDid, did) > reach) throw new Error('that member’s role is above what this device may change');
    if (role !== undefined && RANK[role] > reach) throw new Error(`this device may not give the role ${role}`);
  }

  /** Whether this device can make a grant for `role`: the root makes any, a member only what its own delegations cover. */
  private async mints(role: Role): Promise<boolean> {
    if (this.root) return true;
    try {
      const chains = await readChains(this.membership());
      return ROLE_COMMANDS[role].every((cmd) => chainFor(chains, cmd) !== undefined);
    } catch {
      return false;
    }
  }

  /**
   * Deliver a grant in the base, and on the key delivery log too when this
   * device can write it (the root's, which made it): a member's device from
   * before deliveries moved into the base reads only that log.
   */
  private async deliver(envelope: Envelope): Promise<void> {
    await deliverGrant(this.base, envelope);
    // With the grant, the content key its role opens (#186): the workspace root's, for now every role.
    await this.giveRootKey(envelope.recipient as Did);
  }

  // -------------------------------------------------------------------------
  // Content keys (keys.ts; workspace-protocol#186)
  // -------------------------------------------------------------------------

  /** This device's keyring, and the system view's length it was opened at. */
  private ring: { at: number; ring: Keyring } | null = null;

  /** This device acting on the workspace's access: signing as the root when it holds the root key, else as itself. */
  private async actor(): Promise<Actor> {
    return {
      base: this.base,
      signer: this.root ? { principal: this.root, membership: null } : await this.asDevice(),
      rootDid: this.rootDid,
      selves: this.selves(),
      random: randomBytesOf,
    };
  }

  /** What this device shares a path as: the root, or itself on its own delegations. */
  private async sharer(): Promise<{ issuer: Principal; membership: Uint8Array | null; k0: Uint8Array; resource: string }> {
    return this.root
      ? { issuer: this.root, membership: null, k0: this.k0, resource: this.resource }
      : { issuer: await this.devicePrincipal(), membership: this.membership(), k0: this.k0, resource: this.resource };
  }

  /**
   * Share `path` (a folder ends `/`) with the member `did` at `role` (#186
   * step 3): a grant limited to the path, and the path's key. This device
   * shares only what it holds there, at its role or below.
   */
  async shareWithMember(path: string, did: Did, role: Exclude<Role, 'admin'>): Promise<void> {
    await shareWithMemberIn(await this.actor(), { path, did, role, ...(await this.sharer()) });
    this.ring = null;
  }

  /**
   * Admit `did` to `path` alone, at `role`: a member with no grant on the
   * workspace as a whole and no root key, holding only this path (and what it
   * is given later). Its device opens the workspace with the grant this
   * records, which carries K0.
   */
  async admitToPath(did: Did, path: string, role: Exclude<Role, 'admin'>): Promise<void> {
    await admitMember(this.base, await this.asManager(), this.rootDid, did, role, undefined, { scoped: true, path });
    await this.shareWithMember(path, did, role);
  }

  /** Take `path` back from the member `did` (#186): its grants on exactly that path end, and its key is renewed at the next write there. */
  async unshareWithMember(path: string, did: Did): Promise<void> {
    await unshareWithMemberIn(await this.actor(), { path, did });
    this.ring = null;
  }

  /** Who holds `path`, at what role, and through what: the whole workspace, or a grant on it or a folder above it. */
  async holdersOf(path: string): Promise<PathHolder[]> {
    await this.base.update();
    return holdersOfIn(membership(await systemRecords(this.base)), path);
  }

  /**
   * A shared folder or file moved: its keys and grants follow it to `to` (see
   * access.ts `moveShared`). `again`: someone may read it there who can't open
   * what was written before, so it has to be written there again, whole.
   */
  async moveShared(from: string, to: string): Promise<{ again: boolean }> {
    const again = await moveSharedIn(await this.actor(), { from, to, ...(await this.sharer()) });
    this.ring = null;
    return { again };
  }

  /** Who this device opens boxes as: itself, and the root when it holds the root key. */
  private selves(): Array<{ did: Did; secretKey: Uint8Array }> {
    const selves = [{ did: this.did, secretKey: this.identitySecretKey }];
    if (this.rootKeyPair !== null && this.rootDid !== this.did) selves.push({ did: this.rootDid, secretKey: this.rootKeyPair.secretKey });
    return selves;
  }

  /** How blob chunks are sealed under the content key and opened (#186): the workspace root's key, for now every blob's. */
  private readonly blobKeys = {
    seal: async (chunk: Uint8Array): Promise<Uint8Array> => {
      const current = (await this.keyring()).current(ROOT_SCOPE);
      if (current === null) throw new Error(NO_CONTENT_KEY_YET);
      return sealBlock(chunk, current.ref, current.key);
    },
    open: async (block: Uint8Array): Promise<Uint8Array | null> => openBlock(block, await this.keyring()),
  };

  /** The content keys this device holds, opened from the system view's key records (cached until the view grows). */
  private async keyring(): Promise<Keyring> {
    const at = this.base.systemLength;
    if (this.ring !== null && this.ring.at === at) return this.ring.ring;
    const ring = openKeyring(keyRecords(await systemRecords(this.base)), this.selves());
    this.ring = { at, ring };
    return ring;
  }

  /**
   * On the Owner's device: mint the workspace root's content key if the log
   * has none, sealed to this device and to the root. A workspace's first
   * key is minted when it is created; this also covers a root device that
   * opens one whose minting it never finished.
   */
  private async ensureRootKey(): Promise<void> {
    if (this.root === null) return;
    await this.base.update();
    if (keyRecords(await systemRecords(this.base)).some((r) => r.scope.kind === 'root')) return;
    const key = randomBytes32();
    const to = this.rootDid === this.did ? [this.did] : [this.did, this.rootDid];
    await appendKey(this.base, { principal: this.root, membership: null }, this.rootDid, { scope: ROOT_SCOPE, epoch: 0, id: keyId(key) }, to.map((d) => boxTo(key, d)), true);
    // Applied now, so its update is over before anyone listens for changes.
    await this.base.update();
    this.ring = null;
  }

  /**
   * Give `to` every content key of the workspace root this device holds and
   * `to` has no box for yet. Every one, not the current one alone: a removal
   * makes a new key, and what was written before it opens only with the
   * earlier ones.
   */
  private async giveRootKey(to: Did): Promise<void> {
    if (to === this.did) return;
    await this.base.update();
    const records = await systemRecords(this.base);
    const state = membership(records);
    if (state.scoped.has(to)) return;
    const me = this.root ? this.rootDid : this.did;
    for (const { ref, key } of (await this.keyring()).all(ROOT_SCOPE)) {
      if (boxedTo(records, state, this.rootDid, ref, me).has(to)) continue;
      const signer: Signer = this.root ? { principal: this.root, membership: null } : await this.asDevice();
      await appendKey(this.base, signer, this.rootDid, ref, [boxTo(key, to)], false);
    }
  }

  /**
   * Give each content key of the workspace root this device holds to the
   * members of the whole workspace that have no box for it: someone who
   * joined after a removal and was given the newest key alone (as devices
   * did before) can't open what was written before it.
   */
  private async giveRootKeys(state: Membership): Promise<void> {
    if (state.scoped.has(state.via.get(this.did) ?? this.did) || state.removed.has(this.did)) return;
    const records = await systemRecords(this.base);
    const me = this.root ? this.rootDid : this.did;
    const members = [...state.members].filter((d) => d !== this.did && !state.removed.has(d) && !state.scoped.has(state.via.get(d) ?? d));
    for (const { ref, key } of (await this.keyring()).all(ROOT_SCOPE)) {
      const boxed = boxedTo(records, state, this.rootDid, ref, me);
      const to = members.filter((d) => !boxed.has(d) && this.myTurnToGive(state, records, ref.id, `to:${d}`));
      if (to.length === 0) continue;
      if (this.closed) return;
      const signer: Signer = this.root ? { principal: this.root, membership: null } : await this.asDevice();
      await appendKey(this.base, signer, this.rootDid, ref, to.map((d) => boxTo(key, d)), false);
    }
  }

  // -------------------------------------------------------------------------
  // Groups (groups.ts; roles-and-sharing.md § Groups)
  // -------------------------------------------------------------------------

  /** Make a group, from the Owner's device or an Admin's or Manager's. Returns its id. */
  async createGroup(name: string): Promise<string> {
    const id = b4a.toString(randomBytesOf(12), 'base64').replace(/\+/g, '-').replace(/\//g, '_');
    await this.changeGroup({ op: 'create', id, name });
    return id;
  }

  async renameGroup(id: string, name: string): Promise<void> {
    await this.changeGroup({ op: 'rename', id, name });
  }

  /** Put a member in a group: it has what the group is given, and the group's key reaches its devices. */
  async addToGroup(id: string, did: Did): Promise<void> {
    await this.changeGroup({ op: 'add', id, did });
  }

  /** Take a member out of a group: what the group gave it stops, and the next member to write for the group makes it a new key. */
  async removeFromGroup(id: string, did: Did): Promise<void> {
    await this.changeGroup({ op: 'remove', id, did });
  }

  async deleteGroup(id: string): Promise<void> {
    await this.changeGroup({ op: 'delete', id });
  }

  /** Give a group a role on the workspace, or none (null): its members have the highest of their own role and their groups'. */
  async setGroupRole(id: string, role: Role | null): Promise<void> {
    await this.changeGroup({ op: 'role', id, role });
  }

  /**
   * Give `path` (a folder ends `/`) to group `id` at `role`: its members hold
   * it as if it were shared with each, and the path's key is sealed under the
   * group's. This device shares only what it holds there, at its role or below.
   */
  async shareWithGroup(path: string, id: string, role: Exclude<Role, 'admin'>): Promise<void> {
    await shareWithGroupIn(await this.actor(), { path, id, role });
    this.ring = null;
  }

  /** Take `path` back from group `id`: its members lose what it gave them there, and the path's key is renewed at the next write under it. */
  async unshareWithGroup(path: string, id: string): Promise<void> {
    const actor = await this.actor();
    await recordGroupUngrant(actor.base, actor.signer, actor.rootDid, { path, id });
    await this.base.update();
    if (membership(await systemRecords(this.base)).groups.get(id)?.paths.has(path)) {
      throw new Error('the workspace didn’t take that back: this device may not, on that path');
    }
    this.ring = null;
  }

  /** The workspace's groups, from the log. */
  async listGroups(): Promise<GroupInfo[]> {
    await this.base.update();
    return listGroups(membership(await systemRecords(this.base)));
  }

  /** Check a group change as `apply` will (groups.ts), then record it. */
  private async changeGroup(args: Parameters<typeof changeGroup>[3]): Promise<void> {
    const signer = await this.asManager();
    await this.base.update();
    const state = membership(await systemRecords(this.base));
    const issuer = this.root ? this.rootDid : this.did;
    const held = this.root ? null : (chainFor(await readChains(this.membership()), GROUPS)?.at(-1)?.cmd ?? null);
    if (groupRecord({ issuer, args: { ...args }, cid: '', held }, this.rootDid, state) === null) {
      throw new Error('that change to the group isn’t one this device may make: changing who is in a group, or what it is given, needs reach over every role it holds');
    }
    await changeGroup(this.base, signer, this.rootDid, args);
    await this.base.update();
  }

  /**
   * The key new writes for group `id` use: its current one, or, when this
   * device holds none at the group's current epoch or someone has left since
   * it was minted, a new one at the next epoch, boxed to the devices of its
   * members now and to the root.
   */
  private async groupKey(id: string): Promise<{ ref: import('./keys.ts').KeyRef; key: Uint8Array }> {
    // Checked against the log again after minting: a key the log didn't take, or one an epoch behind
    // because someone left meanwhile, would have every block sealed under it dropped (groupBlockAllowed).
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.base.update();
      const records = await systemRecords(this.base);
      const state = membership(records);
      const g = state.groups.get(id);
      if (g === undefined || g.deleted) throw new Error('there is no such group in this workspace');
      if (this.root === null && !groupsOf(state, this.did).includes(g)) throw new Error('only a member of a group writes for it');
      this.ring = null;
      const held = (await this.keyring()).current(groupScope(id));
      const inLog = (ref: import('./keys.ts').KeyRef) => records.some((r) => r.t === 'key' && r.id === ref.id && r.epoch === ref.epoch);
      if (held !== null && held.ref.epoch === g.epoch && !g.needsEpoch && inLog(held.ref)) return held;
      // The next epoch only when one is needed; else another key at this one, which this device lacks.
      const key = randomBytes32();
      const epoch = g.epoch < 0 || g.needsEpoch ? g.epoch + 1 : g.epoch;
      const ref = { scope: groupScope(id), epoch, id: keyId(key) };
      const to = lackingGroupKey(state, this.rootDid, g, ref.id, records);
      const signer: Signer = this.root ? { principal: this.root, membership: null } : await this.asDevice();
      await appendKey(this.base, signer, this.rootDid, ref, to.map((d) => boxTo(key, d)), true);
    }
    throw new Error('the group’s key changed while this device was writing for it: try again');
  }

  /** When this device first saw each box a key lacks (`<key id>><box>`): how long it has waited for the device whose turn it is. */
  private readonly lackingSince = new Map<string, number>();

  /**
   * Whether it's this device's turn to give key `id` a box it lacks: every
   * device holding the key sees the same gap, so the current holder with the
   * lowest DID gives it at once, and each of the others only after waiting
   * its place in that order, in case the first is offline. The log keeps no
   * box twice, whoever gives it (`apply`).
   */
  private myTurnToGive(state: Membership, records: readonly SystemRecord[], id: string, box: string): boolean {
    const me = this.root ? this.rootDid : this.did;
    const holders = new Set<Did>();
    for (const r of records) if (r.t === 'key' && r.id === id) for (const b of r.sealedBy) if ('to' in b) holders.add(b.to);
    const current = [...holders].filter((d) => d === this.rootDid || (state.members.has(d) && !state.removed.has(state.via.get(d) ?? d))).sort();
    const found = current.indexOf(me);
    if (found === 0) return true;
    // A device holding it some other way (under another key) goes after every device it was given to.
    const place = found < 0 ? current.length : found;
    const name = `${id}>${box}`;
    const since = this.lackingSince.get(name) ?? Date.now();
    this.lackingSince.set(name, since);
    if (this.lackingSince.size > 4096) this.lackingSince.clear();
    const left = since + place * KEY_GIVE_WAIT_MS - Date.now();
    if (left <= 0) return true;
    this.lookAgainIn(left);
    return false;
  }

  private turnTimer: ReturnType<typeof setTimeout> | null = null;

  /** Read the log again once this device's turn comes: a quiet log has no event to say so. */
  private lookAgainIn(ms: number): void {
    if (this.closed || this.turnTimer !== null) return;
    this.turnTimer = setTimeout(() => {
      this.turnTimer = null;
      this.logReadAt = -1;
      this.readLogSoon();
    }, ms);
    (this.turnTimer as { unref?: () => void }).unref?.();
  }

  /** Give each group key this device holds at its group's current epoch to the group's devices that have no box for it yet. */
  private async giveGroupKeys(state: Membership): Promise<void> {
    if (state.groups.size === 0 && state.via.size === 0) return;
    const records = await systemRecords(this.base);
    const ring = await this.keyring();
    for (const g of state.groups.values()) {
      if (g.deleted || g.needsEpoch) continue;
      const held = ring.current(groupScope(g.id));
      if (held === null || held.ref.epoch !== g.epoch) continue;
      if (this.root === null && !groupsOf(state, this.did).includes(g)) continue;
      const to = lackingGroupKey(state, this.rootDid, g, held.ref.id, records).filter((d) => this.myTurnToGive(state, records, held.ref.id, `to:${d}`));
      if (to.length === 0 || this.closed) continue;
      const signer: Signer = this.root ? { principal: this.root, membership: null } : await this.asDevice();
      await appendKey(this.base, signer, this.rootDid, held.ref, to.map((d) => boxTo(held.key, d)), false);
    }
    // The keys of the paths a group holds, sealed under the group's key where they aren't yet;
    // and each path key a member holds, to the devices it linked (access.ts).
    for (const { ref, box } of [...groupPathKeysToGive(state, records, ring), ...linkedKeysToGive(state, records, ring)]) {
      if (this.closed) return;
      if (!this.myTurnToGive(state, records, ref.id, 'to' in box ? `to:${box.to}` : `under:${box.under.id}`)) continue;
      const signer: Signer = this.root ? { principal: this.root, membership: null } : await this.asDevice();
      await appendKey(this.base, signer, this.rootDid, ref, [box], false);
    }
  }

  /** The log's membership as last read for invites and the answering devices: what `listInvites` reads. */
  private logState: Membership | null = null;
  private logReadAt = -1;
  /** A form wants a new key, and what it asks hasn't come. */
  private formToRenew = false;
  /** A form was left out of what was asked for, as what it asks hasn't come. */
  private formAwaited = false;
  private readingLog = false;
  private readLogAgain = false;
  /** The read running now, which closing waits for. */
  private logRun: Promise<void> = Promise.resolve();
  /** The answering devices the grant index last named, joined. */
  private answeringPublished = '';

  /** Read the log again for invites and answering devices, one read at a time, the last one after everything seen. */
  private readLogSoon(): void {
    if (this.closed) return;
    if (this.readingLog) {
      this.readLogAgain = true;
      return;
    }
    this.readingLog = true;
    this.logRun = (async () => {
      do {
        this.readLogAgain = false;
        await this.readLog();
      } while (this.readLogAgain && !this.closed);
    })()
      .catch((e: unknown) => {
        // eslint-disable-next-line no-console
        if (!this.closed) console.warn(`[workspace] could not read invites from the log: ${e instanceof Error ? e.message : String(e)}`);
      })
      .finally(() => {
        this.readingLog = false;
      });
  }

  /**
   * The invites in the log this device can answer (any it reaches the role
   * of and can make a grant for, from the Owner's, an Admin's or a Manager's
   * device), for the request door; and on the Owner's device, a new grant
   * index when the Admins and Managers it names change.
   */
  private async readLog(): Promise<void> {
    const length = this.base.systemLength;
    if (this.closed || length === this.logReadAt) return;
    const state = membership(await systemRecords(this.base));
    this.logState = state;
    this.logReadAt = length;
    if (this.requestHolder !== null) {
      const reach = await this.reach(state);
      const mints = new Map<Role, boolean>();
      const live: number[] = [];
      const meetings: RelayMeeting[] = [];
      for (const i of state.invites.values()) {
        // A path invite: this device's rank on its path, as answering one checks.
        const here = i.path === undefined || this.root ? reach : pathRank(state, this.rootDid, this.did, i.path);
        if (i.expiresAt * 1000 <= Date.now() || here < Math.max(RANK.manager, RANK[i.role])) continue;
        if (!mints.has(i.role)) mints.set(i.role, await this.mints(i.role));
        if (!mints.get(i.role)) continue;
        live.push(i.expiresAt * 1000);
        // Used up too: whoever claimed it comes back the same way, as a member, to be let in.
        if (!takenBack(state, this.rootDid, i.id, i.maker)) meetings.push({ key: inviteMeetKey(publicKeyFromDid(i.key)), role: 'serve' });
      }
      this.requestHolder.logInvites = live;
      // The newest: each is a place held at the relay.
      this.runtime.setRelayMeetings?.(meetings.slice(-MAX_INVITE_MEETINGS));
      if (!this.closed) await this.syncRequestTopic();
    }
    if (this.publishesGrants() && answeringDevices(state, this.rootDid, this.did, MAX_ANSWERING).join(' ') !== this.answeringPublished) {
      this.publishGrantsInBackground();
    }
    // A group's key reaches members added since it was minted.
    if (!this.closed) await this.giveRootKeys(state);
    if (!this.closed) await this.giveGroupKeys(state);
    if (!this.closed) await this.giveEditorsKeys(state);
    if (!this.closed) await this.renewSealers(state);
    if (!this.closed) await this.giveLinkHosts(state);
  }

  /**
   * Publish again each form whose sealing key an editor who has left still
   * holds, from a device that manages its table: until one does, what members
   * send to it is wrapped to a key that person can open.
   */
  private async renewSealers(state: Membership): Promise<void> {
    const records = await this.formRecords();
    const me = this.root ? this.rootDid : this.did;
    for (const form of formsIn(records).values()) {
      if (form.t !== 'form' || this.closed) continue;
      const manages = this.root !== null || pathRank(state, this.rootDid, me, form.path) >= RANK.manager;
      const old = form.sealer.under.epoch < editorsEpoch(records, form.path) || editorLeft(records, state, this.rootDid, form.path);
      if (!manages || !old || !this.myTurnToGive(state, records, form.sealer.under.id, `form:${form.path}`)) continue;
      // Not here yet: looked at again as it comes.
      const definition = await this.asked(form);
      if (definition === null) {
        this.formToRenew = true;
        continue;
      }
      await this.publishForm({ path: form.path, form: form.form, definition, senders: form.senders }).catch((e: unknown) => {
        // eslint-disable-next-line no-console
        console.warn(`[workspace] could not give a form its new key: ${e instanceof Error ? e.message : String(e)}`);
      });
    }
  }

  /** Give each path's editors' keys to whoever edits there and lacks one: someone made an editor opens what was waiting. */
  private async giveEditorsKeys(state: Membership): Promise<void> {
    const records = await systemRecords(this.base);
    for (const { ref, to, box } of editorKeysToGive(state, records, await this.keyring(), this.rootDid)) {
      // A former editor holds the old keys, and gives them to nobody.
      if (this.root === null && pathRank(state, this.rootDid, this.did, (ref.scope as { path: string }).path) < RANK.editor) continue;
      if (!this.myTurnToGive(state, records, ref.id, `to:${to}`)) continue;
      if (this.closed) return;
      const signer: Signer = this.root ? { principal: this.root, membership: null } : await this.asDevice();
      await appendKey(this.base, signer, this.rootDid, ref, [box()], false);
    }
  }

  /** Members a grant is being made for here right now: the on-sight check leaves them to it. */
  private readonly delivering = new Set<Did>();

  /**
   * Seal `did` a new grant for `role` and deliver it in the base, without
   * admitting it again. The root's device keeps it in its folder too, where
   * the grant records a link finds are made from.
   */
  private async regrant(did: Did, role: MemberRole): Promise<void> {
    const issuer = this.root ?? (await this.devicePrincipal());
    const envelope = await createEnvelope(
      { did, resource: this.resource, key: this.k0, role },
      issuer,
      ...(this.root ? [] : [this.membership()]),
    );
    if (this.root) {
      await updateBundleFolder(this.folder, (bundle) => void bundle.envelopes.push(envelope));
      this.folderGrants = null;
    }
    await this.deliver(envelope);
    if (this.publishesGrants()) this.publishGrantsInBackground();
  }

  /** How long a device that may regrant waits after seeing a member without the grant its role needs, for the device that changed it to deliver one. */
  private static readonly REGRANT_GRACE_MS = 1_000;
  /** How much longer an Admin's device waits than the Owner's, so an online Owner's device delivers and the Admin's finds nothing to do. */
  private static readonly ADMIN_REGRANT_DELAY_MS = 2_000;
  private regrantTimer: ReturnType<typeof setTimeout> | null = null;
  private regranting = false;
  /** The on-sight check running now, which closing waits for. */
  private regrantRun: Promise<void> = Promise.resolve();

  private regrantOnSightSoon(): void {
    if (this.closed || this.regrantTimer !== null) return;
    this.regrantTimer = setTimeout(() => {
      this.regrantTimer = null;
      this.regrantRun = this.regrantOnSight().catch((e: unknown) => {
        // eslint-disable-next-line no-console
        if (!this.closed) console.warn(`[workspace] could not regrant: ${e instanceof Error ? e.message : String(e)}`);
      });
    }, this.root ? Workspace.REGRANT_GRACE_MS : Workspace.REGRANT_GRACE_MS + Workspace.ADMIN_REGRANT_DELAY_MS);
    (this.regrantTimer as { unref?: () => void }).unref?.();
  }

  /**
   * Regrant on sight: from the Owner's device or an Admin's, deliver a fresh
   * grant to each member whose newest known grant is not for the role the log
   * gives it, or no longer holds: a delegation on its chain was revoked, or it
   * passes through someone the log removed (an Admin the Owner revoked, a
   * Manager another Admin removed), so every gate refuses it. The log is the
   * authority for the role, so whoever can make the grant does, and the
   * Owner's device makes it straight from the root. Known grants: those
   * delivered in the base, then those on the key delivery log, then (on the
   * root's device) those in its folder.
   *
   * Several such devices may be online. The Owner's acts first; an Admin's
   * waits longer, and each reads the log again just before it delivers and
   * leaves alone a member that has a good grant by then.
   */
  private async regrantOnSight(): Promise<void> {
    // Grants and roles are system records, and revocations change what holds: a data write changes nothing here.
    if (this.closed || this.regranting || this.base.systemLength + this.revoked.revokedCount() === this.sightedAt) return;
    this.regranting = true;
    try {
      const length = this.base.systemLength + this.revoked.revokedCount();
      const records = await systemRecords(this.base);
      const state = membership(records);
      // An Admin whose own chain no longer holds is the one being repaired, not the one repairing.
      const own = this.root ? [] : await readChains(this.membership()).catch(() => null);
      if ((await this.reach(state)) < RANK.admin || !(await this.mints('admin')) || own === null || !this.chainsHold(own)) {
        this.sightedAt = length;
        return;
      }
      for (const did of this.needingGrants(state, await this.knownGrants(records))) {
        if (this.closed) return;
        // Read again: another device may have delivered one since.
        const now = await systemRecords(this.base);
        const nowState = membership(now);
        if (!this.needingGrants(nowState, await this.knownGrants(now)).includes(did)) continue;
        this.delivering.add(did);
        try {
          await this.regrant(did, roleOf(nowState, did));
        } finally {
          this.delivering.delete(did);
        }
      }
      this.sightedAt = length;
    } finally {
      this.regranting = false;
    }
  }

  /** The members admitted themselves whose newest known grant is missing, for another role, or no longer holds. */
  private needingGrants(state: Membership, known: ReadonlyMap<Did, KnownGrant>): Did[] {
    const out: Did[] = [];
    for (const did of state.members) {
      if (did === this.did || did === this.rootDid || state.removed.has(did) || state.via.has(did) || this.delivering.has(did)) continue;
      // Admitted to paths alone: what it holds are its path grants, never a whole-workspace one (#186).
      if (state.scoped.has(did)) continue;
      const grant = known.get(did);
      if (grant !== undefined && grant.role === roleOf(state, did) && this.chainsHold(grant.chains)) continue;
      out.push(did);
    }
    return out;
  }

  /**
   * Whether a grant's chains still hold, as far as this device knows: no
   * delegation on them revoked, and nobody on them but the root removed in
   * the log.
   */
  private chainsHold(chains: ReadonlyArray<ReadonlyArray<{ cid: string; issuer: Did; audience: Did }>>): boolean {
    return chains.every((chain) =>
      chain.every(
        (d) =>
          !this.revoked.isRevoked(d.cid) &&
          (d.issuer === this.rootDid || !this.revoked.isRemoved(d.issuer)) &&
          !this.revoked.isRemoved(d.audience),
      ),
    );
  }

  /** The system view's length, plus revocations, when the on-sight check last found nothing left to deliver. */
  private sightedAt = -1;

  /** Each member's newest grant this device can see; see `regrantOnSight`. */
  private async knownGrants(records: readonly SystemRecord[]): Promise<Map<Did, KnownGrant>> {
    const out = new Map<Did, KnownGrant>();
    if (this.root) {
      if (this.folderGrants === null) {
        const grants = new Map<Did, KnownGrant>();
        try {
          for (const e of (await readBundleFolder(this.folder)).envelopes) {
            const grant = await knownGrant(e.ucan);
            if (grant) grants.set(e.recipient, grant);
          }
        } catch {
          /* a folder that can't be read names no grants */
        }
        this.folderGrants = grants;
      }
      for (const [did, grant] of this.folderGrants) out.set(did, grant);
    }
    await this.readKeyLogGrants();
    for (const [did, grant] of this.keyLogGrants) out.set(did, grant);
    await this.noteDeliveries(records);
    for (const [did, list] of this.baseGrants) {
      const newest = list.at(-1);
      if (newest) out.set(did, newest);
    }
    return out;
  }

  /** The grants in the root's folder, read once: only this device adds to it, and forgets this when it does. */
  private folderGrants: Map<Did, KnownGrant> | null = null;

  /** Each member's newest grant on the key delivery log, read once per block. */
  private readonly keyLogGrants = new Map<Did, KnownGrant>();
  private keyLogGrantsAt = 0;
  private async readKeyLogGrants(): Promise<void> {
    const log = this.keyDeliveryLog;
    const to = log.contiguousLength ?? log.length;
    for (; this.keyLogGrantsAt < to; this.keyLogGrantsAt++) {
      try {
        const envelope = decodeDelivery(await log.get(this.keyLogGrantsAt));
        if (envelope === null) continue;
        const grant = await knownGrant(envelope.ucan);
        if (grant) this.keyLogGrants.set(envelope.recipient, grant);
      } catch {
        /* not a delivery this device can read */
      }
    }
  }

  /** The grants delivered in the base, by member, oldest first, each with its bytes as a delivery: read once each. */
  private readonly baseGrants = new Map<Did, Array<KnownGrant & { cid: string; bytes: Uint8Array }>>();
  private readonly baseGrantsRead = new Set<string>();
  private async noteDeliveries(records: readonly SystemRecord[]): Promise<void> {
    for (const r of records) {
      if (r.t !== 'deliver' || this.baseGrantsRead.has(r.cid)) continue;
      this.baseGrantsRead.add(r.cid);
      const bytes = new Uint8Array(b4a.from(r.envelope, 'base64'));
      const envelope = decodeDelivery(bytes);
      const grant = envelope === null ? null : await knownGrant(envelope.ucan).catch(() => null);
      if (grant === null) continue;
      const list = this.baseGrants.get(r.to) ?? [];
      list.push({ ...grant, role: r.role, cid: r.cid, bytes });
      this.baseGrants.set(r.to, list);
    }
  }

  /**
   * The newest grant the base delivered to `did`, for the role the log gives
   * it now, whose chain still holds, as a delivery: what the gate sends a device it refuses for a revoked or
   * removed chain, so it comes back on it.
   */
  private freshGrantFor(did: Did): Uint8Array | undefined {
    const state = this.stateNow;
    if (state === null || !state.members.has(did) || state.removed.has(did)) return undefined;
    const role = roleOf(state, did);
    const list = this.baseGrants.get(did) ?? [];
    for (let i = list.length - 1; i >= 0; i--) {
      const grant = list[i]!;
      // Only one for the role the log gives it now: an older one would take its role back.
      if (grant.role === role && this.chainsHold(grant.chains)) return grant.bytes;
    }
    return undefined;
  }

  /** A grant delivered to this device since it opened, newer than the one it presents. */
  private membershipOverride: Uint8Array | null = null;
  private deliveryCursor = 0;
  /** The base's deliveries to this device already looked at, by CID. */
  private readonly baseDeliveriesSeen = new Set<string>();
  /** One take-up at a time, which closing waits for: it writes the folder. */
  private takingUp: Promise<boolean> = Promise.resolve(false);
  /**
   * One look for deliveries at a time: each goes on from where the last one
   * stopped. Closing never waits for it: a record this device knows of but
   * doesn't hold comes only from a peer, and none may ever let it in again.
   */
  private lookingForGrants: Promise<unknown> = Promise.resolve();

  /** Look for a newer grant whenever the base changes; ask to write when one was taken up. */
  private takeUpGrantInBackground(records: readonly SystemRecord[]): void {
    if (this.closed || this.root !== null) return;
    if (!records.some((r) => r.t === 'deliver' && r.to === this.did && !this.baseDeliveriesSeen.has(r.cid))) return;
    this.takeUpDeliveredGrant()
      .then((took) => {
        if (took) this.askToWriteInBackground();
      })
      .catch(() => {
        /* looked for again on the next change */
      });
  }

  /**
   * Take up the newest grant delivered to this device (a role changed, or it
   * was let back in): in the base, where any Admin's or Manager's device
   * delivers one, or on the key delivery log of a workspace made before
   * that. Checked, for this workspace's key, kept in the folder, and
   * presented from then on. True when one was taken up.
   */
  private takeUpDeliveredGrant(): Promise<boolean> {
    const looked = this.lookingForGrants.then(() => this.newestDeliveredGrant());
    this.lookingForGrants = looked.catch(() => {});
    return looked.then((fresh) => {
      if (!fresh || this.closed) return false;
      const next = this.takingUp.then(() => (this.closed ? false : this.adoptGrant(fresh)));
      this.takingUp = next.catch(() => false);
      return next;
    });
  }

  private async newestDeliveredGrant(): Promise<{ key: Uint8Array; chains: Awaited<ReturnType<typeof readChains>> } | undefined> {
    if (this.closed) return undefined;
    const { deliveries, cursor } = await scanDeliveries(this.keyDeliveryLog, {
      selfDid: this.did,
      selfSecretKey: this.identitySecretKey,
      rootDid: this.rootDid,
      fromCursor: this.deliveryCursor,
    });
    if (this.closed) return undefined;
    this.deliveryCursor = cursor;
    const found: Array<{ resource: string; key: Uint8Array; chains: Awaited<ReturnType<typeof readChains>> }> = [...deliveries];
    for (const r of await systemRecords(this.base)) {
      if (r.t !== 'deliver' || r.to !== this.did || this.baseDeliveriesSeen.has(r.cid)) continue;
      this.baseDeliveriesSeen.add(r.cid);
      const envelope = decodeDelivery(b4a.from(r.envelope, 'base64'));
      if (envelope === null) continue;
      try {
        found.push(await consumeEnvelope(envelope, this.did, this.identitySecretKey, this.rootDid));
      } catch {
        /* not one this device can open: skipped, as on the key delivery log */
      }
    }
    // A grant whose key is not this workspace's would leave the folder unopenable: never taken up.
    return found.filter((d) => d.resource === this.resource && b4a.equals(d.key, this.k0) && this.chainsHold(d.chains)).at(-1);
  }

  /**
   * A grant a refusing peer sent this device (see the gate's `refusal`):
   * taken up only if it is addressed here, verifies to the root, carries this
   * workspace's key, and its chains hold; then this device presents it.
   */
  private async takeUpOffered(bytes: Uint8Array): Promise<void> {
    if (this.closed || this.root !== null) return;
    const envelope = decodeDelivery(bytes);
    if (envelope === null || envelope.recipient !== this.did) return;
    const next = this.takingUp.then(async () => {
      try {
        const consumed = await consumeEnvelope(envelope, this.did, this.identitySecretKey, this.rootDid);
        if (consumed.resource !== this.resource || !b4a.equals(consumed.key, this.k0) || !this.chainsHold(consumed.chains)) return false;
        return this.closed ? false : await this.adoptGrant(consumed);
      } catch {
        return false;
      }
    });
    this.takingUp = next.catch(() => false);
    if (await next) this.askToWriteInBackground();
  }

  /** Present `fresh` from now on, and keep it in the folder. True when it differs from what this device presented. */
  private async adoptGrant(fresh: { key: Uint8Array; chains: Awaited<ReturnType<typeof readChains>> }): Promise<boolean> {
    const ucan = chainContainer(fresh.chains.flat());
    if (b4a.equals(ucan, this.membership())) return false;
    this.membershipOverride = ucan;
    this.presentAtGate?.(ucan);
    const envelope = { recipient: this.did, resource: this.resource, ucan, wrappedKey: wrap(fresh.key, publicKeyFromDid(this.did)) };
    await updateBundleFolder(this.folder, (bundle) => void bundle.envelopes.push(envelope));
    await this.learnRole();
    this.runtime.refreshAuth?.();
    return true;
  }

  /**
   * Stop admitting a device, from the Owner's device or an Admin's or
   * Manager's, up to its own role: a `remove` record in the base, on which
   * every member's gate refuses the device, and the devices it vouched for.
   * The Owner's device also revokes every membership the root gave it: a UCAN
   * `/ucan/revoke` of each delegation, by CID, published on the key delivery
   * log. (Only an issuer in a delegation's chain may revoke it, so an Admin
   * can't revoke what the root delegated; the log's record is what removes.)
   *
   * Forward-only, and the limits matter more than the call does:
   *
   *   - it ends the device's open connections as each member reads the
   *     record or the revocation (the gate's `watchAdmitted`), and refuses
   *     it from then on. A member that has not read it yet still serves it
   *     until it has;
   *   - it does not recall what has already replicated to that device. What
   *     reached it is on it, and no protocol takes that back;
   *   - it does not re-key the workspace, so writes made before the next
   *     rotation stay readable to whoever already holds K0.
   *
   * A person told "removed" will assume more than this does. Say what it did.
   */
  async revokeMember(memberDid: Did): Promise<void> {
    const signer = await this.asManager();
    if (memberDid === this.did) throw new Error('a device cannot revoke itself');
    await this.base.update();
    const records = await systemRecords(this.base);
    const state = membership(records);
    await this.mayReach(state, memberDid);
    const inLog = state.members.has(memberDid) && !state.removed.has(memberDid);
    if (this.root !== null) {
      // Every grant the root sealed for it: each one is in the folder's bundle (sealAndPersist).
      const { envelopes } = await readBundleFolder(this.folder);
      const memberships = envelopes.filter((e) => e.recipient === memberDid).map((e) => e.ucan);
      // And a device a member linked: the delegations it was given, kept with the member's vouch.
      for (const r of records) {
        if (r.t === 'member' && r.did === memberDid && r.membership) memberships.push(b4a.from(r.membership, 'base64'));
      }
      if (memberships.length === 0 && !inLog) throw new Error('that device holds no grant in this workspace, so there is nothing to revoke');
      const revocations = memberships.length === 0 ? [] : await createRevocations({ revoker: this.root, memberships, rootDid: this.rootDid });
      for (const revocation of revocations) {
        await publishRevocation(this.keyDeliveryLog, revocation);
        // Held immediately rather than waiting to read back what we just wrote: an
        // admin that revokes and is connected to in the same breath should refuse.
        this.revoked.add(revocation);
      }
    } else if (!inLog) {
      throw new Error('that device is not a member of this workspace');
    }
    // The record every member's gate refuses it on, and its writes: every writer key it has stops counting.
    await removeMember(this.base, signer, this.rootDid, memberDid);
    // Held at once, as a revocation is: a device connecting in the same breath is refused.
    await this.readRemovals();
  }

  /**
   * Mint an invite link: the workspace link with a bearer secret on it.
   *
   * Whoever opens it is admitted without a code to compare and without an
   * admin answering — that is what an invite IS, and why the limits are the
   * interesting part. Single use and seven days by default, because a bearer
   * link has no human checkpoint and those limits are its blast radius.
   *
   * The secret is returned inside the link and kept nowhere: this device
   * stores only its hash, so Copy Invite Link always mints a new one rather
   * than showing an old one again. Losing the link means minting another.
   *
   * From the Owner's device, delegated from the root; from an Admin's or a
   * Manager's, from this device's own chain, for a role no higher than its
   * own (a Manager's: Manager, Collaborator or Viewer). It lasts no longer
   * than that chain does.
   */
  async createInvite(opts: { uses?: number; expiresInMs?: number; label?: string; role?: Role; path?: string } = {}): Promise<{
    link: string;
    record: InviteRecord;
  }> {
    const role: Role = opts.role ?? 'editor';
    const path = opts.path;
    if (path !== undefined) {
      // To a folder or file alone: whoever claims it is a member of that path only (#190's `scoped`).
      if (!isWorkspacePath(path)) throw new Error('that isn’t a path in a workspace');
      if (role === 'admin') throw new Error('an Admin is given the whole workspace, never a path');
    }
    let issuer: Principal;
    // The chain this device holds the invite command on, for an Admin's or a Manager's.
    let above: readonly Delegated[] = [];
    if (this.root !== null) {
      issuer = this.root;
    } else {
      await this.asManager();
      await this.base.update();
      const state = membership(await systemRecords(this.base));
      if (path === undefined && state.scoped.has(state.via.get(this.did) ?? this.did)) {
        throw new Error('this device was given paths alone: it invites to those paths, never to the whole workspace');
      }
      // A path invite is checked on its path, below.
      const reach = path === undefined ? await this.reach(state) : OWNER_RANK;
      if (reach < RANK.manager) throw new Error('only the Owner, an Admin or a Manager of this workspace can do that');
      if (RANK[role] > reach) throw new Error(`this device may not give the role ${role}`);
      if (!(await this.mints(role))) throw new Error(`this device can't make a grant for the role ${role}: its own grant doesn't cover it`);
      if (path !== undefined && pathRank(state, this.rootDid, this.did, path) < Math.max(RANK.manager, RANK[role])) {
        throw new Error('this device may not invite anyone to that path: it isn’t a Manager there, at that role');
      }
      const held = chainFor(await readChains(this.membership()), INVITE_COMMAND);
      if (held === undefined || !this.chainsHold([held])) throw new Error('this device’s own grant no longer lets it invite');
      issuer = await this.devicePrincipal();
      above = held;
    }
    // A key made for this invite alone: the link holds its seed, and the
    // delegation to it is the invite.
    const seed = b4a.alloc(INVITE_SEED_BYTES);
    sodium.randombytes_buf(seed);
    const key = await principalFromSeed(seed);
    const now = Date.now();
    const heldUntil = above.at(-1)?.expiration ?? null;
    const expiresAt = Math.min(now + (opts.expiresInMs ?? INVITE_LIFETIME_MS), heldUntil === null ? Infinity : heldUntil * 1000);
    const uses = opts.uses ?? DEFAULT_INVITE_USES;
    const delegation = await delegate({
      issuer,
      audience: key.did(),
      subject: this.rootDid,
      cmd: INVITE_COMMAND,
      // Whoever claims it is given this role and no other, and on a path invite, that path and no other.
      policy: path === undefined ? [['==', '.role', role]] : [['==', '.role', role], ['==', '.path', path]],
      expiration: Math.floor(expiresAt / 1000),
      meta: path === undefined ? { role, uses } : { role, uses, path },
    });
    const chain = chainContainer([...above, delegation]);
    const record = this.invites.create({
      id: delegation.cid,
      now,
      expiresAt,
      uses,
      ...(opts.label === undefined ? {} : { label: opts.label }),
      role,
      ...(path === undefined ? {} : { path }),
      chain: b4a.toString(chain, 'base64'),
    });
    try {
      // On the disk before there is a link to give anybody: this device can't forget one that somebody holds.
      await this.records.invites.saved();
    } catch (error) {
      this.invites.forget(record.id);
      throw new Error(`this device couldn’t keep a record of the invite, so it wasn’t made: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      // In the log, so every device that answers claims knows of it: its chain, never its seed.
      await recordInvite(this.base, chain, now);
    } catch (error) {
      this.invites.forget(record.id);
      throw error;
    }
    await this.syncRequestTopic();
    // The link holds the seed alone (workspace-protocol#197). The chain goes on the DHT under the invite key,
    // sealed with a key from the seed, so a joiner can read its role before any device answers. Not awaited:
    // a claim is answered from the log whether or not the record is there.
    this.inviteSeeds.set(delegation.cid, { seed, expiresAt });
    void this.publishInviteChain(seed, chain).catch(() => {});
    return { link: `workspace://v1/${linkIdOf(this.id)}#invite=${encodeInvite({ seed })}`, record };
  }

  /** The seeds of invites this device made and still publishes, by invite id, until they expire. Kept in memory only. */
  private readonly inviteSeeds = new Map<string, { seed: Uint8Array; expiresAt: number }>();

  /** Put an invite's chain on the DHT under its key, sealed with a key from its seed. */
  private async publishInviteChain(seed: Uint8Array, chain: Uint8Array): Promise<void> {
    if (this.runtime.putSignedRecord === undefined || this.runtime.replicates === false) return;
    await this.runtime.putSignedRecord(keyPairFromSeed(seed), sealWith(chain, inviteChainKey(seed)), Date.now());
  }

  /** Publish again the chain of each live invite this device made, as grant records are refreshed. */
  private async republishInviteChains(): Promise<void> {
    const state = membership(await systemRecords(this.base));
    for (const [id, { seed, expiresAt }] of this.inviteSeeds) {
      const record = state.invites.get(id);
      if (expiresAt <= Date.now() || record === undefined || state.uninvited.has(id)) {
        this.inviteSeeds.delete(id);
        continue;
      }
      await this.publishInviteChain(seed, b4a.from(record.chain, 'base64')).catch(() => {});
    }
  }

  /**
   * An invite's chain, for a joiner that proved it holds the invite's key
   * (a signature over `chainAskMessage` naming the device the connection
   * proved): from the workspace's record of the invite, so any device that
   * answers claims gives it, not only the one that made it.
   */
  private async inviteChainFor(key: Uint8Array, signature: Uint8Array, claimer: Did): Promise<Uint8Array | null> {
    if (key.length !== 32 || signature.length !== 64 || !verify(chainAskMessage(claimer), signature, key)) return null;
    const did = didFromPublicKey(key);
    await this.base.update();
    for (const r of membership(await systemRecords(this.base)).invites.values()) if (r.key === did) return b4a.from(r.chain, 'base64');
    return null;
  }

  /**
   * Answer an invite's claim, on the Owner's device or any Admin's or
   * Manager's: the invocation is checked as every invocation is (its chain to
   * the root, its policy against its arguments, revocation, replay), it must
   * name the device that sent it, and then a use is spent from this device's
   * count for the invite.
   *
   * And as the log has it now: an invite taken back in the log (by its maker,
   * the Owner or an Admin), one whose chain passes through someone removed, or
   * one whose maker no longer reaches the role it gives, is revoked. One for a
   * role this device can't give is left to another (`unknown`, no use spent).
   */
  private async answerClaim(invitation: Uint8Array, claimer: Did): Promise<{ verdict: ClaimVerdict; inviteId: string }> {
    const checked = await checkInvocation(invitation, {
      audience: this.rootDid,
      subject: this.rootDid,
      cmd: INVITE_COMMAND,
      replayStore: this.claimsSeen,
      isRevoked: (cid) => this.revoked.isRevoked(cid),
      maxTtl: CLAIM_TTL_S * 2,
    });
    if (!checked.ok) {
      const why = checked.error;
      return { verdict: /revoked/i.test(why) ? 'revoked' : /expir/i.test(why) ? 'expired' : 'unknown', inviteId: '' };
    }
    const { invocation } = checked;
    const leaf = invocation.proofs.at(-1);
    const args = invocation.args as { did?: unknown; role?: unknown; path?: unknown };
    // A claim made for another device, replayed by this one, is not this one's.
    if (leaf === undefined || args.did !== claimer) return { verdict: 'unknown', inviteId: '' };
    const role: Role = isRole(args.role) ? args.role : 'editor';
    // A path invite's path is what its maker pinned (its policy held the claim to it).
    const path = typeof leaf.meta?.path === 'string' && isWorkspacePath(leaf.meta.path) ? leaf.meta.path : undefined;
    if (path !== args.path && !(path === undefined && args.path === undefined)) return { verdict: 'unknown', inviteId: '' };
    await this.base.update();
    const state = membership(await systemRecords(this.base));
    const maker = leaf.issuer;
    // Its maker reaches its role: over the whole workspace, or for a path invite, on its path (a Manager there at least).
    const need = Math.max(RANK.manager, RANK[role]);
    const limited = invocation.proofs.slice(0, -1).some((d) => d.policy.length > 0);
    const makerReach =
      maker === this.rootDid
        ? OWNER_RANK
        : path === undefined
          ? reachOf({ issuer: maker, held: invocation.proofs.at(-2)?.cmd ?? null, limited }, this.rootDid, state)
          : pathRank(state, this.rootDid, maker, path);
    if (takenBack(state, this.rootDid, leaf.cid, maker) || !this.chainsHold([invocation.proofs]) || makerReach < need) {
      this.invites.revoke(leaf.cid);
      return { verdict: 'revoked', inviteId: leaf.cid };
    }
    // The invite itself, never a delegation onward from its key: the key a link holds could re-delegate to a
    // key of its own, and a claim under that would be an invite nobody made, which no uninvite or use count
    // names. So the last delegation is from the root or a member, to the key that signs the claim, and the
    // log (or this device) knows it as an invite.
    const madeByMember = maker === this.rootDid || (state.members.has(maker) && !state.removed.has(state.via.get(maker) ?? maker));
    const knownInvite = state.invites.has(leaf.cid) || this.invites.get(leaf.cid) !== undefined;
    if (!madeByMember || leaf.audience !== invocation.issuer || !knownInvite) return { verdict: 'unknown', inviteId: '' };
    // One this device can't give is another's to answer: nothing spent here. A path invite: it must reach its role on its path, and share it.
    if (this.root === null && (path === undefined ? (await this.reach(state)) < need || !(await this.mints(role)) : pathRank(state, this.rootDid, this.did, path) < need)) {
      return { verdict: 'unknown', inviteId: '' };
    }
    const uses = typeof leaf.meta?.uses === 'number' ? leaf.meta.uses : DEFAULT_INVITE_USES;
    this.invites.adopt({
      id: leaf.cid,
      expiresAt: (leaf.expiration ?? Math.floor(Date.now() / 1000) + INVITE_LIFETIME_MS / 1000) * 1000,
      uses,
      role,
      ...(path === undefined ? {} : { path }),
    });
    // Claims other devices answered, as the log has them by now: each counts against this device's own.
    const admitted = [...(state.inviteUses.get(leaf.cid) ?? [])].filter((did) => did !== claimer).length;
    this.invites.atMost(leaf.cid, uses - admitted);
    // The same device presenting it again moments later, by its other route to this one: already let in with it, so
    // nothing more is spent. Told "already used", it would stop, holding a grant it never looked for.
    const key = `${leaf.cid} ${claimer}`;
    const letIn = this.justLetIn.get(key);
    if (letIn !== undefined && !state.removed.has(claimer)) return (await letIn.spent) ? { verdict: 'ok', inviteId: leaf.cid } : { verdict: 'unknown', inviteId: '' };
    const verdict = this.invites.claim(leaf.cid);
    if (verdict === 'ok') {
      // On the disk before anyone is let in with it: a use this device could forget would be there to spend again.
      const spent = this.records.invites.saved().then(() => true, () => false);
      this.justLetIn.set(key, { spent });
      if (!(await spent)) {
        // Nobody was let in, so it isn't used. Another device may answer.
        this.justLetIn.delete(key);
        this.invites.giveBack(leaf.cid);
        return { verdict: 'unknown', inviteId: '' };
      }
      const forget = setTimeout(() => this.justLetIn.delete(key), JUST_LET_IN_MS);
      if (typeof forget.unref === 'function') forget.unref();
    }
    return { verdict, inviteId: leaf.cid };
  }

  /**
   * The invites still worth showing, newest first, never their secrets: every
   * invite in the log (made on any device) and those this device made or
   * answered. Each says whether it was taken back (`revoked`), has lapsed
   * (`expired`, listed for a week after), or is used up (`usesLeft` 0, from
   * this device's count and the members the log says it admitted).
   */
  listInvites(): InviteRecord[] {
    const now = Date.now();
    const out = new Map(this.invites.list(now).map((r) => [r.id, r]));
    const state = this.logState;
    // Only the Owner, Admins and Managers see the workspace's invites, as in a shared drive.
    if (state === null || !this.isAdmin) return [...out.values()];
    for (const i of state.invites.values()) {
      const expiresAt = i.expiresAt * 1000;
      if (expiresAt <= now - INVITE_LIFETIME_MS) continue;
      const own = out.get(i.id);
      const usesLeft = Math.max(0, Math.min(own?.usesLeft ?? i.uses, i.uses - (state.inviteUses.get(i.id)?.size ?? 0)));
      const revoked = (own?.revoked ?? false) || takenBack(state, this.rootDid, i.id, i.maker) || this.revoked.isRevoked(i.id);
      out.set(i.id, {
        ...(own ?? { id: i.id, createdAt: i.at, role: i.role, ...(i.path === undefined ? {} : { path: i.path }) }),
        expiresAt,
        usesLeft,
        revoked,
        maker: i.maker,
        ...(expiresAt <= now ? { expired: true } : {}),
      });
    }
    return [...out.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * Take an invite back. False if there was no such invite to take back.
   *
   * Only reaches an invite nobody has claimed yet. A claim already made is a
   * membership, and taking THAT back is `revokeMember`.
   *
   * The Owner's device revokes the delegation of an invite it made, as UCAN
   * does. Any other (the device that made the invite, or the Owner's or an
   * Admin's for one made elsewhere) records it in the log, where every
   * device answering a claim reads it, as a removal is.
   */
  async revokeInvite(id: string): Promise<boolean> {
    const known = this.invites.get(id);
    if (this.root === null || known?.chain === undefined) return this.uninviteInLog(id, known);
    const chain = known.chain;
    // At once, for a claim that comes meanwhile.
    const revoked = this.invites.revoke(id);
    // And as UCAN takes a delegation back, so every admin refuses it, not
    // only this one: a `/ucan/revoke` of the invite's delegation, carried in
    // the key delivery log as every revocation is.
    if (revoked && chain !== undefined) {
      try {
        const revocations = await createRevocations({ revoker: this.root, memberships: [b4a.from(chain, 'base64')], rootDid: this.rootDid });
        for (const revocation of revocations) {
          await publishRevocation(this.keyDeliveryLog, revocation);
          this.revoked.add(revocation);
        }
      } catch (error) {
        // Not taken back anywhere else: it can be asked again, rather than read as done.
        this.invites.reinstate(id);
        throw error;
      }
      // What every device refuses it by is in the log now. This device's own record of it is waited for, and is no more than that.
      await this.records.invites.saved().catch(() => {});
    }
    // Revoking the last live invite is a reason to stop being on the request
    // topic, exactly as switching requests off is.
    if (revoked) await this.syncRequestTopic();
    return revoked;
  }

  /** `revokeInvite` from a device that can't revoke the invite's delegation: a record in the log. */
  private async uninviteInLog(id: string, known: InviteRecord | undefined): Promise<boolean> {
    const signer = await this.asManager();
    await this.base.update();
    const state = membership(await systemRecords(this.base));
    // The device that made it holds its chain; anyone else must be the Owner or an Admin.
    const mine = known?.chain !== undefined || state.invites.get(id)?.maker === this.did;
    if (!mine && (await this.reach(state)) < RANK.admin) {
      throw new Error('only the device that made an invite, the Owner or an Admin can take it back');
    }
    if (known?.revoked === true || (state.uninvited.get(id) ?? []).includes(this.root ? this.rootDid : this.did)) return false;
    // A path invite's take-back names its path: a Manager given that path alone signs only with it.
    await uninvite(this.base, signer, this.rootDid, id, known?.path ?? state.invites.get(id)?.path);
    this.invites.revoke(id);
    // Taken back in the log, which every device reads as it answers: this record says no more.
    await this.records.invites.saved().catch(() => {});
    await this.syncRequestTopic();
    return true;
  }

  /** Everyone this workspace has been told is no longer a member, oldest first. */
  revokedMembers(): Revocation[] {
    return this.revoked.list();
  }

  /**
   * Everyone in the workspace, and how each got in, for the Owner's device or
   * an Admin's or Manager's.
   *
   * From the log's membership: every member admitted, by whichever device,
   * every device a member vouched for, and everyone removed (with when). On
   * the Owner's device, also the union of two records of its own, because
   * either alone misses someone: the envelopes in the folder (everyone ever
   * sealed a grant, including those admitted before this device kept a record
   * of how) and the admission record (everyone let in since, including one
   * whose delivery failed partway, who has a record and no envelope). A
   * removal screen that silently dropped a person would be worse than one
   * that says it does not know how they got in.
   *
   * Newest first, with anyone whose admission predates the record at the end.
   * This device itself is never listed: it cannot remove itself.
   */
  async listMembers(): Promise<Member[]> {
    if (this.root === null) await this.asManager();
    const dids = new Set<Did>();
    if (this.root !== null) {
      const { envelopes } = await readBundleFolder(this.folder);
      for (const envelope of envelopes) dids.add(envelope.recipient);
      for (const record of this.members.toJSON()) dids.add(record.did);
    }

    const revokedAt = new Map(this.revoked.list().map((r) => [r.subject, r.at * 1000]));
    await this.base.update();
    const state = membership(await systemRecords(this.base));
    const { writers, via } = state;
    for (const did of [...state.members, ...state.removed]) dids.add(did);
    // Devices a member vouched for: no envelope here, since that member made it.
    for (const device of via.keys()) dids.add(device);
    dids.delete(this.did);
    dids.delete(this.rootDid);
    // When each joined: its first admission the log dates since it was last removed (whole seconds).
    const joined = new Map<Did, number>();
    const gone = new Set<Did>();
    for (const r of await systemRecords(this.base)) {
      if (r.t === 'remove') gone.add(r.did);
      if (r.t === 'member' && r.at !== undefined && (gone.delete(r.did) || !joined.has(r.did))) joined.set(r.did, r.at * 1000);
    }
    const members: Member[] = [...dids].map((did) => {
      const record = this.members.of(did);
      const removedAt = this.revoked.removal(did) === undefined ? undefined : this.revoked.removedAt(did);
      const revoked = revokedAt.get(did) ?? (removedAt === undefined ? undefined : removedAt * 1000);
      return {
        did,
        writes: (writers.get(did)?.length ?? 0) > 0,
        role: roleOf(state, did),
        groups: groupsOf(state, did).map((g) => g.id),
        ...(via.has(did) ? { via: via.get(did)! } : {}),
        ...(record === undefined ? {} : { admission: record.admission, at: record.at }),
        ...(revoked === undefined ? {} : { revokedAt: revoked, left: revoked }),
        ...(joined.has(did) ? { joined: joined.get(did)! } : {}),
      };
    });
    return members.sort((a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity));
  }

  /**
   * Seal an envelope for `recipientDid` and deliver it by every carrier
   * `invite` uses, returning the envelope so a caller that already has a live
   * channel to that device — accepting an access request, answering an
   * invite's claim — can send it directly instead of waiting for the DHT or
   * the base. On the Owner's device, or an Admin's or a Manager's for a role
   * no higher than its own.
   */
  private async sealAndPersist(recipientDid: Did, admission: Admission, role?: Role): Promise<Envelope> {
    // What it may do: the role asked for, or the invite's, carried as the commands of its delegations.
    const admitAs = role ?? (admission.via === 'invite' ? this.invites.get(admission.inviteId)?.role : undefined) ?? 'editor';
    const path = admission.via === 'invite' ? this.invites.get(admission.inviteId)?.path : undefined;
    // Let back in after a removal: how it got in the first time no longer says how it is in now.
    if (this.members.of(recipientDid) !== undefined) {
      await this.base.update();
      if (membership(await systemRecords(this.base)).removed.has(recipientDid)) this.members.forget(recipientDid);
    }
    if (path !== undefined) return this.admitToPathByInvite(recipientDid, admission, path, admitAs);
    if (!this.root) {
      // Checked before the record below: a device that can't admit someone has let no one in.
      await this.asManager();
      await this.base.update();
      await this.mayReach(membership(await systemRecords(this.base)), recipientDid, admitAs);
      if (!(await this.mints(admitAs))) throw new Error(`this device can't make a grant for the role ${admitAs}`);
    }
    // Recorded before the seal rather than after: a device that is admitted and
    // then fails partway through delivery is still someone this workspace let
    // in, and an admin looking for them must be able to find them.
    this.members.record(recipientDid, admission);
    // The log says who is a member; this, how they got in. Where it can't be kept, they are let in all the same.
    await this.records.members.saved().catch(() => {});
    const envelope = await this.admitAndDeliver(recipientDid, admitAs, admission.via === 'invite' ? admission.inviteId : undefined);
    // Link carrier: the grant records a device finds from the link alone.
    // Network-bound, so the invite does not wait for it.
    if (this.publishesGrants()) this.publishGrantsInBackground();
    if (envelope === null) throw new Error(`this device can't make a grant for the role ${admitAs}`);
    return envelope;
  }

  /**
   * Admit the device that claimed a path invite: a member of that path alone
   * (`scoped`), named with the invite so every device counts the use, and the
   * path's grant, whose envelope (carrying K0) is what it opens the workspace
   * with.
   */
  private async admitToPathByInvite(did: Did, admission: Admission, path: string, role: Role): Promise<Envelope> {
    if (role === 'admin') throw new Error('an Admin is given the whole workspace, never a path');
    if (did === this.did) throw new Error('a device cannot admit itself');
    this.members.record(did, admission);
    await this.records.members.saved().catch(() => {});
    const inviteId = admission.via === 'invite' ? admission.inviteId : undefined;
    await admitMember(this.base, await this.asManager(), this.rootDid, did, role, inviteId, { scoped: true, path });
    await this.shareWithMember(path, did, role);
    const grant = (await systemRecords(this.base)).find((r): r is Extract<SystemRecord, { t: 'grant'; to: Did }> => r.t === 'grant' && r.to === did && r.path === path);
    const envelope = grant === undefined ? null : decodeDelivery(b4a.from(grant.envelope, 'base64'));
    if (envelope === null) throw new Error('the workspace didn’t take the path’s grant');
    return envelope;
  }

  /**
   * Admit `did` as `role`: the record in the base, which the member's own
   * signed join is checked against (multi-writer plan § 6), then its grant,
   * sealed by this device and delivered in the base, where every member
   * replicates it; on the root's device, kept in the folder too (the offline
   * carrier, and what the grant records a link finds are made from). Null
   * when this device can't make that grant: an Admin's or the Owner's device
   * delivers it on sight.
   */
  private async admitAndDeliver(did: Did, role: Role, invite?: string): Promise<Envelope | null> {
    const signer = await this.asManager();
    if (did === this.did) throw new Error('a device cannot admit itself');
    await this.base.update();
    await this.mayReach(membership(await systemRecords(this.base)), did, role);
    const envelope = (await this.mints(role))
      ? await createEnvelope(
          { did, resource: this.resource, key: this.k0, role },
          this.root ?? (await this.devicePrincipal()),
          ...(this.root ? [] : [this.membership()]),
        )
      : null;
    if (this.root && envelope) {
      // Offline carrier: add to the folder bundle.
      await updateBundleFolder(this.folder, (bundle) => void bundle.envelopes.push(envelope));
      this.folderGrants = null;
    }
    this.delivering.add(did);
    try {
      // Naming the invite it claimed, if any: every device then counts that use.
      await admitMember(this.base, signer, this.rootDid, did, role, invite);
      // The live carrier, after the record: the log takes a grant only for a member.
      if (envelope) await this.deliver(envelope);
    } finally {
      this.delivering.delete(did);
    }
    return envelope;
  }

  // -------------------------------------------------------------------------
  // Access requests (docs/permissions/join-by-link.md § Requesting access)
  // -------------------------------------------------------------------------

  /** Whether this device is currently answering requests to join. Always false for a Collaborator or a Viewer. */
  get requestsEnabled(): boolean {
    return this.requestHolder?.on ?? false;
  }

  /**
   * Start or stop answering requests to join.
   *
   * On: this device announces the workspace's request topic, so a device
   * with only the link can find it and ask. Off: the topic is left, so no new
   * request can reach this device, and every request already waiting is
   * ended as `'gone'` — nothing here decides *for* the person; it only stops
   * offering a decision on requests nobody will now see.
   */
  async setRequestsEnabled(enabled: boolean): Promise<void> {
    if (this.requestHolder === null) {
      throw new Error('only the Owner, an Admin or a Manager of this workspace can answer requests to join');
    }
    if (enabled && this.root === null) {
      await this.asManager();
      await this.base.update();
      if ((await this.reach(membership(await systemRecords(this.base)))) < RANK.manager) {
        throw new Error('only the Owner, an Admin or a Manager of this workspace can answer requests to join');
      }
    }
    if (enabled === this.requestHolder.on) return;
    this.requestHolder.on = enabled;
    if (!enabled) this.requestHolder.inbox?.clear();
    await this.syncRequestTopic();
  }

  /**
   * Be reachable again for invites this device minted in an earlier session.
   *
   * An invite lasts seven days and an app does not. Without this, minting one
   * and then quitting leaves it live in the store and unanswerable on the
   * network: the link a person was given goes nowhere, and nothing says so at
   * either end — the holder waits, and the admin believes they shared it.
   *
   * Requests are deliberately NOT resumed the same way. Whether this device
   * takes requests to join is a switch a person set, and a switch that turns
   * itself back on at launch is not a switch. An invite is the opposite: it
   * was handed to someone with a promise attached, and honouring it until it
   * lapses is the whole of what was promised.
   */
  private async resumeAnsweringInvites(): Promise<void> {
    await this.syncRequestTopic();
  }

  /** The same, without holding up whoever opened the workspace. Never rejects: an unhandled rejection aborts Bare. */
  private resumeAnsweringInvitesInBackground(): void {
    this.resumeAnsweringInvites().catch((e: unknown) => {
      // eslint-disable-next-line no-console
      console.warn(`[workspace] could not take requests and invites: ${e instanceof Error ? e.message : String(e)}`);
    });
  }

  /**
   * Be on the request topic exactly while there is something to answer there.
   *
   * Two doors open onto it and either is reason enough: requests being on, or
   * an invite still live that this device can answer: its own, or one the
   * log names. Being there is what makes this device FINDABLE —
   * answering a claim is no use if nothing can reach it to claim — and
   * leaving when neither holds is what stops a workspace announcing itself to
   * strangers for longer than it meant to.
   */
  private async syncRequestTopic(): Promise<void> {
    const wanted = (this.requestHolder?.on ?? false) || this.invites.hasAnswerable() || answersLogInvites(this.requestHolder);
    if (wanted === this.onRequestTopic) return;
    this.onRequestTopic = wanted;
    const topic = requestTopicForRoot(this.rootDid);
    if (wanted) await this.runtime.joinTopic(topic);
    else await this.runtime.leaveTopic(topic).catch(() => {});
  }

  /** Requests currently waiting to be answered, oldest first. */
  listRequests(): PendingRequest[] {
    return this.requestHolder?.inbox?.list() ?? [];
  }

  /** Accept or decline a waiting request. Accepting seals and sends the grant. */
  async respondToRequest(id: string, decision: 'accept' | 'decline'): Promise<void> {
    if (this.requestHolder?.inbox === null || this.requestHolder === null) {
      throw new Error('no requests are pending');
    }
    if (decision === 'accept') await this.requestHolder.inbox.accept(id);
    else this.requestHolder.inbox.decline(id);
  }

  /** Hear a request arrive: both nonces are in, so it has a code to show. */
  onRequest(cb: (request: PendingRequest) => void): () => void {
    this.requestListeners.add(cb);
    return () => this.requestListeners.delete(cb);
  }

  /** Hear a request stop being pending, and why. */
  onRequestEnded(cb: (id: string, reason: RequestEnded) => void): () => void {
    this.requestEndedListeners.add(cb);
    return () => this.requestEndedListeners.delete(cb);
  }

  // -------------------------------------------------------------------------
  // Forms (forms.ts; workspace-protocol#166)
  // -------------------------------------------------------------------------

  /**
   * Publish one of a table's form views, or publish it again with what has
   * changed: its definition (the `.table` library's FormDefinition) and who
   * may send. From someone who manages the table's path. A form already
   * published keeps its sealing key while the table's editors' key stays the
   * same, and gets a new one after it moves on.
   */
  async publishForm(input: { path: string; form: string; definition: Record<string, unknown>; senders: FormSenders }): Promise<void> {
    const actor = await this.actor();
    const covering = await editorsKey(actor, input.path);
    this.ring = null;
    const before = await this.formRecords();
    const now = formsIn(before).get(formKey(input.path, input.form));
    const same = now?.t === 'form' && now.sealer.under.id === covering.ref.id && now.sealer.under.epoch === covering.ref.epoch;
    const sealer = same ? now.sealer : newSealer(randomBytesOf, covering);
    const at = Date.now();
    const said = b4a.from(JSON.stringify(input.definition));
    if (said.byteLength > MAX_DEFINITION_BYTES) throw new Error('that form is too long to publish');
    const closes = closesOf(input.definition);
    const refs = await this.putValues([said], { path: input.path, for: 'members' });
    const asks = { definition: runsOf(refs), ...(closes === null ? {} : { closes }), ...(onePerMember(input.definition) ? { one: true } : {}) };
    const senders = JSON.parse(JSON.stringify(input.senders)) as FormSenders;
    const { ucan, self } = await signedOrSelf(actor.signer, actor.rootDid, FORM_PUBLISH, { path: input.path, form: input.form, ...asks, senders, sealer, at });
    await appendManaging(this.base, { t: 'form', ucan, ...(self ? { self } : {}) });
    await this.base.update();
    const after = formsIn(await this.formRecords()).get(formKey(input.path, input.form));
    if (after?.t !== 'form' || JSON.stringify(after.definition) !== JSON.stringify(asks.definition)) {
      await this.requireValues().forget(refs);
      throw new Error('the workspace didn’t take that form: only someone who manages its table can publish it');
    }
  }

  /** Take a form back: nobody sends to it from now on. Entries already sent stay. */
  async unpublishForm(path: string, form: string): Promise<void> {
    const actor = await this.actor();
    const { ucan, self } = await signedOrSelf(actor.signer, actor.rootDid, FORM_PUBLISH, { path, form, unpublish: true, at: Date.now() });
    await appendManaging(this.base, { t: 'form', ucan, ...(self ? { self } : {}) });
    await this.base.update();
    if (formsIn(await this.formRecords()).get(formKey(path, form))?.t === 'form') throw new Error('the workspace didn’t take that form back: only someone who manages its table can');
  }

  /** What a form asks, or null while that hasn't come: 'change' says when it does. */
  private async asked(r: FormRecord): Promise<Record<string, unknown> | null> {
    const ref = readRuns(r.definition)?.[0];
    if (ref === undefined || this.values === null) return null;
    const [value] = await this.readValues([ref]);
    if (value!.state === 'waiting') this.formAwaited = true;
    if (value!.state !== 'here' || value!.for !== 'members') return null;
    try {
      const said: unknown = JSON.parse(b4a.toString(value!.bytes));
      return typeof said === 'object' && said !== null && !Array.isArray(said) ? (said as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  /** A form as published now, for whoever manages its table: null when it isn't, or what it asks hasn't come ('change' says when it does). */
  async publishedForm(path: string, form: string): Promise<PublishedForm | null> {
    await this.base.update();
    const now = formsIn(await this.formRecords()).get(formKey(path, form));
    const definition = now?.t === 'form' ? await this.asked(now) : null;
    return now?.t === 'form' && definition !== null ? { path, form, definition, senders: now.senders, by: now.by, at: now.at } : null;
  }

  /** Every form published in the workspace now, for the devices that read their tables and turn entries into rows. One whose questions haven't come is left out until they do ('change'). */
  async publishedForms(): Promise<PublishedForm[]> {
    await this.base.update();
    const out: PublishedForm[] = [];
    for (const r of formsIn(await this.formRecords()).values()) {
      const definition = r.t === 'form' ? await this.asked(r) : null;
      if (r.t === 'form' && definition !== null) out.push({ path: r.path, form: r.form, definition, senders: r.senders, by: r.by, at: r.at });
    }
    return out;
  }

  /** Who an answer sent from here is from, as the log has it: this device, or the root on the Owner's own, which is no member. */
  private sendsAs(): Did {
    return this.root ? this.rootDid : this.did;
  }

  /** The forms this device's member may send to, with how many it has sent to each. One whose questions haven't come is left out until they do ('change'). */
  async formsFor(): Promise<FormToSend[]> {
    await this.base.update();
    const records = await this.formRecords();
    const state = membership(records);
    const as = this.sendsAs();
    const me = state.via.get(as) ?? as;
    const out: FormToSend[] = [];
    for (const r of formsIn(records).values()) {
      if (r.t !== 'form' || !maySend(state, r.senders, as, this.rootDid)) continue;
      const sent = (records as readonly FormsRecord[]).filter((e) => e.t === 'form-entry' && e.path === r.path && e.form === r.form && e.author === me).length;
      const definition = await this.asked(r);
      if (definition === null) continue;
      const closes = r.closes ?? null;
      const one = r.one === true;
      out.push({ path: r.path, form: r.form, definition, closes, onePerMember: one, sent, canSend: (closes === null || Date.now() <= closes) && !(one && sent > 0) });
    }
    return out;
  }

  /**
   * Send an entry (the `.table` library's FormEntry: its `id` and `at` are the
   * entry's) to a form this device's member may send to. Sealed so that only
   * the table's readers open it; this device can't read it back.
   */
  async sendFormEntry(input: { path: string; form: string; entry: Record<string, unknown> }): Promise<{ entry: string }> {
    const id = input.entry.id;
    if (typeof id !== 'string' || !ENTRY_ID.test(id)) throw new Error('an entry needs an id of 16 to 64 letters, digits, - or _');
    const at = typeof input.entry.at === 'string' ? Date.parse(input.entry.at) : NaN;
    if (!Number.isFinite(at)) throw new Error('an entry needs the time it was made');
    await this.base.update();
    const records = await this.formRecords();
    const now = formsIn(records).get(formKey(input.path, input.form));
    if (now?.t !== 'form') throw new Error('that form isn’t open for entries');
    if (!maySend(membership(records), now.senders, this.sendsAs(), this.rootDid)) throw new Error('this form doesn’t take entries from you');
    const actor = await this.actor();
    // Each answer a value of its own, in this device's values log: the record says where, and nothing of what.
    const refs = await this.putValues(entryValues(input.entry), { path: input.path, for: { to: [now.sealer.did] } });
    const args = { path: input.path, form: input.form, entry: id, values: runsOf(refs), sealer: now.sealer.did, at: dayOf(at) };
    const { ucan, self } = await signedOrSelf(actor.signer, actor.rootDid, FORM_SUBMIT, args);
    await appendManaging(this.base, { t: 'form-entry', ucan, ...(self ? { self } : {}) });
    await this.base.update();
    const kept = (await this.formRecords()).some((r) => r.t === 'form-entry' && r.path === input.path && r.form === input.form && r.entry === id && JSON.stringify(r.values) === JSON.stringify(args.values));
    if (!kept) {
      await this.requireValues().forget(refs);
      throw new Error('the workspace didn’t take that entry: the form may be closed, or take one entry each');
    }
    return { entry: id };
  }

  /**
   * The entries sent to the forms on `path` that no device has made a row of
   * yet, opened: for a device that edits the table. Entries it can't open are
   * left out, and so are those whose answers haven't all arrived: `onValues`
   * says when they have.
   */
  async formEntries(path: string): Promise<OpenedFormEntry[]> {
    await this.base.update();
    if (this.values === null) return [];
    await this.values.follow();
    const records = (await this.formRecords()) as readonly FormsRecord[];
    const ring = await this.keyring();
    const taken = new Set(records.filter((r) => r.t === 'form-taken' && r.path === path).map((r) => formKey(r.form, (r as { entry: string }).entry)));
    const sealers = new Map<Did, Uint8Array | null>();
    const secretOf = (r: FormEntryRecord): Uint8Array | null => {
      if (!sealers.has(r.sealer)) {
        const made = records.find((f): f is FormRecord => f.t === 'form' && f.path === r.path && f.form === r.form && f.sealer.did === r.sealer);
        sealers.set(r.sealer, made ? openSealer(made.sealer, ring) : null);
      }
      return sealers.get(r.sealer) ?? null;
    };
    const current = formsIn(records as readonly SystemRecord[]);
    const out: OpenedFormEntry[] = [];
    for (const r of records) {
      if (r.t !== 'form-entry' || r.path !== path || taken.has(formKey(r.form, r.entry))) continue;
      const secretKey = secretOf(r);
      const refs = readRuns(r.values);
      if (secretKey === null || refs === null) continue;
      const parts = await Promise.all(refs.map((ref) => this.values!.read(ref, ring, [{ did: r.sealer, secretKey }])));
      const read = parts.every((p) => p.state === 'here') ? entryOf(parts.map((p) => (p as { bytes: Uint8Array }).bytes)) : null;
      if (read === null) continue;
      const form = current.get(formKey(path, r.form));
      const closes = form?.t === 'form' ? (form.closes ?? null) : null;
      out.push({ path, form: r.form, entry: r.entry, author: r.author, device: r.device, at: r.at, value: read.entry, late: closes !== null && r.at > closes, refs: refs.map((ref, i) => ({ field: read.fields[i]!, ref })) });
    }
    return out;
  }

  /** Say an entry became a row of its table, so no other device adds it again. From a device that edits the table. */
  async entryTaken(path: string, form: string, entry: string): Promise<void> {
    const actor = await this.actor();
    const { ucan, self } = await signedOrSelf(actor.signer, actor.rootDid, FORM_TAKE, { path, form, entry });
    await appendManaging(this.base, { t: 'form-taken', ucan, ...(self ? { self } : {}) });
    await this.base.update();
  }

  // -------------------------------------------------------------------------
  // Erasing for good (erase.ts)
  // -------------------------------------------------------------------------

  /** Whether this device's member may erase from `path`: anything by choice, for whoever manages it; an answer past its last day, or whose sender asks, for whoever edits it. */
  async mayErase(path: string, reason: EraseReason = 'chosen'): Promise<boolean> {
    if (this.root) return true;
    return pathRank(membership(await this.formRecords()), this.rootDid, this.did, path) >= (reason === 'chosen' ? RANK.manager : RANK.editor);
  }

  /** Which of these rows of the table at `path` may not be erased for now, whoever asks and whatever their time. */
  async keptBack(path: string, rows: readonly string[]): Promise<string[]> {
    return rows.filter((row) => isKeptBack(path, row));
  }

  /**
   * Erase from the table at `path`: `what`, or all of it (`whole`). For good, on
   * every device, whoever wrote it. `then` is an entry, as `write` takes one,
   * that ends the values it was in: it goes into the log with the record, or
   * neither does. Returns the record's name.
   */
  async erase(
    input: { path: string; reason: EraseReason; at?: number; what?: readonly ErasedThing[]; whole?: true; waits?: true; request?: string },
    then?: { entry: Uint8Array } & WriteOptions,
  ): Promise<string> {
    const actor = await this.actor();
    await this.base.update();
    const path = input.path;
    if (!this.root && pathRank(membership(await this.formRecords()), this.rootDid, this.did, path) < (input.reason === 'chosen' ? RANK.manager : RANK.editor)) throw new Error(NOT_YOURS_TO_ERASE);
    const args: Record<string, unknown> = { path, reason: input.reason, at: dayOf(input.at ?? Date.now()), ...(input.whole ? { whole: true } : {}), ...(input.waits ? { waits: true } : {}) };
    if (!input.whole) {
      const under = await keyForWrite(actor, [path]);
      this.ring = null;
      if (under === null) throw new Error(NO_CONTENT_KEY_YET);
      args.sealed = sealErased({ what: [...(input.what ?? [])], ...(input.request === undefined ? {} : { request: input.request }) }, under);
    }
    // Made before the record that says so: whatever has to be asked of the log first is asked, and the two go in as one.
    const block = then === undefined ? null : await this.endingEntry(then.entry, then);
    const { ucan, self } = await signedOrSelf(actor.signer, actor.rootDid, ERASE, args);
    const record = { t: 'erase', ucan, ...(self ? { self } : {}) };
    if (block === null) await appendManaging(this.base, record);
    else await appendWithEntry(this.base, record, block);
    this.scheduleFlush();
    await this.base.update();
    const box = (args.sealed as { box?: string } | undefined)?.box;
    const kept = [...(await this.formRecords())].reverse().find((r) => r.t === 'erase' && r.path === path && r.sealed?.box === box && r.whole === input.whole);
    if (kept?.t !== 'erase') throw new Error('the workspace didn’t take that: nothing was erased');
    return kept.cid;
  }

  /**
   * Give answers in the table at `path` another last day. From whoever may erase from it by choice: a sooner day given
   * by anybody else, in the table's own changes, counts for nothing, and nor does a later one.
   */
  async setAnswerDays(path: string, days: readonly AnswerDays[]): Promise<void> {
    if (!(await this.mayErase(path))) throw new Error(NOT_YOURS_TO_ERASE);
    for (let i = 0; i < days.length; i += MOST_ERASED) {
      const actor = await this.actor();
      const under = await keyForWrite(actor, [path]);
      this.ring = null;
      if (under === null) throw new Error(NO_CONTENT_KEY_YET);
      const { ucan, self } = await signedOrSelf(actor.signer, actor.rootDid, ANSWER_DAYS, { path, sealed: sealAnswerDays(days.slice(i, i + MOST_ERASED), under) });
      await appendManaging(this.base, { t: 'answer-days', ucan, ...(self ? { self } : {}) });
    }
    this.scheduleFlush();
    await this.base.update();
  }

  /** Erase an answer this device's member sent to a form published to members. Whoever they are now, it is theirs to erase. */
  async eraseSent(path: string, entry: string): Promise<void> {
    const actor = await this.actor();
    const { ucan, self } = await signedOrSelf(actor.signer, actor.rootDid, ERASE_OWN, { path, entry, at: dayOf(Date.now()) });
    await appendManaging(this.base, { t: 'erase', own: true, ucan, ...(self ? { self } : {}) });
    this.scheduleFlush();
    await this.base.update();
    if (!(await this.formRecords()).some((r) => r.t === 'erase' && r.entry === entry && r.path === path)) throw new Error('that isn’t an answer you sent');
  }

  /** Each erasure's record as it was opened and checked, by its name. */
  private readonly erasuresOpened = new Map<string, Said>();

  /** What was erased for good, as far as this device can read it, and the answers given another last day. Null where `stamp`, from last time, is still the one: nothing has changed. */
  async erasures(stamp?: string): Promise<{ stamp: string; erasures: Erasure[]; days: Array<AnswerDays & { path: string }> } | null> {
    const records = await this.formRecords();
    const ring = await this.keyring();
    const erasures = await erasuresIn(records, ring, this.rootDid, this.base.localWriterKey, this.erasuresOpened);
    const days = answerDaysIn(records, ring);
    const now = b4a.toString(sha256(b4a.from(`${erasures.map((e) => `${e.cid}${e.done ? '+' : ''}`).join()} ${days.length}`)), 'hex').slice(0, 32);
    return now === stamp ? null : { stamp: now, erasures, days };
  }

  /**
   * How far each erasure has got, for whoever manages its table, whoever made it, and the member whose own answer it is.
   * Read again as the log changes, and as devices come and go (`onStatus`).
   */
  async erasureProgress(): Promise<ErasureProgress[]> {
    await this.met.ready();
    const records = await this.formRecords();
    const owner = [...records].reverse().find((r) => r.t === 'person' && r.key === this.base.key);
    const self = this.root ? this.rootDid : this.did;
    return erasureProgress(records, { root: this.rootDid, self, ...(owner?.t === 'person' ? { ownerDevice: owner.did } : {}), seen: this.met.seen });
  }

  /** Say that this device has carried these out: refused while a value the log says is over is still in its stores or its folder. */
  async eraseDone(cids: readonly string[]): Promise<void> {
    if (this.values !== null && !(await this.values.clearedAll())) throw new Error('what was erased is still in this workspace’s folder, which can’t be written to');
    for (let i = 0; i < cids.length; i += MOST_DONE) {
      const actor = await this.actor();
      const { ucan, self } = await signedOrSelf(actor.signer, actor.rootDid, ERASE_DONE, { of: cids.slice(i, i + MOST_DONE) });
      await appendManaging(this.base, { t: 'erase-done', ucan, ...(self ? { self } : {}) });
    }
    this.scheduleFlush();
    await this.base.update();
  }

  /** The answers a member sent by name, whichever of their devices sent them, and the day of each: this device's own member's, where nobody is named. */
  async sentBy(did?: Did): Promise<Array<{ path: string; form: string; entry: string; at: number }>> {
    const records = await this.formRecords();
    const self = this.root ? this.rootDid : this.did;
    const who = did ?? membership(records).via.get(self) ?? self;
    return records.flatMap((r) => (r.t === 'form-entry' && (r.author === who || r.device === who) ? [{ path: r.path, form: r.form, entry: r.entry, at: r.at }] : []));
  }

  /** Where the answers members sent under these ids are, as they sent them: what is over with an answer that is erased. */
  async sentValues(entries: readonly string[]): Promise<Array<{ path: string; entry: string; refs: ValueRef[] }>> {
    const wanted = new Set(entries);
    return (await this.formRecords()).flatMap((r) => (r.t === 'form-entry' && wanted.has(r.entry) ? [{ path: r.path, entry: r.entry, refs: readRuns(r.values) ?? [] }] : []));
  }

  private async formRecords(): Promise<SystemRecord[]> {
    return systemRecords(this.base);
  }

  // -------------------------------------------------------------------------
  // Data
  // -------------------------------------------------------------------------

  /**
   * Append an entry to the workspace's data log, sealed under a content key
   * (#186). `paths` are what it touches (a move: both ends); none means the
   * workspace as a whole. Every device drops a block whose writer can't edit
   * all of them. With `readers`, the entry is only added, never read back by
   * its writer: it is sealed under a key made for it and boxed to each reader
   * (a form's answer), and its writer needs only to add on its paths. With
   * `editors`, it is sealed to those who edit its one path, and no viewer.
   *
   * `values` are the values it brings (`putValues`): no other device asks for
   * one, or has it, until an entry says so. An entry that brings any names
   * their path. `clears` erases values, and `replaces` ends some that this
   * entry's `values` stand for now, as `clearValues` and `sealValuesAgain` do
   * with an entry of their own. `moved`: the tables and folders this entry
   * moves, so that their values go with them. `made`: it makes the table it
   * names. Both are in the open, so every device knows where a table that was
   * at a path is.
   */
  async write(entry: Uint8Array, opts: WriteOptions = {}): Promise<void> {
    await this.dataLog.append(await this.endingEntry(entry, opts));
    this.scheduleFlush();
  }

  private async endingEntry(entry: Uint8Array, opts: WriteOptions): Promise<Uint8Array> {
    const { values = [], clears = [], replaces = [], moved = [] } = opts;
    const made = opts.made ? { made: true } : {};
    if (values.length > 0 && !opts.paths?.length) throw new Error('an entry that brings values names the path they are on');
    if (clears.length + replaces.length === 0) return this.sealedEntry(entry, opts, { ...made, ...valuesHeader({ values, moved }) });
    const { paths, latest } = await this.ending([...clears, ...replaces.map((r) => r.from)], opts.paths);
    return this.sealedEntry(entry, { ...opts, paths }, { ...made, ...valuesHeader({ values, clears, replaces: replaces.map((r) => ({ from: latest(r.from), to: r.to })), moved }) });
  }

  /** What an entry that ends these values has to name: every path they are on. And each as it was last sealed. */
  private async ending(ended: readonly ValueRef[], also: readonly string[] = []): Promise<{ paths: string[]; latest(ref: ValueRef): ValueRef }> {
    const values = this.requireValues();
    if (!this.writable) throw new Error(NOT_YET_A_WRITER);
    await values.follow();
    const paths = new Set(also);
    for (const ref of ended) {
      const on = values.pathsOf(ref);
      if (on === null) throw new Error('no entry has brought that value yet');
      for (const p of on) paths.add(p);
    }
    return { paths: [...paths], latest: (ref) => values.latest(ref) ?? ref };
  }

  private async append(entry: Uint8Array, opts: Parameters<Workspace['sealedEntry']>[1], more: Record<string, unknown>): Promise<void> {
    await this.dataLog.append(await this.sealedEntry(entry, opts, more));
    this.scheduleFlush();
  }

  /** An entry as its block in the log, sealed for whom it is for. */
  private async sealedEntry(entry: Uint8Array, opts: { paths?: readonly string[]; readers?: readonly Did[]; group?: string; editors?: boolean }, more: Record<string, unknown>): Promise<Uint8Array> {
    // What this device writes is in the next read, even the first.
    this.hasRead = true;
    const paths = opts.paths ?? [];
    if (!paths.every(isWorkspacePath)) throw new Error('a document entry names a path that isn’t one in a workspace');
    if (opts.group !== undefined) {
      // Sealed under the group's key (groups.ts): only its members read it.
      const { ref, key } = await this.groupKey(opts.group);
      return sealBlock(entry, ref, key, paths, more);
    } else if (opts.editors) {
      if (paths.length !== 1) throw new Error('an entry sealed to a path’s editors names that one path');
      const { ref, key } = await editorsKey(await this.actor(), paths[0]!);
      this.ring = null;
      return sealBlock(entry, ref, key, paths, more);
    } else if (opts.readers) {
      return sealBlockTo(entry, opts.readers, paths, randomBytesOf, more);
    } else {
      // The narrowest key this device holds that covers every path (a file's, a folder's, else the root's),
      // at a new epoch first when a removal calls for one: K0 alone opens none.
      const current = await keyForWrite(await this.actor(), paths);
      this.ring = null;
      if (current === null) throw new Error(NO_CONTENT_KEY_YET);
      return sealBlock(entry, current.ref, current.key, paths, more);
    }
  }

  /**
   * Write the log's portable copy into the folder, shortly after a write.
   *
   * The transport form under `.workspace/store/v1/` is what makes the folder
   * self-contained — invariant 5: a `cp -R` must produce a valid workspace.
   * It used to be written only by `close()`, and nothing closes a workspace:
   * quitting terminates the child, and since workspaces became live by default
   * they are not closed at all. Folders were left with a manifest and no log,
   * which opens as a workspace with no documents rather than failing (#341).
   *
   * Debounced rather than written per append. A flush replicates the whole log
   * into a capture replica, so doing it per keystroke would be wasteful; a
   * couple of seconds of quiet means the folder trails the log by seconds
   * instead of by a session.
   *
   * Failures are swallowed for the same reason `close()` swallows them: a
   * read-only or full folder must not break writing. The difference is that
   * the next write schedules another attempt, so a transient failure heals
   * rather than persisting until close.
   */
  private scheduleFlush(): void {
    if (this.closed) return;
    if (!this.runtime.flushLogToDir) return;
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (this.closed) return;
      void this.flushStore().catch(() => {
        // See above: the working store still holds everything, and the next
        // write tries again.
      });
    }, FLUSH_DEBOUNCE_MS);
    // Never hold the process open for a flush. Node and Bare both honour
    // unref; a host without it simply keeps its usual timer semantics.
    (this.flushTimer as unknown as { unref?: () => void }).unref?.();
  }

  /** Read all entries, decrypted. */
  async entries(): Promise<Uint8Array[]> {
    return (await this.authoredEntries()).entries.map((e) => e.bytes);
  }

  /**
   * Every entry, decrypted, with the writer key whose log it came from (absent
   * where the view didn't record one), and this device's own writer key.
   */
  async authoredEntries(): Promise<{ entries: Array<{ bytes: Uint8Array; by?: LogKey }>; writerKey: LogKey; unreadable?: number }> {
    // How far to read depends on whether a block could still arrive.
    //
    // A replicating peer MUST wait: hypercore cores are sparse, so a freshly
    // announced block is known-of before it is held, and `get()` fetching it
    // is the whole mechanism by which sync delivers anything. Stopping at the
    // downloaded prefix there would report an empty workspace whenever the
    // read raced the transfer.
    //
    // A local-only log must NOT wait: nobody can ever supply the block, so
    // `get()` past the verified prefix never returns. That is the shape a
    // folder with a corrupt or missing transport message hydrates into — and
    // stopping is also the right ANSWER, not merely the terminating one,
    // since a tail that failed verification must not fold in.
    await this.readThrough();
    const out: Array<{ bytes: Uint8Array; by?: LogKey }> = [];
    // An entry sealed under a key this device doesn't hold is left out and counted, never handed on as bytes.
    let unreadable = 0;
    for (const read of this.readCache) {
      if (read.bytes === null) unreadable++;
      else out.push({ bytes: read.bytes, ...(read.by === undefined ? {} : { by: read.by }) });
    }
    return { entries: out, writerKey: this.base.localWriterKey, ...(unreadable > 0 ? { unreadable } : {}) };
  }

  /** The last `n` entries that other devices wrote, the newest first: what they say of the day, say, for a device that can't be sure of its own clock. */
  async lastFromOthers(n: number): Promise<Uint8Array[]> {
    await this.readThrough();
    const out: Uint8Array[] = [];
    for (let i = this.readCache.length - 1; i >= 0 && out.length < n; i--) {
      const { bytes, by } = this.readCache[i]!;
      if (bytes !== null && by !== undefined && by !== this.base.localWriterKey) out.push(bytes);
    }
    return out;
  }

  /**
   * The entries from block `from` on, for a reader that holds those before
   * it: read from where it left off, never the whole log again on every
   * change. `epoch` is the one this returned last; what was rewritten since
   * (the view reordered, an entry this device couldn't open now opening, or
   * the reverse) makes the reply start lower, at the first block rewritten,
   * and the reader drops what it holds from there. A reader with no epoch
   * (one from before this engine started) is trusted only up to what can't
   * have changed: the signed prefix, and before the first entry it couldn't
   * open. `final` is where a reader may keep its place across restarts.
   */
  async entriesSince(from: number, epoch?: string): Promise<EntriesSince> {
    await this.readThrough();
    const held = this.readCache.length;
    let start = Math.max(0, Math.min(Math.floor(from), held));
    const final = this.finalLength();
    const [instance, n] = epoch === undefined ? [null, NaN] : epoch.split(':');
    if (instance !== this.readInstance) {
      start = Math.min(start, final);
    } else {
      const at = Number(n);
      const oldest = this.rewrites[0]?.epoch ?? this.readEpoch + 1;
      // Rewrites older than those remembered: everything.
      if (at + 1 < oldest && at < this.readEpoch) start = 0;
      for (const r of this.rewrites) if (r.epoch > at) start = Math.min(start, r.from);
    }
    const entries: EntriesSince['entries'] = [];
    let unreadable = 0;
    for (let i = start; i < held; i++) {
      const read = this.readCache[i]!;
      if (read.bytes === null) unreadable++;
      else entries.push({ i, bytes: read.bytes, ...(read.by === undefined ? {} : { by: read.by }) });
    }
    return { from: start, epoch: `${this.readInstance}:${this.readEpoch}`, length: held, final, entries, writerKey: this.base.localWriterKey, ...(unreadable > 0 ? { unreadable } : {}) };
  }

  /** Decrypted entries by view block, as far as read: `bytes` null for one sealed under a key this device doesn't hold. */
  private readCache: Array<{ sealed: Uint8Array; bytes: Uint8Array | null; by?: LogKey }> = [];
  /** The keyring the cache was opened with: a new one may open more, or fewer. */
  private readRing: Keyring | null = null;
  /** This engine's run, so an epoch from another run is never mistaken for one of this. */
  private readonly readInstance = b4a.toString(randomBytes32().subarray(0, 6), 'hex');
  /** Moves on every rewrite of what a reader may hold; `rewrites` says where each began. */
  private readEpoch = 0;
  private readonly rewrites: Array<{ epoch: number; from: number }> = [];
  private reading: Promise<void> = Promise.resolve();
  /** Whether the log has been read since this workspace was opened. */
  private hasRead = false;

  /** What a reader holds from block `from` on is no longer so. */
  private rewritten(from: number): void {
    if (this.readCache.length > from) this.readCache.length = from;
    this.readEpoch++;
    this.rewrites.push({ epoch: this.readEpoch, from });
    if (this.rewrites.length > 256) this.rewrites.shift();
  }

  /** Where nothing before can change: the signed prefix, and before the first entry this device can't open yet. */
  private finalLength(): number {
    let final = Math.min(this.base.signedLength ?? 0, this.readCache.length);
    for (let i = 0; i < final; i++) {
      if (this.readCache[i]!.bytes === null) {
        final = i;
        break;
      }
    }
    return final;
  }

  /** The cache brought up to the view, one read at a time: only blocks not read before are decrypted. */
  private readThrough(): Promise<void> {
    const next = this.reading.then(() => this.readThroughNow());
    this.reading = next.catch(() => {});
    return next;
  }

  private async readThroughNow(): Promise<void> {
    // How far to read depends on whether a block could still arrive.
    //
    // A replicating peer MUST wait: hypercore cores are sparse, so a freshly
    // announced block is known-of before it is held, and `get()` fetching it
    // is the whole mechanism by which sync delivers anything. Stopping at the
    // downloaded prefix there would report an empty workspace whenever the
    // read raced the transfer.
    //
    // A local-only log must NOT wait: nobody can ever supply the block, so
    // `get()` past the verified prefix never returns. That is the shape a
    // folder with a corrupt or missing transport message hydrates into, and
    // stopping is also the right ANSWER, since a tail that failed
    // verification must not fold in.
    // The view is built by applying what has arrived; apply it first. Not for
    // the first read of a log this device holds: opening applied what was here
    // (`openWorkspaceLogs`), and with a peer connected this waits until all that
    // was missed while closed has arrived, so a workspace would open only then.
    // It opens as it was last known, and 'change' brings the rest.
    if (this.hasRead || this.dataLog.length === 0) await this.base.update();
    this.hasRead = true;
    const canReceive = this.runtime.replicates !== false;
    const readable = canReceive ? this.dataLog.length : (this.dataLog.contiguousLength ?? this.dataLog.length);
    if (readable < this.readCache.length) this.rewritten(readable);
    const ring = await this.keyring();
    const selves = this.selves();
    if (this.readRing !== null && ring !== this.readRing) {
      // New keys may open what couldn't be read, and a share taken back may close what could: the first that differs is a rewrite.
      for (let i = 0; i < this.readCache.length; i++) {
        const read = this.readCache[i]!;
        const now = openBlock(read.sealed, ring, selves);
        if ((now === null) !== (read.bytes === null)) {
          this.rewritten(i);
          break;
        }
        read.bytes = now;
      }
    }
    this.readRing = ring;
    for (let i = this.readCache.length; i < readable; i++) {
      const { bytes: sealed, by } = unwrapData(await this.base.get(i));
      this.readCache.push({ sealed, bytes: openBlock(sealed, ring, selves), ...(by === undefined ? {} : { by }) });
    }
  }

  /** This device's writer key: what its changes are attributed to. */
  get writerKey(): LogKey {
    return this.base.localWriterKey;
  }

  /** What each writer's device calls itself, by writer key. */
  async deviceNames(): Promise<Record<LogKey, string>> {
    await this.base.update();
    return Object.fromEntries(deviceNames(await systemRecords(this.base)));
  }

  /**
   * Give this device a name the others see beside its changes. Appended even
   * when the name is unchanged: a device that read an earlier one with a build
   * that didn't know names never reads it again, and the app calls this once
   * a session per workspace, so it costs one small record a launch. Nothing
   * before this device can write here (it names itself on its first write).
   */
  async setDeviceName(name: string): Promise<void> {
    if (!this.base.writable) return;
    await nameDevice(this.base, cleanDeviceName(name));
  }

  /**
   * This device's own grant here, base64. In a person's own workspace it is
   * the certificate: the person key saying this device is theirs.
   */
  /**
   * A separate identity for the workspace whose root is `workspaceRootDid`
   * (workspace-protocol#208): the person key used there alone, derived from
   * this workspace's root seed and that workspace's root, so it links to none
   * of the person's others and comes back from the same seed. With `device`,
   * also the certificate binding that device to it, as `setPerson` takes.
   * Only in a person's own workspace, on the device that holds its key.
   */
  async separateIdentity(workspaceRootDid: Did, device?: Did): Promise<{ person: Did; cert?: string }> {
    if (this.rootKeyPair === null) throw new Error('only the device that holds the person’s key makes a separate identity');
    const seed = workspaceSeed(this.rootKeyPair.secretKey.subarray(0, 32), workspaceRootDid, 'person');
    const principal = await principalFromSeed(seed);
    const person = principal.did() as Did;
    if (device === undefined) return { person };
    const envelope = await createEnvelope({ did: device, resource: `workspace://v1/${workspaceIdForRoot(person)}`, key: randomBytes32(), role: 'viewer' }, principal);
    return { person, cert: b4a.toString(envelope.ucan, 'base64') };
  }

  async certificate(): Promise<string> {
    const { envelopes } = await readBundleFolder(this.folder);
    const mine = [...envelopes].reverse().find((e) => e.recipient === this.did);
    if (!mine) throw new Error('this device has no grant in this workspace');
    return b4a.toString(mine.ucan, 'base64');
  }

  /**
   * Say whose device this is, to everyone in the workspace: `cert` is the
   * person's certificate for this device (`certificate()` of the person's own
   * workspace), `name` what the person goes by, and `parts`, when given, the
   * parts of their name. `apply` checks all of it on every device. Nothing
   * happens before this device can write here.
   */
  async setPerson(person: Did, cert: string, name: string, parts?: NameParts): Promise<void> {
    if (!this.base.writable) return;
    await bindPerson(this.base, await this.asDevice(), this.rootDid, person, cert, name, parts);
  }

  /**
   * Say this device is no longer anyone's, when it was: what it writes from
   * here on shows as its own, and what it wrote before keeps the person's
   * name. For a device that has been unlinked.
   */
  async clearPerson(): Promise<void> {
    if (!this.base.writable) return;
    const bound = people(await systemRecords(this.base)).devices.get(this.base.localWriterKey);
    if (bound === undefined) return;
    await unbindPerson(this.base, await this.asDevice(), this.rootDid);
  }

  /** Whose device each writer is, what each person goes by, and who each was when. */
  /**
   * The links this workspace's members have on now, from the share records
   * every member holds (workspace#1088): what each covers, how, for whom,
   * until when, and who made it. Turned off or expired, a link is not listed.
   */
  async linkShares(now = Date.now()): Promise<LinkShare[]> {
    await this.base.update();
    const records = await systemRecords(this.base);
    const on = new Map<string, LinkShare>();
    const state = membership(records);
    for (const r of records) {
      if (r.t === 'share') {
        // Only for a device the record seals it to: another sees the link is there, and can't serve it.
        // Nor one that held it and may no longer serve it: removed, or given less (its own log may not say so yet).
        const former = this.formerHoldersOf(state, r);
        const mayServe = this.accessRevoked(this.revoked.of(this.did)?.at).accessRevokedAt === undefined && !this.selves().some((self) => former.includes(self.did));
        const host = mayServe ? this.linkHost(r) : undefined;
        on.set(r.id, { id: r.id, path: r.scope.path, kind: r.scope.kind, access: r.access, expiresAt: r.expiresAt, guest: r.guest, madeBy: r.madeBy, updatedAt: r.updatedAt, ...(r.scope.also ? { also: r.scope.also } : {}), ...(r.scope.view ? { view: r.scope.view } : {}), ...(r.meet ? { meet: r.meet } : {}), ...(r.grant ? { grant: r.grant } : {}), ...(host ? { host } : {}), ...(former.length ? { formerHolders: former } : {}) });
      } else if (r.t === 'unshare') {
        on.delete(r.id);
      }
    }
    // A link is served with its own key, not its maker's membership (workspace-protocol#213), so a link whose
    // maker has been removed is taken off here, as one resting on that membership always was.
    const { removed } = state;
    return [...on.values()]
      .filter((l) => l.expiresAt === null || l.expiresAt > now)
      .filter((l) => !removed.has(l.madeBy as Did))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /**
   * The links that were turned off, or whose maker was removed, with what it takes to tell a relay so.
   * Every device that holds a link's key says it, so a relay hears it even when the device that turned the link off
   * couldn't reach it. Not expired links: a relay can't be told to forget, and a fast clock must not end one early.
   */
  async linksTurnedOff(): Promise<Array<{ id: string; meet: string; host: string }>> {
    await this.base.update();
    // Read once: a link recorded between two reads must not look turned off.
    const records = await systemRecords(this.base);
    const { removed } = membership(records);
    const forms = new Map<string, Extract<SystemRecord, { t: 'share' }>>();
    const ended = new Set<string>();
    for (const r of records) {
      if (r.t === 'share') forms.set(r.id, r);
      else if (r.t === 'unshare') ended.add(r.id);
    }
    for (const r of forms.values()) if (removed.has(r.madeBy)) ended.add(r.id);
    // Never a meeting a link that is on still uses.
    const inUse = new Set([...forms.values()].filter((r) => !ended.has(r.id)).map((r) => r.meet));
    const off: Array<{ id: string; meet: string; host: string }> = [];
    for (const r of forms.values()) {
      if (!ended.has(r.id) || !r.meet || inUse.has(r.meet)) continue;
      const host = this.linkHost(r);
      if (host !== undefined) off.push({ id: r.id, meet: r.meet, host });
    }
    return off;
  }

  async people(): Promise<People> {
    await this.base.update();
    const records = await systemRecords(this.base);
    const { devices, names, parts, writers } = people(records);
    return { devices: Object.fromEntries(devices), names: Object.fromEntries(names), parts: Object.fromEntries(parts), writers: Object.fromEntries(writers), authorship: authorship(records) };
  }

  /**
   * Make a grant for another device of the person at this one, so it can join
   * without a new invite.
   *
   * With the root key it is the ordinary grant, recorded like any admission.
   * Without it, this device passes its own grant on by one link and vouches
   * for the device in the base; that needs this device to be a writer already,
   * and the grant lasts while this device is a member.
   */
  async grantDevice(did: Did): Promise<SerialisedEnvelope> {
    if (did === this.did) throw new Error('a device needs no grant from itself');
    if (this.root) return serialiseEnvelope(await this.sealAndPersist(did, { via: 'device' }));
    if (!this.base.writable) throw new Error(NOT_YET_A_WRITER);
    const { members, removed, via } = membership(await systemRecords(this.base));
    // The workspace would not take its word for it, and the device it vouched
    // for would be left reading a workspace it can never write to.
    if (via.has(this.did)) throw new Error(LINKED_DEVICE_CANNOT_GRANT);
    const { envelopes } = await readBundleFolder(this.folder);
    const mine = [...envelopes].reverse().find((e) => e.recipient === this.did);
    if (!mine) throw new Error('this device has no grant in this workspace');
    const holder = await principalFromSeed(this.identitySecretKey.subarray(0, 32));
    const envelope = await delegateEnvelope(
      { did, resource: this.resource, key: this.k0 },
      holder,
      mine.ucan,
    );
    if (removed.has(did)) throw new Error('that device was removed from this workspace');
    if (!members.has(did)) await vouchForDevice(this.base, did, envelope.ucan);
    await this.giveRootKey(did);
    return serialiseEnvelope(envelope);
  }

  /**
   * Store binary content and return a reference small enough to put in a
   * document entry. The bytes go to the blob log, not the data log.
   */
  async writeBlob(
    content: Uint8Array,
    options: { contentType?: string; paths?: readonly string[] } = {},
  ): Promise<BlobRef> {
    const table = options.paths?.length === 1 ? tableOfAttachment(options.paths[0]!) : null;
    if (table !== null) return { ...(await this.putFile([content], { id: sha256Hex(content), size: content.byteLength }, table)), ...(options.contentType ? { contentType: options.contentType } : {}) };
    if (options.paths !== undefined && options.paths.length > 0 && this.blobStore !== null) {
      // Sealed under the key of the document that uses it, so a member given that path can add one, and nobody outside it reads it.
      const { log, seen } = await this.blobLogUnder(options.paths);
      const ref = await writeBlob(log, content, { ...(options.contentType ? { contentType: options.contentType } : {}), seen });
      return log.key === this.manifestBlobKey ? ref : { ...ref, log: log.key };
    }
    if (this.blobLog === null) {
      throw new Error(
        'this workspace has no blob log — it was created before binary content ' +
          'was supported, so images and other files cannot be stored in it',
      );
    }
    const ref = await writeBlob(this.blobLog, content, { ...options, seen: this.blobsSeen });
    // Named only when it isn't the manifest's, so the admin's references read
    // as they always have.
    return this.blobLog.key === this.manifestBlobKey ? ref : { ...ref, log: this.blobLog.key };
  }

  /** The blob log sealing under the key a write touching `paths` uses (#186), and what that key has already sealed. */
  private async blobLogUnder(paths: readonly string[]): Promise<{ log: Log; seen: Map<string, BlobRef> }> {
    if (!paths.every(isWorkspacePath)) throw new Error('a blob names a path that isn’t one in a workspace');
    const key = await keyForWrite(await this.actor(), paths);
    this.ring = null;
    if (key === null) throw new Error(NO_CONTENT_KEY_YET);
    const scope = `${scopeName(key.ref.scope)}@${key.ref.epoch}:${key.ref.id}`;
    const seen = this.blobsSeenIn.get(scope) ?? new Map<string, BlobRef>();
    this.blobsSeenIn.set(scope, seen);
    const log = contentLog(this.blobStore!, { seal: async (chunk) => sealBlock(chunk, key.ref, key.key, paths), open: this.blobKeys.open });
    return { log, seen };
  }

  // -------------------------------------------------------------------------
  // Values (values.ts; docs/format/values.md)
  // -------------------------------------------------------------------------

  private requireValues(): Values {
    if (this.values === null) throw new Error('this workspace has nowhere to keep values that can be erased');
    return this.values;
  }

  /**
   * Keep values where they can be erased, each sealed for those who may open
   * it (everyone who reads `path`, unless `for` says otherwise), and return a
   * reference to each. Name them in the entry that says what they are
   * (`write`'s `values`): until then no other device has them, and one no entry
   * ever names is cleared when the workspace next opens.
   */
  async putValues(contents: readonly Uint8Array[], opts: { path: string; for?: ValueReaders }): Promise<ValueRef[]> {
    const values = this.requireValues();
    if (contents.length === 0) return [];
    // Someone who only gives something seals it to whoever may take it; anything else is a writer's.
    if (!this.writable && opts.for !== 'members' && !(typeof opts.for === 'object' && 'to' in opts.for)) throw new Error(NOT_YET_A_WRITER);
    const under = await this.keyForValues(opts.path, opts.for ?? 'readers');
    return values.put(contents.map((c) => sealValue(c, under, this.k0)));
  }

  private async keyForValues(path: string, readers: ValueReaders): Promise<Parameters<typeof sealValue>[1]> {
    if (!isWorkspacePath(path)) throw new Error('a value is on a path in the workspace');
    if (readers === 'members') return 'members';
    if (typeof readers === 'object') return 'to' in readers ? { to: readers.to, random: randomBytesOf } : this.groupKey(readers.group);
    const actor = await this.actor();
    const key = readers === 'editors' ? await editorsKey(actor, path) : await keyForWrite(actor, [path]);
    this.ring = null;
    if (key === null) throw new Error(NO_CONTENT_KEY_YET);
    return key;
  }

  /** How each of these stands on this device, in order. It never waits for one: `onValues` says when one comes. */
  async readValues(refs: readonly ValueRef[]): Promise<ValueState[]> {
    const values = this.requireValues();
    // What the log says so far decides what each reads as.
    await values.follow();
    const ring = await this.keyring();
    return Promise.all(refs.map((ref) => values.read(ref, ring, this.selves())));
  }

  /**
   * Erase values from every device, for good, with whatever they were sealed
   * again as: this one's before this returns, and each other's when it next
   * hears from the workspace. From someone who edits the path they are on.
   */
  async clearValues(refs: readonly ValueRef[]): Promise<void> {
    if (refs.length === 0) return;
    const values = this.requireValues();
    await values.follow();
    await this.endValues(refs, { clears: refs });
    for (const ref of refs) if (values.latest(ref) !== null) throw new Error('the workspace didn’t take that: this device may not end a value there');
  }

  /**
   * Seal values again for others and clear them as they were, in one step: a
   * held answer accepted (`readers`), a row deleted (`editors`), a copy locked
   * (a group). The old refs read as the new ones from then on. Each device
   * clears the old once it has the new, so a value is never lost with the
   * one device that had it sealed again. Returns the new refs.
   *
   * `path` is where they are now, when that isn't where they were put.
   */
  async sealValuesAgain(refs: readonly ValueRef[], opts: { for: ValueReaders; path?: string; entry?: Uint8Array }): Promise<ValueRef[]> {
    if (refs.length === 0) return [];
    const values = this.requireValues();
    await values.follow();
    const from = refs.map((ref) => values.latest(ref) ?? ref);
    const path = opts.path ?? values.pathsOf(from[0]!)?.[0];
    if (path === undefined) throw new Error('no entry has brought that value yet');
    const to: ValueRef[] = [];
    // One at a time: a file is many, and not all of it in memory at once.
    for (const ref of from) {
      const [now] = await this.readValues([ref]);
      if (now!.state !== 'here') throw new Error(`a value to be sealed again is ${now!.state}`);
      to.push(...(await this.putValues([now!.bytes], { path, for: opts.for })));
    }
    await this.endValues(from, { values: to, replaces: from.map((f, i) => ({ from: f, to: to[i]! })) }, [path], opts.entry);
    return to;
  }

  /** One entry that ends values, on every path they were brought on. */
  private async endValues(ended: readonly ValueRef[], says: Parameters<typeof valuesHeader>[0], also: readonly string[] = [], entry?: Uint8Array): Promise<void> {
    const { paths } = await this.ending(ended, also);
    await this.append(entry ?? VALUES_ENTRY, { paths }, valuesHeader(says));
    await this.base.update();
    await this.requireValues().follow();
  }

  /** Hear of values as they come, and as they go: what holds one that went lets go of it. */
  onValues(cb: (change: ValuesChange) => void): () => void {
    return this.values?.onChange(cb) ?? (() => {});
  }

  /** Fetch the content a reference points at, verifying it against its hash. */
  async readBlob(ref: BlobRef): Promise<Uint8Array> {
    if (ref.values === undefined) return readBlob(await this.blobLogFor(ref), ref);
    const parts: Uint8Array[] = [];
    for await (const part of this.fileParts(ref)) parts.push(part);
    return b4a.concat(parts) as Uint8Array;
  }

  /** Keep a table's attachment as values, for whoever reads the table (file-values.ts). */
  private putFile(source: Iterable<Uint8Array> | AsyncIterable<Uint8Array>, expected: { id: string; size: number }, table: string): Promise<BlobRef> {
    const each = async function* () {
      yield* source;
    };
    return writeFileValues(each(), expected, async (part) => (await this.putValues([part], { path: table }))[0]!, (refs) => this.requireValues().forget(refs));
  }

  private fileParts(ref: BlobRef): AsyncGenerator<Uint8Array> {
    return readFileValues(ref, async (value) => (await this.readValues([value]))[0]!);
  }

  /** What a table's attachment is sealed under, named as `sealsAs` names one: its table, and whom for. */
  private async fileSealedAs(ref: BlobRef): Promise<string | null> {
    const [first] = ref.values!;
    if (first === undefined) return null;
    const [now] = await this.readValues([first]);
    const on = this.requireValues().pathsOf(first)?.[0];
    return now!.state !== 'here' || on === undefined ? null : `values:${on}:${now!.for}`;
  }

  /** The log a reference's chunks are in. */
  private async blobLogFor(ref: BlobRef): Promise<Log> {
    const key = ref.log ?? this.manifestBlobKey;
    if (key === null) {
      throw new Error('this workspace has no blob log — nothing to read from');
    }
    if (this.blobLog !== null && this.blobLog.key === key) return this.blobLog;
    let log = this.otherBlobLogs.get(key);
    if (log === undefined) {
      log = contentLog(await this.rawBlobLog(key), this.blobKeys);
      this.otherBlobLogs.set(key, log);
    }
    return log;
  }

  /** A blob log as its sealed blocks, unopened: what says which key each chunk is under. */
  private readonly rawBlobLogs = new Map<LogKey, Log>();
  private async rawBlobLog(key: LogKey): Promise<Log> {
    if (this.blobStore !== null && this.blobStore.key === key) return this.blobStore;
    let log = this.rawBlobLogs.get(key);
    if (log === undefined) {
      log = encryptedLog(await this.runtime.openLog(key), this.k0);
      this.rawBlobLogs.set(key, log);
    }
    return log;
  }

  /** The key a stored blob's chunks are sealed under, named as `sealsAs` names one; null when it can't be read. */
  private async sealedAs(ref: BlobRef): Promise<string | null> {
    if (ref.values !== undefined) return this.fileSealedAs(ref);
    const key = ref.log ?? this.manifestBlobKey;
    if (key === null || ref.chunks.length === 0) return null;
    try {
      const header = readBlock(await (await this.rawBlobLog(key)).get(ref.chunks[0]!))?.header;
      if (header === undefined || 'sealedTo' in header.key) return null;
      const k = header.key as KeyRef;
      return `${scopeName(k.scope)}@${k.epoch}:${k.id}`;
    } catch {
      return null;
    }
  }

  /** The key a write to `path` would seal under now; null when a new epoch is due first, or this device holds none. */
  private async sealsAs(path: string): Promise<string | null> {
    if (!isWorkspacePath(path)) return null;
    const table = tableOfAttachment(path);
    if (table !== null) return `values:${table}:readers`;
    const ring = await this.keyring();
    const scope = narrowestScope(ring.scopes(), [path]);
    if (needsNewEpoch(await systemRecords(this.base), scope)) return null;
    const k = ring.current(scope)?.ref;
    return k === undefined ? null : `${scopeName(k.scope)}@${k.epoch}:${k.id}`;
  }

  /** The standing requests for the files the log has now, by blob log, each with the chunks it asks for. */
  private readonly keptFiles = new Map<LogKey, { asked: string; stop: () => void }>();

  /**
   * Hold the chunks of every file the log has now, not only of those this
   * device had to write: a file already in its folder (the same content, stored
   * again since) is never read from the log, and without this the device
   * couldn't hand it to anyone. Chunks of files since replaced aren't asked for.
   */
  private async keepFiles(refs: readonly BlobRef[]): Promise<void> {
    if (this.runtime.replicates === false) return;
    const wanted = new Map<LogKey, Set<number>>();
    for (const ref of refs) {
      const key = ref.log ?? this.manifestBlobKey;
      // A table's attachments are values, which the log itself asks for.
      if (key === null || ref.values !== undefined) continue;
      const chunks = wanted.get(key) ?? new Set<number>();
      wanted.set(key, chunks);
      for (const c of ref.chunks) chunks.add(c);
    }
    for (const [key, kept] of this.keptFiles) {
      if (wanted.has(key)) continue;
      kept.stop();
      this.keptFiles.delete(key);
    }
    for (const [key, chunks] of wanted) {
      const blocks = [...chunks].sort((a, b) => a - b);
      const asked = blocks.join();
      if (this.keptFiles.get(key)?.asked === asked) continue;
      const log = await this.rawBlobLog(key);
      if (this.closed) return;
      const stop = log.keepBlocks?.(blocks) ?? (() => {});
      this.keptFiles.get(key)?.stop();
      this.keptFiles.set(key, { asked, stop });
    }
  }

  /** Stored copies of files in the folder that aren't all here: how many chunks are, and since when. */
  private readonly partCopies = new Map<string, { here: number; since: number }>();
  /** Files this device has stored again this session, by path and copy: once each, whatever becomes of the record. */
  private readonly storedAgain = new Set<string>();

  /**
   * Whether to store a file again that this device has in its folder, when its
   * stored copy isn't here and has stopped arriving: whichever device wrote it
   * is away, perhaps for good, and until someone stores it again no new member
   * can have it. The writers take turns, so it is stored again once.
   */
  private async storeAgain(ref: BlobRef, path: string, turn: () => Promise<number>): Promise<boolean | number> {
    const key = ref.log ?? this.manifestBlobKey;
    // Of a table's attachment, every device keeps the values: there is no other copy to make.
    if (key === null || ref.values !== undefined || ref.chunks.length === 0 || this.blobLog?.key === key) return false;
    const copy = `${key}:${ref.chunks.join()}`;
    if (this.storedAgain.has(`${path}\n${copy}`)) return false;
    const log = await this.rawBlobLog(key);
    if (log.hasBlocks === undefined) return false;
    let here = 0;
    for (const chunk of ref.chunks) if (await log.hasBlocks([chunk])) here++;
    if (here === ref.chunks.length) {
      this.partCopies.delete(copy);
      return false;
    }
    // Alone, nothing could arrive and nobody is waiting: a pass runs when a device connects.
    if (this.status().peerKeys.length === 0) {
      this.partCopies.delete(copy);
      return false;
    }
    let part = this.partCopies.get(copy);
    if (part === undefined || part.here !== here) this.partCopies.set(copy, (part = { here, since: Date.now() }));
    const place = await turn();
    if (place < 0) return false;
    const left = part.since + (place + 1) * STORE_AGAIN_WAIT_MS - Date.now();
    if (left > 0) return left;
    this.storedAgain.add(`${path}\n${copy}`);
    return true;
  }

  /** This device's place among those that write the whole workspace, for `storeAgain`; -1 when it isn't one. */
  private async placeAmongWriters(): Promise<number> {
    const state = membership(await systemRecords(this.base));
    const whole = (d: Did) => !state.scoped.has(state.via.get(d) ?? d);
    return [...new Set<Did>([this.rootDid, ...state.writers.keys()])].filter(whole).sort().indexOf(this.root ? this.rootDid : this.did);
  }

  /** Bring the folder's images and other files level with the log. See ./files.ts. */
  async syncFiles(input: SyncFilesInput): Promise<SyncFilesResult> {
    const logFor = (ref: BlobRef) => this.blobLogFor(ref);
    const fileParts = (ref: BlobRef) => this.fileParts(ref);
    await this.keepFiles(input.live.map((f) => f.ref));
    let place: Promise<number> | null = null;
    const turn = () => (place ??= this.placeAmongWriters());
    return syncWorkingFiles(
      {
        folder: this.folder,
        canWrite: this.writable && this.blobLog !== null,
        writeChunks: async (source, expected, path) => {
          const table = path === undefined ? null : tableOfAttachment(path);
          if (table !== null) return this.putFile(source, expected, table);
          if (this.blobLog === null) throw new Error('this workspace has no blob log');
          // A file in the folder is sealed under its own path's key (#186).
          const { log, seen } = path !== undefined ? await this.blobLogUnder([path]) : { log: this.blobLog, seen: this.blobsSeen };
          const ref = await writeBlobChunks(log, source, expected, { seen });
          return log.key === this.manifestBlobKey ? ref : { ...ref, log: log.key };
        },
        readChunks: async function* (ref: BlobRef, stallMs: number) {
          if (ref.values !== undefined) yield* fileParts(ref);
          else yield* readBlobChunks(await logFor(ref), ref, { stallMs });
        },
        // Content stored under one path's key is reused for another only under the same key.
        sealedAs: (ref) => this.sealedAs(ref),
        holds: async (ref) => {
          if (ref.values !== undefined) return this.requireValues().haveAll(ref.values);
          const key = ref.log ?? this.manifestBlobKey;
          return key !== null && ((await (await this.rawBlobLog(key)).hasBlocks?.(ref.chunks)) ?? true);
        },
        sealsAs: (path) => this.sealsAs(path),
        storeAgain: (ref, path) => this.storeAgain(ref, path, turn),
        hashes: this.fileHashes,
        memory: this.fileMemory,
      },
      input,
    );
  }

  /** Whether this workspace can store binary content. */
  get supportsBlobs(): boolean {
    return this.blobLog !== null;
  }

  /** Number of entries currently visible locally. */
  get length(): number {
    return this.dataLog.length;
  }

  /** Subscribe to "an entry was appended" (local or replicated). */
  on(event: 'change', cb: ChangeListener): () => void {
    if (event !== 'change') throw new Error(`unknown event: ${String(event)}`);
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Watch the working tree and report settled external changes.
   *
   * Reports raw bytes per path; it deliberately does not encode document
   * entries, because the log is a byte log and the document model belongs to
   * the consumer (`@workspace.sh/core`). Returns a stop function.
   *
   * NOTE for callers: this fires for OUR OWN writes too — the filesystem
   * cannot tell them apart. Whoever materialises the log to disk must filter
   * echoes before writing back, or the log grows without bound.
   */
  watchWorkingTree(
    onChange: (change: WorkingTreeChange) => void,
    options: { textExtensions?: readonly string[] } = {},
  ): () => void {
    const stop = watchWorkingTree(this.folder, onChange, options);
    this.stopWatching = stop;
    return stop;
  }

  /**
   * Read every watchable file in the working tree, once.
   *
   * The counterpart to `watchWorkingTree`, which reports only *changes* and so
   * can never see a file that merely exists. Without this, divergence that
   * happened while the workspace was closed is invisible, and the materialise
   * pass writes the log over it (#280).
   */
  listWorkingTree(options?: ListOptions): Promise<WorkingTreeEntry[]> {
    return listWorkingTree(this.folder, options);
  }

  /**
   * Flush every log to its transport form in `.workspace/store/v1/` —
   * what makes the folder a complete, portable copy (ADR 0003). Called
   * automatically on close; call it explicitly before sharing the folder.
   *
   * No-op (returning null) on a runtime that does not own a corestore.
   */
  /**
   * Sync once with whoever is online, for a tool that runs and exits.
   *
   * Waits for a peer, catches every log up to the longest length a peer has
   * (Hypercore's `update({ wait: true })`), and, on the device that writes the
   * data log, waits until a peer holds all of it. Everything is bounded by
   * `timeoutMs`; the result says what happened rather than claiming success.
   */
  async syncOnce(opts: { timeoutMs: number }): Promise<WorkspaceSyncResult> {
    const deadline = Date.now() + opts.timeoutMs;
    const peers = () => this.runtime.peerCount?.() ?? 0;
    const before = this.dataLog.length;
    while (peers() === 0 && Date.now() < deadline) await sleep(250);
    if (peers() === 0) {
      return { peers: 0, received: 0, length: before, caughtUp: false, confirmed: false };
    }

    // The base's writers, then the single-writer logs beside it.
    const logs = [this.keyDeliveryLog, this.blobLog].filter((l): l is Log => l !== null);
    const remaining = () => Math.max(0, deadline - Date.now());
    const caughtUp = await Promise.race([
      // Caught up is every entry, and then every value those want.
      Promise.all([this.base.catchUp?.(), ...logs.map((log) => log.catchUp?.())]).then(() => this.values?.caughtUp()).then(() => true),
      sleep(remaining()).then(() => false),
    ]);

    // Confirmed once a connected peer holds every block this device has
    // written since it opened the workspace. Where the runtime can't tell,
    // it isn't claimed.
    const sent = () => this.base.unshared === 0 && (this.values?.own.unshared ?? 0) === 0;
    let confirmed = sent();
    while (!confirmed && this.base.unshared !== undefined && Date.now() < deadline) {
      await sleep(100);
      confirmed = sent();
    }
    return {
      peers: peers(),
      // Nothing is appended here while syncing, so what the view gained arrived.
      received: Math.max(0, this.dataLog.length - before),
      length: this.dataLog.length,
      caughtUp,
      confirmed,
    };
  }

  async flushStore(): Promise<{ written: number } | null> {
    if (!this.runtime.flushLogToDir) return null;
    // A folder moved or deleted while open is not written to: the flush makes
    // its directories, and would put a `.workspace` back at the old path.
    if (!(await isDirectory(`${this.folder}/.workspace`))) return { written: 0 };
    let written = 0;
    // The base's writers' input cores: enough to rebuild its view anywhere
    // (multi-writer plan § 6, finding 5).
    for (const key of await this.baseWriterKeys()) {
      try {
        const r = await this.runtime.flushLogToDir(key, transportDir(this.folder, key));
        written += r.written;
      } catch {
        /* the next flush tries again */
      }
    }
    for (const log of [this.keyDeliveryLog, this.blobLog]) {
      if (log === null) continue;
      // Only what this device holds contiguously. Copying past a gap would
      // wait for a peer to supply the missing blocks, and on a device that is
      // quitting or offline no peer is coming.
      if (log.contiguousLength !== undefined && log.contiguousLength < log.length) continue;
      const r = await this.runtime.flushLogToDir(log.key, transportDir(this.folder, log.key));
      written += r.written;
    }
    // What is erased goes from the folder here too, and nothing of these is in the logs' files above.
    if (this.values !== null) written += await this.values.writeFolder();
    return { written };
  }

  /** The base's writers' input cores, the admin's first. */
  private async baseWriterKeys(): Promise<LogKey[]> {
    const keys = new Set<LogKey>([this.base.key]);
    for (const list of membership(await systemRecords(this.base)).writers.values()) {
      for (const w of list) keys.add(w.key);
    }
    return [...keys];
  }



  /** Whether a delegation was revoked in this workspace (`/ucan/revoke`), as the gate reads it. */
  isRevoked(cid: string): boolean {
    return this.revoked.isRevoked(cid);
  }

  private offDelivery: (() => void) | null = null;
  private offTruncate: (() => void) | null = null;
  /** Aborted as the workspace closes: work started for it stops. */
  readonly closing = new AbortController();

  async close(): Promise<void> {
    this.closing.abort();
    this.stopAnswering?.();
    this.stopAnswering = null;
    this.offDelivery?.();
    this.offTruncate?.();
    this.offTruncate = null;
    if (this.requestHolder?.on) {
      this.requestHolder.on = false;
      this.requestHolder.inbox?.clear();
    }
    if (this.onRequestTopic) {
      this.onRequestTopic = false;
      await this.runtime.leaveTopic(requestTopicForRoot(this.rootDid)).catch(() => {});
    }
    if (this.stopWatching) {
      this.stopWatching();
      this.stopWatching = null;
    }
    if (this.offChange) {
      this.offChange();
      this.offChange = null;
    }
    this.offWritable?.();
    this.offWritable = null;
    this.listeners.clear();
    this.statusListeners.clear();
    await this.met.close();
    this.revoked.stop();
    this.offPeers?.();
    this.offPeers = null;
    this.offRefused?.();
    this.offRefused = null;
    this.offNetwork?.();
    this.offNetwork = null;
    this.closed = true;
    if (this.grantRefresh !== null) {
      clearInterval(this.grantRefresh);
      this.grantRefresh = null;
    }
    if (this.inviteRefresh !== null) {
      clearInterval(this.inviteRefresh);
      this.inviteRefresh = null;
    }
    if (this.regrantTimer !== null) {
      clearTimeout(this.regrantTimer);
      this.regrantTimer = null;
    }
    for (const kept of this.keptFiles.values()) kept.stop();
    this.keptFiles.clear();
    if (this.turnTimer !== null) {
      clearTimeout(this.turnTimer);
      this.turnTimer = null;
    }
    // A grant being taken up or delivered writes the folder: let it finish first.
    await Promise.all([this.regrantRun, this.logRun, this.takingUp.catch(() => false)]);
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    try {
      await this.flushStore();
    } catch {
      // Flush is durability icing, not correctness: the working store and
      // any replicated peers still hold everything. Close must not fail
      // because the folder was read-only or full.
    }
    this.values?.close();
    // What this device keeps of its invites and members is on the disk before it's closed, and so is who let it in. One that
    // can't be written has been said, and keeps nothing open.
    const saved = () => Promise.all(Object.values(this.records).map((record: AdminRecord) => record.saved().catch(() => {})));
    await saved();
    await this.runtime.close();
    // And what was still being answered as it closed.
    await saved();
  }
}

/** What an entry says that is there for its header alone: readers of entries pass over it. */
const VALUES_ENTRY = b4a.from(JSON.stringify({ v: 2, op: 'values' }));

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/**
 * This device's grant for the workspace whose root is `rootDid`, from the DHT.
 * Retries until `deadline`, since a grant can be published moments before a
 * device looks for it.
 */
function selfSecretKeyOf(identitySeed: Uint8Array): Uint8Array {
  return keyPairFromSeed(identitySeed).secretKey;
}

/** How long a device whose grant was revoked looks for a new one on opening. */
const RENEW_GRANT_MS = 10 * 60_000;

/**
 * Find a grant newer than a revoked one: published by the admin when it let this
 * device back in. Checked, kept in the folder beside the old one, and returned.
 */
async function renewGrant(args: {
  runtime: P2PRuntime;
  rootDid: Did;
  selfDid: Did;
  resource: string;
  secretKey: Uint8Array;
  folder: string;
  revoked: RevokedMembers;
  signal: AbortSignal;
}): Promise<Uint8Array> {
  const deadline = Date.now() + RENEW_GRANT_MS;
  for (;;) {
    const envelope = await findOwnGrant(args.runtime, args.rootDid, args.selfDid, args.resource, deadline, args.signal);
    const chains = await readChains(envelope.ucan);
    if (!chains.some((chain) => chain.some((d) => args.revoked.isRevoked(d.cid)))) {
      await consumeEnvelope(envelope, args.selfDid, args.secretKey, args.rootDid);
      await updateBundleFolder(args.folder, (bundle) => void bundle.envelopes.push(envelope));
      return envelope.ucan;
    }
    // The index still lists the revoked one: the admin has not published a new grant yet.
    if (Date.now() > deadline) throw new Error(NO_ACCESS);
    await sleep(5_000, args.signal);
  }
}

async function findOwnGrant(
  runtime: P2PRuntime,
  rootDid: Did,
  selfDid: Did,
  resource: string,
  deadline: number,
  signal: AbortSignal | undefined,
): Promise<Envelope> {
  if (!runtime.getSignedRecord || !runtime.getRecord) {
    throw new Error('joining from a link needs a runtime that reads DHT records');
  }
  const getSignedRecord = runtime.getSignedRecord.bind(runtime);
  const getRecord = runtime.getRecord.bind(runtime);
  // An index that lists other devices and not this one is an answer: a
  // newly published grant reaches it within seconds, not a minute.
  let listedSince: number | null = null;
  for (;;) {
    const index = await cancellable(getSignedRecord(publicKeyFromDid(rootDid)), signal);
    if (index !== null) {
      listedSince ??= Date.now();
      const hash = findGrant(decodeGrantIndex(index.value), rootDid, selfDid);
      if (hash !== null) {
        const bytes = await cancellable(getRecord(b4a.toString(hash, 'hex')), signal);
        if (bytes !== null) return decodeGrant(bytes, selfDid, resource, rootDid);
      } else if (Date.now() - listedSince > NO_ACCESS_AFTER_MS) {
        throw new Error(NO_ACCESS);
      }
    }
    if (Date.now() > deadline) throw new Error(listedSince === null ? NOT_FOUND : NO_ACCESS);
    await sleep(2_000, signal);
  }
}

/** The devices answering for each runtime's workspace, from the root-signed index, as last read. */
const answeringOf = new WeakMap<P2PRuntime, Uint8Array[]>();

/** How often a joining device reads which devices answer for the workspace. */
const ANSWERING_REFRESH_MS = 15_000;

/**
 * Read which devices answer for the workspace from the root-signed index on
 * the DHT, to meet them through a relay. While a device joins it knows no
 * member yet, so they are given to the runtime as they are; once it has the
 * workspace open, `onRead` merges them into its members, since no record in
 * the base names the creator's devices. On a network that defeats
 * hole-punching, a device reaches none directly. Returns a stop.
 */
function followAnswering(runtime: P2PRuntime, rootDid: Did, onRead?: () => void): () => void {
  if (!runtime.getSignedRecord || !runtime.setRelayPeers) return () => {};
  let stopped = false;
  const read = async () => {
    try {
      const index = await runtime.getSignedRecord!(publicKeyFromDid(rootDid));
      if (stopped || index === null) return;
      const answering = readGrantIndex(index.value).answering;
      answeringOf.set(runtime, answering);
      // An open workspace merges them into its members (noteRelayPeers); a joining one has nothing else yet.
      if (onRead) onRead();
      else runtime.setRelayPeers!(answering);
    } catch {
      /* read again on the next round */
    }
  };
  void read();
  const timer = setInterval(() => void read(), ANSWERING_REFRESH_MS);
  if (typeof timer.unref === 'function') timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

/** How often a join that is waiting looks for peers again (#505). */
const DISCOVERY_REFRESH_MS = 15_000;

/** How long an index without this device's grant is looked at again before saying NO_ACCESS. */
const NO_ACCESS_AFTER_MS = 10_000;

/** Wait `ms`, or reject with `JOIN_CANCELLED` as soon as `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return cancellable(new Promise((resolve) => setTimeout(resolve, ms)), signal);
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error(JOIN_CANCELLED);
}

/**
 * `work`, unless `signal` aborts first. The work itself carries on (a DHT
 * query can't be stopped), but the join stops waiting for it, and closing the
 * runtime ends it.
 */
function cancellable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(new Error(JOIN_CANCELLED));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error(JOIN_CANCELLED));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Where a device keeps admin state about a workspace — the invites it minted,
 * and how each member got in.
 *
 * The device's own storage, never the workspace folder: the folder is copied,
 * exported and shared, and this would travel with it. Keyed by workspace
 * because one device's storage holds many.
 *
 * With no storage configured there is nowhere to keep it, so it lives for as
 * long as the handle does. That is the right answer for a test and an
 * acceptable one for an app that never asked for a home.
 */
/** Whether this device answers requests to join, and the inbox that holds them: read by the runtime's door before the workspace exists. */
interface RequestHolder {
  on: boolean;
  inbox: RequestInbox | null;
  /** When each invite in the log that this device can answer expires, epoch ms: read from the log as it grows. */
  logInvites: number[];
}

/** Whether an invite in the log that this device can answer is still live. */
const answersLogInvites = (holder: RequestHolder | null, now = Date.now()): boolean =>
  holder !== null && holder.logInvites.some((expiresAt) => expiresAt > now);

/**
 * The request door: two doors, one channel. Open while this device takes
 * requests to join, or while an invite it can answer is live, whether or not
 * it takes requests: handing someone a link is not the same act as inviting
 * strangers to ask, and a person who did the first should not have to do the
 * second.
 */
function requestDoor(holder: RequestHolder, invites: InviteStore): RequestHandling {
  return {
    accepts: () => holder.on || invites.hasAnswerable() || answersLogInvites(holder),
    onChannel: (channel: RequestChannel) => holder.inbox?.receive(channel),
  };
}

/** What this device keeps of its own as an admin's (admin-records.ts). */
interface AdminRecords {
  invites: AdminRecord;
  members: AdminRecord;
  met: AdminRecord;
}

/** The invites this device made or answered and the members it admitted, kept in its own storage (never the folder). */
async function adminStores(storage: string | undefined, workspaceId: string): Promise<{ invites: InviteStore; members: MemberStore; records: AdminRecords; rememberMet: (runtime: P2PRuntime, key: Uint8Array) => void }> {
  const at = (kind: 'invites' | 'members' | 'met') => adminStatePathFor(storage, kind, workspaceId);
  const invites: InviteStore = new InviteStore(await loadAdminState<InviteRecord>(at('invites')), () => records.invites.changed());
  const members: MemberStore = new MemberStore(await loadAdminState<MemberRecord>(at('members')), () => records.members.changed());
  let met: string[] = [];
  const records: AdminRecords = {
    invites: new AdminRecord(at('invites'), () => invites.toJSON(), 'the invite store'),
    members: new AdminRecord(at('members'), () => members.toJSON(), 'the member record'),
    met: new AdminRecord(at('met'), () => met, 'who let this device in: it is looked for on the DHT instead'),
  };
  /**
   * The device that let this one in, kept beside the store. The log names the
   * Admins, Managers and members, never the Owner's device, and is empty until
   * something arrives: opened again after joining, with no DHT to ask, this
   * device would know nobody to meet at a relay.
   */
  const rememberMet = (runtime: P2PRuntime, key: Uint8Array): void => {
    answeringOf.set(runtime, [...(answeringOf.get(runtime) ?? []), key]);
    met = [b4a.toString(b4a.from(key), 'hex')];
    records.met.changed();
  };
  return { invites, members, records, rememberMet };
}

function adminStatePathFor(storage: string | undefined, kind: 'invites' | 'members' | 'met', workspaceId: string): string | null {
  return storage === undefined ? null : `${storage}/${kind}/${workspaceId}.json`;
}

/**
 * The records a store last wrote, or none.
 *
 * No file yet, or one this version cannot read, both mean this device knows
 * nothing it can honour: an unknown invite is answered as expired, and a member
 * with no record is listed as admitted before a record was kept.
 */
async function loadAdminState<T>(path: string | null): Promise<T[]> {
  if (path === null) return [];
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T[];
  } catch {
    return [];
  }
}

/** What Export Folder… writes into `.workspace/`, and all it writes. */
const IDENTITY_ENTRIES = new Set(['manifest.json', 'attestation.json', 'policy.json', 'envelopes']);

/**
 * Files a desktop writes into any folder someone has looked at, which say
 * nothing about the workspace: Finder's `.DS_Store` and the `._*` AppleDouble
 * files a copy through a non-Apple volume leaves, Dolphin's `.directory`,
 * Explorer's `Thumbs.db` and `desktop.ini`. Refusing a sent folder because
 * its recipient browsed it would make Export Folder… fail on the Mac almost
 * every time (#594).
 */
function isOsLitter(entry: string): boolean {
  return entry.startsWith(UNFINISHED_PREFIX) || entry === '.DS_Store' || entry.startsWith('._') || entry === '.directory' || entry === 'Thumbs.db' || entry === 'desktop.ini';
}

/**
 * Whether `folder` holds workspace `workspaceId`'s identity and nothing else:
 * a manifest naming it, and no envelope, keys, store or document — what
 * Export Folder… writes. Such a folder grants nobody anything, so asking to
 * join into it cannot overwrite access or content anyone has.
 */
async function holdsOnlyIdentityOf(folder: string, workspaceId: string): Promise<boolean> {
  try {
    // Typed rather than inferred: a consumer without Node's types (the macOS
    // app) otherwise reads each entry as `any` and its typecheck fails.
    const meta: string[] = await readdir(`${folder}/.workspace`);
    if (meta.some((entry: string) => !IDENTITY_ENTRIES.has(entry) && !isOsLitter(entry))) return false;
    if (meta.includes('envelopes')) {
      const envelopes: string[] = await readdir(`${folder}/.workspace/envelopes`);
      if (envelopes.some((entry: string) => !isOsLitter(entry))) return false;
    }
    const top: string[] = await readdir(folder);
    if (top.some((entry: string) => entry !== '.workspace' && !isOsLitter(entry))) return false;
    const manifest = JSON.parse(await readFile(`${folder}/.workspace/manifest.json`, 'utf8')) as { workspaceId?: unknown };
    return manifest.workspaceId === workspaceId;
  } catch {
    return false;
  }
}

/** Whether `folder` holds a copy of workspace `workspaceId`, documents and all. */
async function holdsWorkspace(folder: string, workspaceId: string): Promise<boolean> {
  try {
    const manifest = JSON.parse(await readFile(`${folder}/.workspace/manifest.json`, 'utf8')) as { workspaceId?: unknown };
    return manifest.workspaceId === workspaceId;
  } catch {
    return false;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function randomSeed(): Uint8Array {
  return randomBytes32();
}

/** `n` random bytes, from sodium (see randomBytes32). */
function randomBytesOf(n: number): Uint8Array {
  const b = b4a.alloc(n);
  sodium.randombytes_buf(b);
  return b;
}

function randomBytes32(): Uint8Array {
  // sodium rather than `globalThis.crypto`: this module packs into a Bare
  // worklet, and Bare has no `crypto` global.
  const b = b4a.alloc(32);
  sodium.randombytes_buf(b);
  return b;
}

export { MAX_VALUE_BYTES, PACK_BYTES } from './values.ts';
export type { ValueReaders, ValueRef, ValuesChange, ValueState } from './values-types.ts';
export {
  BlobIntegrityError,
  BlobSizeError,
  CHUNK_BYTES,
  isBlobRef,
  MAX_BLOB_BYTES,
  readBlob,
  writeBlob,
  type BlobRef,
} from './blobs.ts';

export {
  isWatchablePath,
  listWorkingTree,
  toWorkspaceRelative,
  watchWorkingTree,
  type ListOptions,
  type WatchOptions,
  type WorkingTreeChange,
  type WorkingTreeEntry,
} from './watcher.ts';
