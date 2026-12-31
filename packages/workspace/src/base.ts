// The workspace's multi-writer base: who may write, decided in `apply`, and
// the base dressed as the `Log` the rest of this package already reads.
//
// workspace-sh/workspace docs/internal/multi-writer-plan.md § 3 and § 6. In short:
//
//   - Every record that decides who may do what carries a UCAN invocation
//     (https://github.com/ucan-wg/invocation) in a container, checked in
//     `apply` against the workspace root on every device alike: admitting
//     (`/workspace/manage/members/add`), removing, changing a role, the relay
//     rule, a writer's `join` (`/workspace/files/edit/join`), a device saying
//     whose it is, a live share. Authority is the invocation's chain to the
//     root, never which log a block came from: an Admin's delegation works as
//     the root's own. Each invocation is applied once, by CID.
//   - An admitted member, once it holds K0_org, appends an optimistic `join`.
//     The admin need not be online again after admitting someone.
//   - A member that writes may vouch for another device (`device`): the block
//     carries the device's delegations, issued by that member. The device
//     becomes a member through it, joins the same way, and goes when the
//     member that vouched for it is removed.
//   - A writer may say whose device it is (`person`): its invocation, and the
//     person's delegation to the device from the person's own workspace.
//     Nothing is taken on the writer's word.
//   - `apply` reads no clock: times are checked where a token is made and at
//     the gate, and revocations at the gate.
//   - Everything `apply` reads is in `nodes` or the views: Autobase undoes and
//     reapplies it when new blocks reorder old ones.
//
// Blocks are tagged with one byte: DATA for a document entry (what `write`
// takes), SYSTEM for the JSON records above. The base is encrypted with
// K0_org as a whole, so nothing here seals anything.

import { cleanPath } from './share/paths.ts';
import b4a from 'b4a';
import type { RelayDescription } from './relays.ts';
import {
  foldGroups,
  groupBlockAllowed,
  groupGrantRecord,
  groupHoldsUnder,
  groupKeyAllowed,
  groupKeyAuthority,
  groupPathRank,
  groupRecord,
  groupRole,
  groupsOf,
  groupUngrantRecord,
  groupWriteAllowed,
  groupWrites,
  selfInvoked,
  writersDropped,
  writesAnywhere,
  GROUPS,
  type GroupGrant,
  type GroupUngrant,
  type GroupRecord,
  type Groups,
} from './groups.ts';
import { checkEntry as checkFormEntry, checkPublish as checkFormPublish, checkTaken as checkFormTaken, FORM_PUBLISH, FORM_SUBMIT, FORM_TAKE, type FormsRecord } from './forms.ts';
import { ANSWER_DAYS, checkAnswerDays, checkErase, checkEraseDone, checkEraseOwn, ERASE, ERASE_DONE, ERASE_OWN, type ErasureRecord } from './erase.ts';
import { formMeetOf } from './share/link.ts';
import { isDid, isWorkspacePath, MAX_BOXES, pathPolicy, pathUnder, readBlock, readBoxes, readKeyRef, scopeCovers, type BlockHeader, type KeyBox, type KeyRecord, type KeyRef } from './keys.ts';

import type { BaseApply, Did, Log, LogKey, MultiLog } from '@workspace.sh/p2p-runtime';
import { didFromPublicKey, keyPairFromSeed, publicKeyFromDid } from '@workspace.sh/p2p-runtime/did';
import { CONNECT, decodeDelivery, encodeDelivery, INVITE_COMMAND, ROLE_COMMANDS, type Envelope } from '@workspace.sh/portable-bootstrap';
import {
  chainFor,
  checkChain,
  checkInvocation,
  invocationContainer,
  invoke,
  readChain,
  readChains,
  type Delegated,
  type Principal,
} from '@workspace.sh/ucan-boundary';

const DATA = 0;
const SYSTEM = 1;

// A data block as the view keeps it: AUTHORED, the 32-byte key of the writer
// whose log it came from, then the entry. The key is Autobase's (`node.from`),
// not anything the entry says, so no writer can pass as another. An entry
// starts with `{`, so a view built before this reads as it was: unattributed.
const AUTHORED = 0xa1;
const KEY_BYTES = 32;

/** The longest name a device may give itself, in characters. */
export const DEVICE_NAME_MAX = 64;

/**
 * What a member may do (docs/permissions/roles-and-sharing.md § Roles): an
 * Admin does everything but what is the Owner's; a Manager is a Collaborator
 * that also manages members and settings; an editor (Collaborator) reads and
 * writes; a viewer only reads. A member admitted with no role is an editor, as every member
 * was before roles. A device a member vouched for has that member's role. The
 * Owner is the workspace's root, never a role a record gives.
 */
export type Role = 'admin' | 'manager' | 'editor' | 'viewer';

const ROLES: readonly Role[] = ['viewer', 'editor', 'manager', 'admin'];

export const isRole = (v: unknown): v is Role => ROLES.includes(v as Role);

/** How far a role reaches, lowest first; the root (Owner) is above them all. */
export const RANK: Record<Role, number> = { viewer: 0, editor: 1, manager: 2, admin: 3 };
export const OWNER_RANK = 4;

/** What a share record covers. */
export type LinkScope = { kind: 'file' | 'folder'; path: string; also?: readonly string[] };

/** A link's path as access is asked of it: a folder's ends "/". */
export const linkPath = (scope: LinkScope): string => (scope.kind === 'folder' ? asFolder(scope.path) : scope.path);

/** The rank `did` has on everything a link covers: its path, and each other (a document's pictures). */
export function rankOnAll(state: Membership, rootDid: Did, did: Did, scope: LinkScope): number {
  return Math.min(...[linkPath(scope), ...(scope.also ?? [])].map((p) => pathRank(state, rootDid, did, p)));
}

/** What it takes on a link's path to serve it, and so to hold its key: to view it for a view link, else to edit it. */
export const servingRank = (access: 'view' | 'edit' | 'form'): number => (access === 'view' ? RANK.viewer : RANK.editor);

/**
 * The role a grant gives, from the commands its delegations carry (the
 * portable-bootstrap's ROLE_COMMANDS, read back): null for a set no role has.
 */
export function grantRole(chains: readonly (readonly Delegated[])[]): Role | null {
  // A chain a policy limits (to a path) gives its command only there: no role on the whole workspace.
  const commands = chains.filter((c) => c.every((d) => d.policy.length === 0)).map((c) => c.at(-1)!.cmd);
  const has = (cmd: string) => commands.includes(cmd);
  if (has('/workspace')) return 'admin';
  // Before '/workspace/files', which a Manager's grant holds too. A grant
  // that manages but doesn't write (a Manager's from before Managers wrote)
  // gives no role there is now: it is regranted.
  if (has('/workspace/manage')) return has('/workspace/files') ? 'manager' : null;
  if (has('/workspace/files')) return 'editor';
  if (has('/workspace/files/read')) return 'viewer';
  return null;
}

/** Whether a role writes to the workspace's files: every role but a Viewer's. */
export const writesFiles = (role: Role): boolean => role !== 'viewer';

/** A record in the system view, and the system blocks that make them. */
export type SystemRecord =
  /**
   * Tables a data block moved, all at once, as its open header says; or, `from` and `to` alike, one it made at a path
   * another had left. Written by `apply` itself, never from a record somebody sends: it's how the log knows where what
   * is written at an old path goes (`tableNow`).
   */
  | { t: 'table-moved'; moves: Array<{ from: string; to: string }> }
  /** `via` is the member that vouched for this device; absent when the admin admitted it. */
  /** `membership`: for a vouched device, the delegations its member gave it (a container, base64), so they can be revoked. */
  /** `invite`: the invite it claimed (its delegation's CID), when it was admitted on one. */
  | { t: 'member'; did: Did; scoped?: true; via?: Did; role?: Role; cid?: string; membership?: string; invite?: string; at?: number }
  /**
   * An invite link made: its delegation's CID (`id`), who made it, the role
   * it gives, when it expires (whole seconds) and how many times it may be
   * claimed, all read from the invite's chain, never its secret. `at` is when
   * it was made, as its maker says (epoch ms).
   */
  /** `path`: an invite to a folder or file alone, which admits whoever claims it as a member of that path only. */
  /** `key`: the invite key's DID; `chain`: its chain (base64), which a joiner holding only the seed is given when it proves the key (workspace-protocol#197). */
  | { t: 'invite'; id: string; maker: Did; role: Role; path?: string; expiresAt: number; uses: number; at: number; cid: string; key: Did; chain: string }
  /**
   * `ucan` is the invocation that removed it (a container, base64): what a
   * refusing gate sends the removed device as its reason. `at` is when, whole
   * seconds, as the invocation says.
   */
  | { t: 'remove'; did: Did; cid?: string; ucan?: string; at?: number }
  /**
   * A grant delivered to a member: `envelope` is the delivery as the key
   * delivery log carries one (base64), sealed to `to`, made by `by` for `role`,
   * the role the log gave `to` when it was applied. The member's device takes
   * up the newest one addressed to it.
   */
  | { t: 'deliver'; to: Did; role: Role; by: Did; envelope: string; cid: string }
  /** The admin sets what a member it admitted may do; the latest one counts. */
  | { t: 'role'; did: Did; role: Role; cid?: string }
  /** `values`: its values log (values.ts), which only entries from this writer bring anything from. */
  | { t: 'writer'; did: Did; key: LogKey; blobs?: LogKey; values?: LogKey }
  /**
   * What the device writing to `key` calls itself; the latest one counts.
   * `at` is how long the data view was when it was applied: the entries from
   * there on were written under this name, which is what History shows.
   */
  | { t: 'name'; key: LogKey; name: string; at: number }
  /**
   * The device writing to `key` is `did`, one of `person`'s, who goes by
   * `name`; the latest one counts. A null `person` ends the binding: the
   * device was unlinked, and what it writes from `at` on is its own.
   */
  | { t: 'person'; key: LogKey; did: Did; person: Did | null; name: string; parts?: NameParts; at: number }
  /**
   * Whether members' devices may meet through relays for this workspace, and
   * if `only` is given, through those relays alone (an organisation's own,
   * say), never the ones a device lists itself; the
   * admin's, the latest one counts. Absent, they may.
   */
  | { t: 'relays'; allow: boolean; only?: RelayDescription[]; cid?: string }
  /**
   * A content key (keys.ts): minted by the first record naming its id, and
   * given to more holders by later ones naming the same id, each adding boxes.
   * `by` is the invocation's issuer.
   */
  | ({ t: 'key' } & KeyRecord)
  /** Groups (groups.ts): created, renamed, given a role, members added and taken out, deleted. */
  | GroupRecord
  /**
   * A folder or file shared with a member (#186 step 3): `path` (a folder ends
   * `/`), at `role`, by `by`, with the grant (`envelope`, base64: delegations
   * limited to the path, and K0 wrapped to the member). Access to a path is the
   * highest role any grant on it or a folder above it gives (Levels rule 2).
   */
  | { t: 'grant'; to: Did; group?: undefined; path: string; role: Role; by: Did; envelope: string; cid: string }
  /** The same, given to a group (groups.ts): what it gives each member is in the log, not in a delegation of its own. */
  | GroupGrant
  /** A path taken back from a member (#186): its grants on exactly `path` end, by `by`. */
  | { t: 'ungrant'; to: Did; group?: undefined; path: string; by: Did; cid: string }
  /** The same, from a group (groups.ts). */
  | GroupUngrant
  /**
   * A live share (workspace#1088): what a member shared, with whom, and how,
   * the latest one for an `id` counts. `madeBy` is the invocation's issuer.
   * A form's (`access: 'form'`) names the table and, in `view`, the form; it
   * always has `meet` and `grant`, and what a later record changes is where
   * the table is.
   */
  | { t: 'share'; id: string; scope: { kind: 'file' | 'folder'; path: string; also?: string[]; view?: string }; access: 'view' | 'edit' | 'form'; expiresAt: number | null; guest: Did; updatedAt: number; madeBy: Did; cid: string; meet?: string; grant?: string; hostDid?: Did; hostBoxes?: KeyBox[] }
  | {
      t: 'unshare';
      id: string;
      updatedAt: number;
      madeBy: Did;
      cid: string;
      /** The `/ucan/revoke` of each of the guest's delegations, as UCAN containers in base64: what stops its link on every member. */
      revocations: string[];
    }
  /**
   * An invite link taken back by `by` (the invocation's issuer), named by the
   * CID of the invite's delegation. Whoever answers a claim honours it when
   * `by` made the invite, or is the Owner or an Admin.
   */
  | { t: 'uninvite'; invite: string; by: Did; cid: string; path?: string }
  /** Forms inside the workspace (forms.ts): published and taken back, entries sent, and entries that became rows. */
  | FormsRecord
  /** What was erased from a table for good, and which devices have carried it out (erase.ts). */
  | ErasureRecord;

/** A record carrying the invocation that authorises it: a UCAN container, base64. */
interface Authorised {
  ucan: string;
}

const enc = (o: unknown): Uint8Array => b4a.from(JSON.stringify(o));

function tagged(tag: number, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(body.length + 1);
  out[0] = tag;
  out.set(body, 1);
  return out;
}

function authored(from: LogKey, body: Uint8Array): Uint8Array {
  const key = b4a.from(from, 'hex');
  if (key.length !== KEY_BYTES) return body;
  const out = new Uint8Array(1 + KEY_BYTES + body.length);
  out[0] = AUTHORED;
  out.set(key, 1);
  out.set(body, 1 + KEY_BYTES);
  return out;
}

/** A data view block: its entry, and the writer key it came from when the view recorded one. */
export function unwrapData(stored: Uint8Array): { bytes: Uint8Array; by?: LogKey } {
  if (stored.length <= KEY_BYTES || stored[0] !== AUTHORED) return { bytes: stored };
  return {
    bytes: stored.subarray(1 + KEY_BYTES),
    by: b4a.toString(stored.subarray(1, 1 + KEY_BYTES), 'hex'),
  };
}

/**
 * The parts of a person's name, as vCard's N has them (RFC 6350): each a list
 * of whole values as the person typed them, never split on spaces and in no
 * implied order. How to write a formal name from them is a locale's choice;
 * the display name (`name`) is what the person chose to be called, and is
 * never built from these.
 */
export interface NameParts {
  given?: string[];
  family?: string[];
  additional?: string[];
  prefix?: string[];
  suffix?: string[];
}

export const NAME_PART_KEYS = ['given', 'family', 'additional', 'prefix', 'suffix'] as const;
/** At most this many values in one part. */
export const NAME_PART_VALUES_MAX = 8;

/**
 * A name's parts as kept: `undefined` when there are none, `null` when what
 * was given isn't parts (a key not in NAME_PART_KEYS, a part that isn't a
 * list of strings, a value or a list over its cap), which refuses the record
 * rather than keeping the display name alone. Each value is one line, trimmed;
 * empty values and empty parts are left out.
 */
export function cleanNameParts(raw: unknown): NameParts | null | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: NameParts = {};
  for (const [key, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!(NAME_PART_KEYS as readonly string[]).includes(key)) return null;
    if (!Array.isArray(list) || list.length > NAME_PART_VALUES_MAX) return null;
    const values: string[] = [];
    for (const v of list) {
      if (typeof v !== 'string') return null;
      const one = v.replace(/\s+/g, ' ').trim();
      if ([...one].length > DEVICE_NAME_MAX) return null;
      if (one !== '') values.push(one);
    }
    if (values.length > 0) out[key as keyof NameParts] = values;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const sameParts = (a: NameParts | undefined, b: NameParts | undefined): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** A device name as kept: one line, trimmed, at most DEVICE_NAME_MAX characters; empty for none. */
export function cleanDeviceName(name: unknown): string {
  if (typeof name !== 'string') return '';
  return [...name.replace(/\s+/g, ' ').trim()].slice(0, DEVICE_NAME_MAX).join('');
}

/**
 * Who may sign a record: the root, on its own authority, or a member with its
 * delegations from the root (an Admin's `/workspace`, a Manager's
 * `/workspace/manage`, a Collaborator's `/workspace/files`).
 */
export interface Signer {
  principal: Principal;
  /** Its delegations from the root, in a container; null for the root itself. */
  membership: Uint8Array | null;
}

/**
 * An invocation of `cmd` as `signed` makes it, or, when this device's
 * delegations don't cover `cmd`, its own invocation about itself (`self`),
 * naming the workspace: the log takes that only where what a group gives the
 * device's member is the authority (groups.ts `selfInvoked`).
 */
export async function signedOrSelf(signer: Signer, rootDid: Did, cmd: string, args: Record<string, unknown>): Promise<{ ucan: string; self?: Did }> {
  try {
    return { ucan: await signed(signer, rootDid, cmd, args) };
  } catch (e) {
    if (signer.principal.did() === rootDid) throw e;
    const self = signer.principal.did();
    const inv = await invoke({ issuer: signer.principal, subject: self, cmd, args: { ...args, root: rootDid }, proofs: [], expiration: null });
    return { ucan: b4a.toString(invocationContainer(inv), 'base64'), self };
  }
}

/** An invocation of `cmd` about the workspace `rootDid`, as a record carries it. */
export async function signed(signer: Signer, rootDid: Did, cmd: string, args: Record<string, unknown>): Promise<string> {
  let proofs: readonly import('@workspace.sh/ucan-boundary').Delegated[] = [];
  if (signer.principal.did() !== rootDid) {
    // The most specific chain first: a grant on a path also carries the joining it
    // allows with no path, which its path-limited `/workspace/files` covers too (#186).
    const chains = signer.membership ? await readChains(signer.membership) : [];
    const chain = chainFor([...chains].sort((a, b) => b.at(-1)!.cmd.length - a.at(-1)!.cmd.length), cmd);
    if (!chain) throw new Error(`this device may not ${cmd} in this workspace`);
    proofs = chain;
  }
  // Recorded for good: the log decides, and `apply` reads no clock.
  const inv = await invoke({ issuer: signer.principal, subject: rootDid, cmd, args, proofs, expiration: null });
  return b4a.toString(invocationContainer(inv), 'base64');
}

/**
 * The invocation a record carries, when it is a valid one of `cmd` about this
 * workspace: its issuer, arguments, CID and chain. Checked as the gate checks
 * one, but with no clock (`apply` reads none) and no revocations (they are in
 * another log; the gate refuses a revoked device at its next connection).
 */
async function authorised(
  block: { ucan?: unknown },
  rootDid: Did,
  cmd: string,
): Promise<{ issuer: Did; args: Record<string, unknown>; cid: string; holders: Did[]; held: string | null; limited: boolean } | null> {
  if (typeof block.ucan !== 'string') return null;
  const checked = await checkInvocation(b4a.from(block.ucan, 'base64'), { audience: rootDid, subject: rootDid, cmd, now: 0 });
  if (!checked.ok) return null;
  const held = checked.invocation.proofs.at(-1)?.cmd ?? null;
  // A policy anywhere on the chain (a path) limits it to what the invoker names: whoever signs supplies the arguments.
  const limited = checked.invocation.proofs.some((p) => p.policy.length > 0);
  return { issuer: checked.invocation.issuer, args: checked.invocation.args, cid: checked.invocation.cid, holders: checked.holders, held, limited };
}

/**
 * How far the issuer of a managing invocation reaches over the whole
 * workspace: the root's own, else what its chain gives it (`/workspace` is an
 * Admin's, `/workspace/manage` a Manager's), never above the role the log last
 * gave it. A chain a policy limits (a Manager given a path) reaches nothing
 * here: its invoker names the path it meets the policy with, so only a record
 * that checks that path against the issuer's rank there (`pathRank`) honours
 * it. Someone the log hasn't admitted, or has removed, or admitted to paths
 * alone, reaches nothing.
 */
export function reachOf(a: { issuer: Did; held: string | null; limited?: boolean }, rootDid: Did, state: Membership): number {
  if (a.issuer === rootDid) return OWNER_RANK;
  const member = state.via.get(a.issuer) ?? a.issuer;
  if (!state.members.has(a.issuer) || state.removed.has(a.issuer) || state.removed.has(member) || state.scoped.has(member)) return -1;
  if (a.limited === true) return -1;
  const chain = a.held === '/workspace' ? RANK.admin : a.held?.startsWith('/workspace/manage') ? RANK.manager : -1;
  const own = state.roles.get(member);
  const group = groupRole(state, member);
  const given = own === undefined && group === null ? undefined : roleOf(state, member);
  return given === undefined ? chain : Math.min(chain, RANK[given]);
}

/** The rank `did` has now, for a record that would change it: the root's, its role's, or none for someone not a member. */
export function rankNow(state: Membership, rootDid: Did, did: Did): number {
  if (did === rootDid) return OWNER_RANK;
  if (!state.members.has(did) || state.removed.has(did)) return -1;
  return RANK[roleOf(state, did)];
}

/**
 * Whether `cert` is `person`'s delegation to `did`, from the person's own
 * workspace: its chain starts at the person key and ends at this device.
 */
async function certifies(cert: unknown, person: Did, did: Did): Promise<boolean> {
  if (typeof cert !== 'string') return false;
  try {
    const chains = await readChains(b4a.from(cert, 'base64'));
    for (const chain of chains) {
      const leaf = chain.at(-1)!;
      if (leaf.audience !== did) continue;
      if ((await checkChain(chain, { holder: did, subject: person, cmd: leaf.cmd, now: 0 })).ok) return true;
    }
    return false;
  } catch {
    return false;
  }
}


/** A record's path, written as paths are, or null where it isn't one inside the workspace. */
function sharedPath(path: string): string | null {
  try {
    return cleanPath(path) || null;
  } catch {
    return null;
  }
}

function parse(body: Uint8Array): Record<string, unknown> | null {
  try {
    const v = JSON.parse(b4a.toString(body));
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The system view's records, in order. */
export async function systemRecords(base: MultiLog, upTo: number = base.systemLength): Promise<SystemRecord[]> {
  const out: SystemRecord[] = [];
  for (let i = 0; i < upTo; i++) {
    const r = parse(await base.getSystem(i));
    if (r !== null) out.push(r as SystemRecord);
  }
  return out;
}

/** What `membership` folds records into. */
/** A folder or file shared with a member. */
export type MemberGrant = Extract<SystemRecord, { t: 'grant'; to: Did }>;

export interface Membership {
  members: Set<Did>;
  /** Members admitted to paths alone (#186 step 3): no whole-workspace grant, no root key; what they hold is their `grant`s. */
  scoped: Set<Did>;
  /** Paths shared with members, in order. */
  grants: MemberGrant[];
  removed: Set<Did>;
  writers: Map<Did, Array<{ key: LogKey; blobs?: LogKey }>>;
  /** The member that vouched for a device, for each member the admin did not admit itself. */
  via: Map<Did, Did>;
  /** The role the admin gave each member it admitted. Absent is an editor. */
  roles: Map<Did, Role>;
  /** Whether devices may meet through relays for this workspace: the admin's last word, else yes. */
  relaysAllowed: boolean;
  /** The only relays devices may use for this workspace, when the admin named some; null for any. */
  relaysOnly: RelayDescription[] | null;
  /**
   * Who the gate refuses because the log removed them: each removed member,
   * and each device it had vouched for then, with the record that removed
   * them. Admitting one again takes it out.
   */
  removals: Map<Did, Extract<SystemRecord, { t: 'remove' }>>;
  /** Invites taken back in the log: each invite's delegation CID, and who took it back. */
  uninvited: Map<string, Did[]>;
  /** Invite links made, by their delegation's CID. */
  invites: Map<string, Extract<SystemRecord, { t: 'invite' }>>;
  /** Who each invite admitted, as the `member` records that name it say. */
  inviteUses: Map<string, Set<Did>>;
  /** The workspace's groups (groups.ts). */
  groups: Groups;
}

/**
 * Whether the invite `id` was taken back in the log by someone a claim's
 * answer honours: the Owner, the member whose device made it (`maker`), or
 * an Admin.
 */
export function takenBack(state: Membership, rootDid: Did, id: string, maker: Did): boolean {
  const member = (did: Did) => state.via.get(did) ?? did;
  return (state.uninvited.get(id) ?? []).some(
    (by) => by === rootDid || member(by) === member(maker) || rankNow(state, rootDid, by) >= RANK.admin,
  );
}

/**
 * The devices a joiner may meet through a relay to be let in: `self` (the
 * Owner's device), then every Admin's device, then every Manager's, newest
 * first, none removed, at most `max`. The grant index carries them, and it
 * must fit one DHT record.
 */
export function answeringDevices(state: Membership, rootDid: Did, self: Did, max: number): Did[] {
  const newest = [...state.members].reverse().filter((did) => did !== self && did !== rootDid);
  const ranked = (role: Role) => newest.filter((did) => rankNow(state, rootDid, did) === RANK[role]);
  return [self, ...ranked('admin'), ...ranked('manager')].slice(0, max);
}

/**
 * What `did` may do: its own role, or for a vouched device the role of the
 * member that vouched for it; or what a group it is in is given, when that is
 * higher (Levels rule 2).
 */
export function roleOf(state: Membership, did: Did): Role {
  const own = state.roles.get(state.via.get(did) ?? did) ?? 'editor';
  const group = groupRole(state, did);
  return group !== null && RANK[group] > RANK[own] ? group : own;
}

/** The devices `did` vouched for. */
function vouchedBy(state: Membership, did: Did): Did[] {
  return [...state.via].filter(([, by]) => by === did).map(([device]) => device);
}

/** Who is a member, who is removed, and each DID's writer keys, from records in order. */
export function membership(records: readonly SystemRecord[]): Membership {
  const members = new Set<Did>();
  const removed = new Set<Did>();
  const writers = new Map<Did, Array<{ key: LogKey; blobs?: LogKey }>>();
  const via = new Map<Did, Did>();
  const roles = new Map<Did, Role>();
  const removals = new Map<Did, Extract<SystemRecord, { t: 'remove' }>>();
  const uninvited = new Map<string, Did[]>();
  const invites = new Map<string, Extract<SystemRecord, { t: 'invite' }>>();
  const inviteUses = new Map<string, Set<Did>>();
  const scoped = new Set<Did>();
  const grants: MemberGrant[] = [];
  const state: Membership = { members, scoped, grants, removed, writers, via, roles, relaysAllowed: true, relaysOnly: null, removals, uninvited, invites, inviteUses, groups: new Map() };
  for (const r of records) {
    if (r.t === 'member') {
      members.add(r.did);
      removals.delete(r.did);
      if (r.invite) inviteUses.set(r.invite, (inviteUses.get(r.invite) ?? new Set()).add(r.did));
      if (r.via) {
        via.set(r.did, r.via);
      } else {
        via.delete(r.did);
        removed.delete(r.did);
        if (r.role) roles.set(r.did, r.role);
        else roles.delete(r.did);
        if (r.scoped) scoped.add(r.did);
        else scoped.delete(r.did);
      }
    } else if (r.t === 'grant') {
      if (r.to !== undefined) grants.push(r);
    } else if (r.t === 'ungrant') {
      if (r.to !== undefined) for (let i = grants.length - 1; i >= 0; i--) if (grants[i]!.to === r.to && grants[i]!.path === r.path) grants.splice(i, 1);
    } else if (r.t === 'role') {
      roles.set(r.did, r.role);
      // A viewer's writer keys, and those of the devices it vouched for, were taken away (unless a group still gives it more).
      if (!writesAnywhere(state, r.did, roleOf)) for (const did of [r.did, ...vouchedBy(state, r.did)]) writers.delete(did);
    } else if (r.t === 'remove') {
      // Its groups first, while the log still knows whose device it was (a linked device's member stays in them).
      foldGroups(state, r, roleOf);
      // What it vouched for goes with it.
      for (const device of vouchedBy(state, r.did)) {
        removals.set(device, r);
        members.delete(device);
        writers.delete(device);
        via.delete(device);
      }
      removed.add(r.did);
      removals.set(r.did, r);
      writers.delete(r.did);
      via.delete(r.did);
    } else if (r.t === 'uninvite') {
      uninvited.set(r.invite, [...(uninvited.get(r.invite) ?? []), r.by]);
    } else if (r.t === 'invite') {
      invites.set(r.id, r);
    } else if (r.t === 'relays') {
      state.relaysAllowed = r.allow;
      state.relaysOnly = r.allow && r.only ? r.only : null;
    } else if (r.t === 'writer') {
      const list = writers.get(r.did) ?? [];
      list.push({ key: r.key, ...(r.blobs ? { blobs: r.blobs } : {}) });
      writers.set(r.did, list);
    }
    if (r.t !== 'remove') foldGroups(state, r, roleOf);
  }
  return state;
}

/** This device's own store or log failed: not a record's doing, and not something to carry on past. */
class StoreFailed extends Error {
  constructor(cause: unknown) {
    super('the store failed', { cause });
  }
}

/** `target` with each method's failure marked as the store's. */
function guarded<T extends object>(target: T): T {
  return new Proxy(target, {
    get(of, name) {
      const value = Reflect.get(of, name, of) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const failed = (e: unknown): never => {
          throw new StoreFailed(e);
        };
        try {
          const out = (value as (...a: unknown[]) => unknown).apply(of, args);
          return out instanceof Promise ? out.catch(failed) : out;
        } catch (e) {
          return failed(e);
        }
      };
    },
  });
}

/** The longest a managing record is: the largest, a key given to many devices, is well under this. */
const MAX_RECORD_BYTES = 1024 * 1024;

/**
 * The workspace's `apply`. `baseKey` is read when a block is applied, never
 * before: a new base learns its key only once it exists. `rootDid` is the
 * workspace's root: every invocation a record carries must be about it.
 *
 * What it writes and what it refuses must be the same on every device: these
 * are the workspace's views, and two devices that build them differently hold
 * different workspaces. A change to either needs a new `FORMAT_VERSION`, so
 * that no older app applies a workspace made with it, and this one applies
 * none made before (docs/sync/multi-writer.md § The same views on every device).
 */
export function workspaceApply(baseKey: () => LogKey, rootDid: Did): BaseApply {
  return async (nodes, ownViews, ownHost) => {
    // A failure of this device's own store is marked as one, so it is never taken for a record that can't be read.
    const views = { data: guarded(ownViews.data), system: guarded(ownViews.system) };
    const host = guarded(ownHost);
    // Read once per batch from the system view (small: one record per member
    // and per writer), then kept in step with what this batch adds.
    const records: SystemRecord[] = [];
    for (let i = 0; i < views.system.length; i++) {
      const r = parse(await views.system.get(i));
      if (r !== null) records.push(r as SystemRecord);
    }
    let state = membership(records);
    let bound = new Map<LogKey, Extract<SystemRecord, { t: 'person' }>>();
    let named = new Map<LogKey, string>();
    // Each invocation counts once: one copied into a later block is not a second admission.
    let applied = new Set<string>();
    // What is held in step with the records, read from them.
    const reread = () => {
      state = membership(records);
      bound = new Map();
      named = new Map();
      applied = new Set();
      for (const r of records) {
        if (r.t === 'person') bound.set(r.key, r);
        if (r.t === 'name') named.set(r.key, r.name);
        if ('cid' in r && typeof r.cid === 'string') applied.add(r.cid);
      }
    };
    reread();
    const record = async (r: SystemRecord) => {
      records.push(r);
      if ('cid' in r && typeof r.cid === 'string') applied.add(r.cid);
      // Groups follow every record that changes them (groups.ts); the other branches keep `state` themselves.
      if (r.t === 'group' || r.t === 'key' || r.t === 'grant' || r.t === 'ungrant') foldGroups(state, r, roleOf);
      await views.system.append(enc(r));
    };
    const authorisedOnce = async (block: Record<string, unknown>, cmd: string) => {
      const a = await authorised(block, rootDid, cmd);
      return a === null || applied.has(a.cid) ? null : a;
    };

    for (const node of nodes) {
      // A record that can't be read is skipped, the same on every device: it never stops the log.
      try {
        const block = node.value;
        if (block === null || block.length === 0) continue;
        const body = block.subarray(1);
        if (block[0] === DATA) {
          // Only writers' blocks reach here unacknowledged; an optimistic data
          // block from anyone else is never acknowledged, so never applied.
          if (node.optimistic) continue;
          // A document block names the paths it touches and the key it is sealed
          // under (#186): its writer must be able to edit every one of them, and
          // the key's scope cover them all. Anything else is dropped here, on
          // every device alike.
          const sealed = readBlock(body);
          if (sealed === null || !(await mayWriteBlock(node.from, sealed.header, baseKey(), rootDid, records, state))) continue;
          const moves = tablesMovedIn(sealed.header, records);
          if (moves.length > 0) await record({ t: 'table-moved', moves });
          await views.data.append(authored(node.from, body));
          continue;
        }
        if (block[0] !== SYSTEM || block.length > MAX_RECORD_BYTES) continue;
        const v = parse(body);
        if (v === null) continue;

        // Managing records come from writers, or optimistically from an Admin or
        // Manager that isn't a writer yet: the invocation is the authority,
        // and its issuer reaches no further than its own role (§ Levels rule 3).
        if (v.t === 'member') {
          const a = await authorisedOnce(v, MEMBERS_ADD);
          if (a === null || !isDid(a.args.did)) continue;
          const did = a.args.did;
          const role = isRole(a.args.role) ? a.args.role : undefined;
          const invite = typeof a.args.invite === 'string' && a.args.invite.length <= 200 ? a.args.invite : undefined;
          // Its reach over the whole workspace: none for a chain limited to a path.
          const reach = reachOf(a, rootDid, state);
          const now = rankNow(state, rootDid, did);
          if (did === rootDid) continue;
          if (a.args.path === undefined) {
            if (RANK[role ?? 'editor'] > reach || now > reach) continue;
          } else {
            // Admitted to a path alone, naming it, by one who manages there at that role (a Manager given
            // that path alone signs only with it). Someone already in the workspace, or a device a member
            // linked, is narrowed to a path only by one who reaches them over the whole workspace.
            const path = a.args.path;
            if (a.args.scoped !== true || !isWorkspacePath(path) || role === 'admin') continue;
            if (pathRank(state, rootDid, a.issuer, path) < Math.max(RANK.manager, RANK[role ?? 'editor'])) continue;
            if (state.via.has(did) || (now >= 0 && (reach < RANK.manager || now > reach))) continue;
          }
          // Nobody in a group given a role on the whole workspace is admitted to paths alone (groups.ts).
          if (a.args.scoped === true && groupsOf(state, did).some((g) => g.role !== null)) continue;
          if (node.optimistic) await host.ackWriter(node.from);
          state.members.add(did);
          state.removed.delete(did);
          state.removals.delete(did);
          state.via.delete(did);
          if (role) state.roles.set(did, role);
          else state.roles.delete(did);
          if (invite) state.inviteUses.set(invite, (state.inviteUses.get(invite) ?? new Set()).add(did));
          // Admitted to paths alone: what it holds comes from `grant` records, never a whole-workspace grant or the root key.
          const scoped = a.args.scoped === true;
          if (scoped) state.scoped.add(did);
          else state.scoped.delete(did);
          // When, whole seconds, as the invocation says: the Members list's `joined`.
          const at = typeof a.args.at === 'number' && Number.isSafeInteger(a.args.at) ? { at: a.args.at } : {};
          await record({ t: 'member', did, ...(role ? { role } : {}), ...(scoped ? { scoped: true as const } : {}), cid: a.cid, ...(invite ? { invite } : {}), ...at });
        } else if (v.t === 'key') {
          // A content key (workspace-protocol#186). Minting one is sharing
          // (`/workspace/files/share/key`): a Viewer never mints. Adding boxes to
          // a key already in the log gives it only to those the log admits to
          // its scope, so anyone who reads there may (`/workspace/files/read/key`),
          // as a Viewer's device does for the devices it links. A path scope's
          // invocation names its path, so a grant's `.path` policy decides it.
          // Or a device's own invocation, when what a group gives its member is the authority (groups.ts).
          const selfMinted = v.self === undefined ? null : await selfInvoked(v, KEY_MINT, rootDid);
          const minted = (await authorisedOnce(v, KEY_MINT)) ?? (selfMinted !== null && !applied.has(selfMinted.cid) ? selfMinted : null);
          const selfGiven = minted !== null || v.self === undefined ? null : await selfInvoked(v, KEY_GIVE, rootDid);
          const a = minted ?? (await authorisedOnce(v, KEY_GIVE)) ?? (selfGiven !== null && !applied.has(selfGiven.cid) ? selfGiven : null);
          if (a === null) continue;
          const ref = readKeyRef(a.args);
          const read = readBoxes(a.args.sealedBy);
          if (ref === null || read === null) continue;
          // Boxes this giver already gave for this key add nothing: its devices can give the same one at once, and a
          // record of nothing but those is kept by no device. Only its recipient can tell whether a box opens, so
          // another giver's box for the same recipient is kept: one that opens to something else never shuts out one
          // that opens. One box per giver (a member, with the devices it linked) bounds what anyone adds.
          const giver = a.issuer === rootDid ? rootDid : (state.via.get(a.issuer) ?? a.issuer);
          const given = boxesGiven(records, ref, state, rootDid);
          const boxes = read.filter((b, i) => !given.has(`${giver}>${boxName(b)}`) && read.findIndex((c) => boxName(c) === boxName(b)) === i);
          if (boxes.length === 0 && minted === null) continue;
          if (a.held === null && a.issuer !== rootDid && !groupKeyAuthority(state, a.issuer, ref.scope, minted !== null ? RANK.editor : RANK.viewer)) continue;
          if (ref.scope.kind === 'group') {
            // A group's key (groups.ts): to its members' devices alone.
            const groupKnown = records.some((r) => r.t === 'key' && sameKey(r, ref));
            if (!groupKeyAllowed(state, rootDid, ref, a.issuer, boxes, minted !== null, groupKnown, (d) => writesAnywhere(state, d, roleOf))) continue;
            if (node.optimistic) await host.ackWriter(node.from);
            await record({ t: 'key', ...ref, by: a.issuer, sealedBy: boxes, cid: a.cid });
            continue;
          }
          const scopePath = ref.scope.kind === 'root' ? null : ref.scope.path;
          // A path's editors' key (editors.ts) is minted, given and held by those who edit there, and nobody else.
          if (scopePath !== null && (a.args.path !== scopePath || !isWorkspacePath(scopePath))) continue;
          const issuer = a.issuer === rootDid ? rootDid : (state.via.get(a.issuer) ?? a.issuer);
          const reach = scopePath === null ? wholeRank(state, rootDid, a.issuer) : pathRank(state, rootDid, a.issuer, scopePath);
          const editors = ref.scope.kind === 'editors';
          if (reach < (minted !== null || editors ? RANK.editor : RANK.viewer)) continue;
          const known = records.some((r) => r.t === 'key' && sameKey(r, ref));
          if (minted === null && !known) continue;
          // A new key is minted at the next epoch for its scope, or at the newest one, as two devices minting at once
          // both do (writers use the lowest id): never further ahead, so the next rotation always has an epoch to take.
          if (!known) {
            const newest = newestEpoch(records, ref.scope);
            if (ref.epoch !== newest + 1 && ref.epoch !== newest) continue;
          }
          let fits = true;
          for (const b of boxes) {
            if ('to' in b) {
              // Never the root key to someone admitted to paths alone; otherwise anyone the log admits to the scope.
              const rank = scopePath === null ? wholeRank(state, rootDid, b.to) : pathRank(state, rootDid, b.to, scopePath);
              if (scopePath === null && state.scoped.has(state.via.get(b.to) ?? b.to)) fits = false;
              else if (issuer !== rootDid && b.to !== rootDid && rank < (editors ? RANK.editor : RANK.viewer)) fits = false;
            } else {
              // Under a key of a folder above it, already in the log; the root's key has nothing above it.
              const parent = b.under;
              const above =
                scopePath !== null &&
                !editors &&
                (parent.scope.kind === 'root' ||
                  (parent.scope.kind === 'path' && parent.scope.path.endsWith('/') && parent.scope.path !== scopePath && pathUnder(scopePath, parent.scope.path)));
              const known = (ref: KeyRef) => records.some((r) => r.t === 'key' && sameKey(r, ref));
              // Or under the key of a group the path was given to (groups.ts).
              if (!(above && known(parent)) && !(scopePath !== null && !editors && groupHoldsUnder(state, parent, scopePath, known))) fits = false;
            }
            if (!fits) break;
          }
          if (!fits) continue;
          if (node.optimistic) await host.ackWriter(node.from);
          await record({ t: 'key', ...ref, by: a.issuer, sealedBy: boxes, cid: a.cid });
        } else if (v.t === 'grant') {
          // A folder or file shared with a member (#186 step 3): an invocation of
          // `/workspace/files/share {path, did, role}`, so a grant's own `.path`
          // policy limits where its holder shares. The issuer shares only what it
          // holds, at its role there or below (Levels rule 3), and only with a
          // member admitted itself.
          const a = await authorisedOnce(v, SHARE);
          if (a !== null && a.args.group !== undefined) {
            // Given to a group (groups.ts): no delegation of its own; its members hold it through the log.
            const g = isWorkspacePath(a.args.path) ? groupGrantRecord(a, state, pathRank(state, rootDid, a.issuer, a.args.path)) : null;
            if (g === null) continue;
            if (node.optimistic) await host.ackWriter(node.from);
            await record(g);
            continue;
          }
          if (a === null || !isDid(a.args.did) || !isWorkspacePath(a.args.path) || !isRole(a.args.role) || a.args.role === 'admin') continue;
          const did = a.args.did;
          const path = a.args.path;
          const role = a.args.role;
          if (did === rootDid || !state.members.has(did) || state.removed.has(did) || state.via.has(did)) continue;
          const reach = pathRank(state, rootDid, a.issuer, path);
          if (reach < RANK.editor || RANK[role] > reach) continue;
          if (typeof v.envelope !== 'string' || !(await pathGrantHolds(v.envelope, a.issuer, did, path, role, rootDid))) continue;
          if (node.optimistic) await host.ackWriter(node.from);
          const grant: MemberGrant = { t: 'grant', to: did, path, role, by: a.issuer, envelope: v.envelope, cid: a.cid };
          state.grants.push(grant);
          await record(grant);
        } else if (v.t === 'ungrant') {
          // A path taken back from a member: by anyone who could have given what
          // it holds there, at its role on that path or above (Levels rule 3).
          // Its key is renewed lazily, at the next write under it (#186).
          const a = await authorisedOnce(v, SHARE);
          if (a !== null && a.args.group !== undefined) {
            // From a group (groups.ts): writer keys it took away leave the base here.
            const r = isWorkspacePath(a.args.path) ? groupUngrantRecord(a, state, pathRank(state, rootDid, a.issuer, a.args.path)) : null;
            if (r === null) continue;
            if (node.optimistic) await host.ackWriter(node.from);
            const before = new Map(state.writers);
            await record(r);
            for (const key of writersDropped(before, state.writers)) await host.removeWriter(key);
            continue;
          }
          if (a === null || a.args.ungrant !== true || !isDid(a.args.did) || !isWorkspacePath(a.args.path)) continue;
          const did = a.args.did;
          const path = a.args.path;
          const held = state.grants.filter((g) => g.to === did && g.path === path);
          if (held.length === 0) continue;
          const reach = pathRank(state, rootDid, a.issuer, path);
          if (reach < RANK.editor || held.some((g) => RANK[g.role] > reach)) continue;
          if (node.optimistic) await host.ackWriter(node.from);
          for (let i = state.grants.length - 1; i >= 0; i--) if (state.grants[i]!.to === did && state.grants[i]!.path === path) state.grants.splice(i, 1);
          await record({ t: 'ungrant', to: did, path, by: a.issuer, cid: a.cid });
        } else if (v.t === 'group') {
          // Groups (groups.ts): checked there against reach; writer keys a group change takes away leave the base here.
          const a = await authorisedOnce(v, GROUPS);
          const r = a === null ? null : groupRecord(a, rootDid, state);
          if (r === null) continue;
          if (node.optimistic) await host.ackWriter(node.from);
          const before = new Map(state.writers);
          await record(r);
          for (const key of writersDropped(before, state.writers)) await host.removeWriter(key);
        } else if (v.t === 'relays') {
          const a = await authorisedOnce(v, SETTINGS_RELAYS);
          if (a === null || typeof a.args.allow !== 'boolean' || reachOf(a, rootDid, state) < RANK.manager) continue;
          const allow = a.args.allow;
          const only = allow && a.args.only !== undefined ? relayList(a.args.only) : null;
          // A list that does not read as relays is refused whole, not trimmed.
          if (only === undefined) continue;
          if (state.relaysAllowed === allow && JSON.stringify(state.relaysOnly) === JSON.stringify(only)) continue;
          if (node.optimistic) await host.ackWriter(node.from);
          state.relaysAllowed = allow;
          state.relaysOnly = only;
          await record({ t: 'relays', allow, ...(only ? { only } : {}), cid: a.cid });
        } else if (v.t === 'role') {
          const a = await authorisedOnce(v, MEMBERS_ROLE);
          if (a === null || !isDid(a.args.did) || !isRole(a.args.role)) continue;
          const did = a.args.did;
          const role = a.args.role;
          // Only for a member admitted itself: a vouched device has the role of the member that vouched for it.
          if (!state.members.has(did) || state.removed.has(did) || state.via.has(did)) continue;
          if ((state.roles.get(did) ?? 'editor') === role) continue;
          const reach = reachOf(a, rootDid, state);
          if (did === rootDid || RANK[role] > reach || rankNow(state, rootDid, did) > reach) continue;
          if (node.optimistic) await host.ackWriter(node.from);
          state.roles.set(did, role);
          if (!writesAnywhere(state, did, roleOf)) {
            for (const d of [did, ...vouchedBy(state, did)]) {
              for (const w of state.writers.get(d) ?? []) await host.removeWriter(w.key);
              state.writers.delete(d);
            }
          }
          await record({ t: 'role', did, role, cid: a.cid });
        } else if (v.t === 'remove') {
          const a = await authorisedOnce(v, MEMBERS_REMOVE);
          if (a === null || !isDid(a.args.did)) continue;
          const did = a.args.did;
          // Only one who manages the whole workspace removes, and only someone it reaches: a chain limited to a
          // path reaches -1, which would otherwise pass for anyone not a member yet, and remove them ahead of time.
          const reach = reachOf(a, rootDid, state);
          if (did === rootDid || reach < RANK.manager || rankNow(state, rootDid, did) > reach) continue;
          if (node.optimistic) await host.ackWriter(node.from);
          // Kept with the invocation, which a gate refusing the device sends it as the reason.
          const at = typeof a.args.at === 'number' && Number.isSafeInteger(a.args.at) ? { at: a.args.at } : {};
          const removal: SystemRecord = { t: 'remove', did, cid: a.cid, ucan: v.ucan as string, ...at };
          // Its groups first, while `via` still says whose device it was (groups.ts).
          foldGroups(state, removal, roleOf);
          for (const d of [did, ...vouchedBy(state, did)]) {
            for (const w of state.writers.get(d) ?? []) await host.removeWriter(w.key);
            state.writers.delete(d);
            state.via.delete(d);
            state.removals.set(d, removal);
            if (d !== did) state.members.delete(d);
          }
          state.removed.add(did);
          await record(removal);
        } else if (v.t === 'invite') {
          // An invite link made: its chain is its own authority, signed by its
          // maker, and the log takes it only from a maker who reaches its role.
          const i = await invited(v.chain, rootDid, state);
          if (i === null || applied.has(i.id)) continue;
          if (node.optimistic) await host.ackWriter(node.from);
          const at = typeof v.at === 'number' && Number.isSafeInteger(v.at) ? v.at : 0;
          const r: Extract<SystemRecord, { t: 'invite' }> = { t: 'invite', ...i, at, cid: i.id };
          state.invites.set(i.id, r);
          await record(r);
        } else if (v.t === 'uninvite') {
          // Anyone who manages may record it; whoever answers a claim decides
          // whether to honour it (the invite's maker's, the Owner's or an Admin's).
          const a = await authorisedOnce(v, MEMBERS_UNINVITE);
          if (a === null || typeof a.args.invite !== 'string' || a.args.invite.length > 200) continue;
          // A path invite's names its path, which a Manager given that path alone needs to sign it: then it
          // reaches only an invite the log has to that path, as a Manager there.
          const path = typeof a.args.path === 'string' && isWorkspacePath(a.args.path) ? a.args.path : undefined;
          const onPath = path !== undefined && state.invites.get(a.args.invite)?.path === path && pathRank(state, rootDid, a.issuer, path) >= RANK.manager;
          if (reachOf(a, rootDid, state) < RANK.manager && !onPath) continue;
          if (node.optimistic) await host.ackWriter(node.from);
          state.uninvited.set(a.args.invite, [...(state.uninvited.get(a.args.invite) ?? []), a.issuer]);
          await record({ t: 'uninvite', invite: a.args.invite, by: a.issuer, cid: a.cid, ...(path ? { path } : {}) });
        } else if (v.t === 'deliver') {
          // A grant for a member, from anyone who manages: a writer's block, or
          // optimistically one from a manager that isn't a writer yet. The envelope is its own authority (its
          // chain from the root, signed by whoever made it); the log decides
          // that it is for the role it gives the member now.
          if (typeof v.envelope !== 'string') continue;
          const d = await deliverable(v.envelope, rootDid, state);
          if (d === null || applied.has(d.cid)) continue;
          if (node.optimistic) await host.ackWriter(node.from);
          await record({ t: 'deliver', ...d, envelope: v.envelope });
        } else if (v.t === 'device' && !node.optimistic && isDid(v.did) && typeof v.membership === 'string') {
          // A member vouches for another device. Never optimistic, so only a
          // writer's block; the writer must be a member admitted itself, so what
          // was vouched for cannot vouch on. The block carries the device's
          // delegations, each issued by that member on its own chain.
          const by = [...state.writers].find(([, keys]) => keys.some((w) => w.key === node.from))?.[0];
          if (by === undefined || !state.members.has(by) || state.removed.has(by) || state.via.has(by)) continue;
          if (state.members.has(v.did) || state.removed.has(v.did)) continue;
          if (!(await delegatedBy(v.membership, by, v.did, rootDid))) continue;
          state.members.add(v.did);
          state.via.set(v.did, by);
          await record({ t: 'member', did: v.did, via: by, membership: v.membership });
        } else if (v.t === 'person' && !node.optimistic) {
          // A device says whose it is, or that it is no one's: its own
          // invocation, tying it to the log it writes to.
          const a = await authorised(v, rootDid, ATTRIBUTE);
          if (a === null || a.args.writerKey !== node.from || a.args.base !== baseKey()) continue;
          const did = a.issuer;
          const person = a.args.person;
          const last = bound.get(node.from);
          if (person === null) {
            if (!last || last.person === null || last.did !== did) continue;
            const r: SystemRecord = { t: 'person', key: node.from, did, person: null, name: '', at: views.data.length };
            bound.set(node.from, r);
            await record(r);
            continue;
          }
          if (!isDid(person)) continue;
          const name = cleanDeviceName(a.args.name);
          const parts = cleanNameParts(a.args.parts);
          if (parts === null) continue;
          if (last && last.did === did && last.person === person && last.name === name && sameParts(last.parts, parts)) continue;
          if (!(await certifies(v.cert, person, did))) continue;
          const r: SystemRecord = { t: 'person', key: node.from, did, person, name, ...(parts ? { parts } : {}), at: views.data.length };
          bound.set(node.from, r);
          await record(r);
        } else if (v.t === 'join') {
          // Or the device's own invocation, when a group is what lets its member write (groups.ts).
          const a = (await authorised(v, rootDid, JOIN)) ?? (v.self === undefined ? null : await selfInvoked(v, JOIN, rootDid));
          if (a === null || a.args.base !== baseKey() || a.args.writerKey !== node.from) continue;
          const did = a.issuer;
          const blobs = typeof a.args.blobs === 'string' ? (a.args.blobs as LogKey) : undefined;
          const values = typeof a.args.values === 'string' && /^[0-9a-f]{64}$/.test(a.args.values) ? (a.args.values as LogKey) : undefined;
          if (!state.members.has(did) || state.removed.has(did)) continue;
          if (a.held === null ? !groupWrites(state, did) : !writesAnywhere(state, did, roleOf)) continue;
          if ((state.writers.get(did) ?? []).some((w) => w.key === node.from)) continue;
          await host.ackWriter(node.from);
          await host.addWriter(node.from, { indexer: false });
          state.writers.set(did, [...(state.writers.get(did) ?? []), { key: node.from, ...(blobs ? { blobs } : {}) }]);
          await record({ t: 'writer', did, key: node.from, ...(blobs ? { blobs } : {}), ...(values ? { values } : {}) });
        } else if (v.t === 'share' && !node.optimistic) {
          const a = await authorisedOnce(v, SHARE);
          const share = parseShare(a?.args);
          if (a === null || share === null) continue;
          // Whoever records a link shares only where it may edit (#185), each path it covers (#186).
          const shared = [share.scope.path, ...(share.scope.also ?? [])].map((p, i) => (i === 0 && share.scope.kind === 'folder' ? asFolder(p) : p));
          // The Owner's own device (the base's first writer) signs as itself, on the root's grant, and isn't a recorded member.
          if (node.from !== baseKey() && shared.some((p) => pathRank(state, rootDid, a.issuer, p) < RANK.editor)) continue;
          const last = [...records].reverse().find((r) => (r.t === 'share' || r.t === 'unshare') && r.id === share.id);
        // A link's key is sealed only to the Owner, the device saying so, and those who may serve it: who may
        // view its path for a view link, who may edit it for an edit link or a form.
        const hostBoxesFor = (boxes: readonly KeyBox[], scope: LinkScope, issuer: Did): KeyBox[] => {
            const by = state.via.get(issuer) ?? issuer;
          const need = servingRank(share.access);
          return boxes.flatMap((b) => ('to' in b && (b.to === rootDid || b.to === issuer || (!state.removed.has(b.to) && rankOnAll(state, rootDid, b.to, scope) >= need)) ? [{ to: b.to, box: b.box, by }] : []));
          };
        {
          // A link stays what it was made as. Any member who may edit there may say where its files went and
          // give its key on; nobody turns it back on, or turns it into another kind of link.
            if (last === undefined) {
              // First recorded by whoever made it: a device that missed that record doesn't take a later one for it.
              // A link's key, meeting and grant are its own: none may be copied into a second link, whose end
              // would end the first one too.
              const taken = records.some((r) => r.t === 'share' && (r.hostDid === share.hostDid || r.meet === share.meet));
              const meets = share.meet === b4a.toString(formMeetOf(publicKeyFromDid(share.hostDid!)), 'hex');
            // A form's grant comes from the link's own key; a link to files, from the member who made it.
            if (!taken && meets && (share.access !== 'form' || (await grantedBy(share.grant!, share.hostDid!, share.guest, share.id)))) {
              await record({ t: 'share', ...share, hostBoxes: hostBoxesFor(share.hostBoxes!, share.scope, a.issuer), madeBy: a.issuer, cid: a.cid });
              }
            }
          else if (last.t === 'share' && sameLink(last, share) && (node.from === baseKey() || pathRank(state, rootDid, a.issuer, linkPath(last.scope)) >= RANK.editor)) {
              // Said by someone who may edit the table where it was: where it is now, and who else holds its key
              // (an editor who came later is given it).
            // Only a form is followed to where its table went: what a link to files covers is what it was made
            // with. Who may be given its key is asked of everything it covers.
            const scope = last.access === 'form' ? { ...last.scope, path: share.scope.path } : last.scope;
            const hostBoxes = hostBoxesOf(last.hostBoxes ?? [], hostBoxesFor(share.hostBoxes ?? [], scope, a.issuer));
            if (last.scope.path !== scope.path || hostBoxes.length > (last.hostBoxes?.length ?? 0)) {
              await record({ ...last, scope, hostBoxes, updatedAt: share.updatedAt, cid: a.cid });
              }
            }
          }
        } else if (v.t === 'unshare' && !node.optimistic) {
          const a = await authorisedOnce(v, SHARE);
          if (a === null || typeof a.args.share !== 'string' || typeof a.args.updatedAt !== 'number') continue;
          const made = [...records].reverse().find((r) => r.t === 'share' && r.id === a.args.share);
        // Only whoever made the share, the workspace's root, or a Manager of its path takes it back: whoever can
        // take someone's access away can end the link whose key they still hold.
        // A Manager of everything it covers, and of everywhere it has been: moving a link gives nobody the right.
        const had = records.filter((r): r is Extract<SystemRecord, { t: 'share' }> => r.t === 'share' && r.id === a.args.share);
        const manages = had.length > 0 && (node.from === baseKey() || had.every((r) => rankOnAll(state, rootDid, a.issuer, r.scope) >= RANK.manager));
          if (!made || (made.t === 'share' && made.madeBy !== a.issuer && a.issuer !== rootDid && !manages)) continue;
          const revocations = Array.isArray(a.args.revoke) ? a.args.revoke.filter((r): r is string => typeof r === 'string') : [];
          await record({ t: 'unshare', id: a.args.share, updatedAt: a.args.updatedAt, madeBy: a.issuer, cid: a.cid, revocations });
        } else if (v.t === 'form' || v.t === 'form-entry' || v.t === 'form-taken') {
          // Forms (forms.ts): an invocation from a member's chain, or the device's own, since what decides
          // is the log: who manages or edits the table's path, and who the form names as its senders.
          const cmd = v.t === 'form' ? FORM_PUBLISH : v.t === 'form-entry' ? FORM_SUBMIT : FORM_TAKE;
          const self = v.self === undefined ? null : await selfInvoked(v, cmd, rootDid);
          const a = (await authorisedOnce(v, cmd)) ?? (self !== null && !applied.has(self.cid) ? self : null);
          if (a === null) continue;
          // The Owner's own device (the base's first writer) isn't a recorded member.
          const rankOn = (path: unknown) => (node.from === baseKey() ? OWNER_RANK : typeof path === 'string' ? pathRank(state, rootDid, a.issuer, path) : -1);
          const r =
            v.t === 'form'
              ? checkFormPublish(a, rankOn(a.args.path), records, RANK.manager)
              : v.t === 'form-entry'
                ? checkFormEntry(a, state, records, rootDid)
                : checkFormTaken(a, rankOn(a.args.path), records, RANK.editor);
          if (r === null) continue;
          if (node.optimistic) await host.ackWriter(node.from);
          await record(r);
        } else if (v.t === 'erase' || v.t === 'erase-done' || v.t === 'answer-days') {
          // Erasing (erase.ts): as with forms, the log says who may, so a device's own invocation will do.
          const invoked = async (cmd: string) => {
            const self = v.self === undefined ? null : await selfInvoked(v, cmd, rootDid);
            return (await authorisedOnce(v, cmd)) ?? (self !== null && !applied.has(self.cid) ? self : null);
          };
          const owner = node.from === baseKey();
          let r: ErasureRecord | null = null;
          if (v.t === 'erase-done') {
            const a = await invoked(ERASE_DONE);
            if (a !== null) r = checkEraseDone(a, owner || (state.members.has(a.issuer) && !state.removed.has(a.issuer) && !state.removed.has(state.via.get(a.issuer) ?? a.issuer)), node.from, records);
          } else if (v.t === 'answer-days') {
            const a = await invoked(ANSWER_DAYS);
            const path = a?.args.path;
            if (a !== null) r = checkAnswerDays(a, owner ? OWNER_RANK : typeof path === 'string' ? pathRank(state, rootDid, a.issuer, path) : -1, records, RANK);
          } else if (v.own === true) {
            const a = await invoked(ERASE_OWN);
            if (a !== null) r = checkEraseOwn(a, state, records, rootDid);
          } else {
            const a = await invoked(ERASE);
            const path = a?.args.path;
            if (a !== null) r = checkErase(a, owner ? OWNER_RANK : typeof path === 'string' ? pathRank(state, rootDid, a.issuer, path) : -1, owner ? OWNER_RANK : wholeRank(state, rootDid, a.issuer), records, RANK);
          }
          if (r === null) continue;
          if (node.optimistic) await host.ackWriter(node.from);
          await record(r);
        } else if (v.t === 'name' && !node.optimistic) {
          // Never optimistic, so only a writer's block: a device names the log
          // it writes to, and no other. A name it has already given records
          // nothing: restating it each session costs nothing, and a client that
          // restates it too often can't grow the log.
          const name = cleanDeviceName(v.name);
          if (named.get(node.from) === name) continue;
          named.set(node.from, name);
          await record({ t: 'name', key: node.from, name, at: views.data.length });
        }
      } catch (error) {
        if (error instanceof StoreFailed) throw error.cause;
        reread();
      }
    }
  };
}

/** The commands records invoke (docs/permissions/roles-and-sharing.md § Grants). */
export const MEMBERS_ADD = '/workspace/manage/members/add';
export const MEMBERS_REMOVE = '/workspace/manage/members/remove';
export const MEMBERS_ROLE = '/workspace/manage/members/role';
/** Not under the invite command, which an invite's own key holds: a link's holder can't take invites back. */
export const MEMBERS_UNINVITE = '/workspace/manage/members/uninvite';
export const SETTINGS_RELAYS = '/workspace/manage/settings/relays';
export const JOIN = '/workspace/files/edit/join';
export const ATTRIBUTE = '/workspace/files/edit/attribute';
export const SHARE = '/workspace/files/share';
/** Minting a content key: a sharer's (#186). */
export const KEY_MINT = '/workspace/files/share/key';
/** Giving a content key already minted to another holder the log admits: any member's. */
export const KEY_GIVE = '/workspace/files/read/key';

const sameKey = (a: KeyRef, b: KeyRef): boolean =>
  a.id === b.id && a.epoch === b.epoch && JSON.stringify(a.scope) === JSON.stringify(b.scope);

/** The rank `did` (a device, or the root) has over the whole workspace: none for a member admitted to paths alone. */
export function wholeRank(state: Membership, rootDid: Did, did: Did): number {
  if (did === rootDid) return OWNER_RANK;
  const member = state.via.get(did) ?? did;
  if (!state.members.has(member) || state.removed.has(member) || state.scoped.has(member)) return -1;
  return RANK[roleOf(state, member)];
}

/**
 * The rank `did` has on `path` (Levels rule 2): the highest its role on the
 * whole workspace, or any grant on the path or a folder above it, gives.
 */
export function pathRank(state: Membership, rootDid: Did, did: Did, path: string): number {
  let best = wholeRank(state, rootDid, did);
  if (best === OWNER_RANK) return best;
  const member = state.via.get(did) ?? did;
  if (!state.members.has(member) || state.removed.has(member)) return -1;
  for (const g of state.grants) if (g.to === member && pathUnder(path, g.path)) best = Math.max(best, RANK[g.role]);
  // And what its groups were given there (groups.ts).
  return Math.max(best, groupPathRank(state, member, path));
}

/**
 * The delegations a grant on a path carries: its role's commands, each
 * limited to the path, and, with no limit, connecting (the gate's invocation
 * names no path; what a connection reads is decided by keys) and, for a role
 * that writes, joining as a writer (every block it writes is still checked
 * against its paths in `apply`).
 */
export function pathGrantCommands(role: Role): { limited: readonly string[]; open: readonly string[] } {
  return { limited: ROLE_COMMANDS[role], open: writesFiles(role) ? [CONNECT, JOIN] : [CONNECT] };
}

/** Whether a grant (base64 delivery) is `by`'s to `to`, for exactly what a grant of `role` on `path` carries. */
async function pathGrantHolds(text: string, by: Did, to: Did, path: string, role: Role, rootDid: Did): Promise<boolean> {
  if (text.length > MAX_DELIVERY_CHARS) return false;
  try {
    const envelope = decodeDelivery(b4a.from(text, 'base64'));
    if (envelope === null || envelope.recipient !== to) return false;
    const chains = await readChains(envelope.ucan);
    const { limited, open } = pathGrantCommands(role);
    const want = JSON.stringify(pathPolicy(path));
    const seen = new Set<string>();
    for (const chain of chains) {
      const leaf = chain.at(-1)!;
      if (leaf.audience !== to || leaf.issuer !== by) return false;
      if (!(await checkChain(chain, { holder: to, subject: rootDid, cmd: leaf.cmd, now: 0, policies: false })).ok) return false;
      if (limited.includes(leaf.cmd) ? JSON.stringify(leaf.policy) !== want : !open.includes(leaf.cmd) || leaf.policy.length > 0) return false;
      seen.add(leaf.cmd);
    }
    return [...limited, ...open].every((cmd) => seen.has(cmd));
  } catch {
    return false;
  }
}

/** A folder's path as grants and scopes name it: ending `/`. */
export const asFolder = (path: string): string => (path.endsWith('/') ? path : `${path}/`);

/** Take `path` back from the member `did`: its grants on exactly that path end. */
export async function recordUngrant(base: MultiLog, signer: Signer, rootDid: Did, ungrant: { path: string; did: Did }): Promise<void> {
  const ucan = await signed(signer, rootDid, SHARE, { path: ungrant.path, did: ungrant.did, ungrant: true });
  await appendManaging(base, { t: 'ungrant', ucan });
}

/** Share `path` with the member `did` at `role`: the invocation, and the grant it gives (#186 step 3). */
export async function recordGrant(base: MultiLog, signer: Signer, rootDid: Did, grant: { path: string; did: Did; role: Role }, envelope: Envelope): Promise<void> {
  const ucan = await signed(signer, rootDid, SHARE, { path: grant.path, did: grant.did, role: grant.role });
  await appendManaging(base, { t: 'grant', ucan, envelope: b4a.toString(encodeDelivery(envelope), 'base64') });
}

/** Adding to a document without reading it: what an entry sealed to its readers (a form's answer) needs on its paths. */
export const FILES_ADD = '/workspace/files/edit/add';
const FILES_EDIT = '/workspace/files/edit';

/**
 * The chains a writer's device holds from the root, as far as the log knows:
 * for a member admitted itself, the newest grant delivered to it; for a device
 * a member vouched for, the delegations recorded with it. Null when the log
 * holds none for it (a member whose grant reached it some other way), and its
 * role in the log then stands for the whole workspace, as before path grants.
 */
async function writerChains(did: Did, records: readonly SystemRecord[], live: readonly Extract<SystemRecord, { t: 'grant' }>[]): Promise<Delegated[][] | null> {
  const granted: Delegated[][] = [];
  // The grants it holds now: a path taken back gives nothing more.
  for (const r of live) {
    if (r.to !== did) continue;
    try {
      const envelope = decodeDelivery(b4a.from(r.envelope, 'base64'));
      if (envelope !== null) granted.push(...(await readChains(envelope.ucan)));
    } catch {
      // A grant that doesn't read gives nothing.
    }
  }
  const whole = await wholeChains(did, records);
  return whole === null ? (granted.length > 0 ? granted : null) : [...whole, ...granted];
}

/** A writer's whole-workspace chains, as `writerChains` says. */
async function wholeChains(did: Did, records: readonly SystemRecord[]): Promise<Delegated[][] | null> {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i]!;
    try {
      if (r.t === 'deliver' && r.to === did) {
        const envelope = decodeDelivery(b4a.from(r.envelope, 'base64'));
        return envelope === null ? [] : await readChains(envelope.ucan);
      }
      if (r.t === 'member' && r.did === did && r.membership) return await readChains(b4a.from(r.membership, 'base64'));
    } catch {
      return [];
    }
  }
  return null;
}

/** What chains have been found to allow, so a block isn't checked against the same chain twice: `apply` reads no clock, so the answer never changes. */
const allowed = new Map<string, boolean>();
const ALLOWED_MAX = 20_000;

/** Whether one of `chains` lets `holder` invoke `cmd` with `args`: each chain's policy is checked as an invocation would be. */
async function chainsAllow(chains: readonly (readonly Delegated[])[], holder: Did, rootDid: Did, cmd: string, args: Record<string, unknown>): Promise<boolean> {
  for (const chain of chains) {
    if (chain.at(-1)?.audience !== holder) continue;
    const memo = `${chain.map((d) => d.cid).join('>')}|${cmd}|${JSON.stringify(args)}`;
    let ok = allowed.get(memo);
    if (ok === undefined) {
      ok = (await checkChain(chain, { holder, subject: rootDid, cmd, args, now: 0 })).ok;
      if (allowed.size >= ALLOWED_MAX) allowed.clear();
      allowed.set(memo, ok);
    }
    if (ok) return true;
  }
  return false;
}

/** The table a path is, or is inside. */
const tableOf = (path: string): string | null => /^.*?\.table(?=\/|$)/i.exec(path)?.[0] ?? null;

/** Where the table that was at `path` is now, as blocks' headers have said: the same, for one that never moved. */
export function tableNow(records: readonly SystemRecord[], path: string): string {
  let at = path;
  for (const r of records) {
    if (r.t !== 'table-moved') continue;
    // One made there since is another: what is written to `path` from then on is that one's.
    if (r.moves.some((m) => m.from === m.to && m.to === path)) at = path;
    else at = r.moves.find((m) => m.from === at)?.to ?? at;
  }
  return at;
}

/** A path in a table (or the table's own), where that table is now. */
export function pathNow(records: readonly SystemRecord[], path: string): string {
  const table = tableOf(path);
  return table === null ? path : tableNow(records, table) + path.slice(table.length);
}

/** What a block's header says of tables that move (`moved`), or of one made where another had been (`made`). */
export function tablesMovedIn(header: { paths: readonly string[]; moved?: unknown; made?: unknown }, records: readonly SystemRecord[]): Array<{ from: string; to: string }> {
  const isTable = (p: unknown): p is string => typeof p === 'string' && tableOf(p) === p;
  if (header.made === true) return header.paths.filter((p) => isTable(p) && tableNow(records, p) !== p).map((p) => ({ from: p, to: p }));
  if (!Array.isArray(header.moved)) return [];
  return (header.moved as Array<{ from?: unknown; to?: unknown } | null>).flatMap((m) => {
    if (!isTable(m?.from) || !isTable(m?.to) || m.from === m.to || !header.paths.includes(m.from) || !header.paths.includes(m.to)) return [];
    // Moved already, by somebody this writer hadn't heard from: that stands, and what goes on to be written at this one's place is that table's.
    const now = tableNow(records, m.from);
    return now === m.from ? [{ from: m.from, to: m.to }] : now === m.to ? [] : [{ from: m.to, to: now }];
  });
}

/**
 * Whether the writer of log `from` may write a block with this header: the
 * root's own device (the base's creator) always; a member whose grants give
 * `/workspace/files/edit` (or, for an entry sealed to its readers,
 * `/workspace/files/edit/add`) on every path the block names, or on the
 * workspace as a whole when it names none. The block's key must cover every
 * path, so nothing is sealed under a key that wider readers hold.
 *
 * What is written where a table was is that table's, by a device that hadn't
 * heard it was moved. So its writer must be able to edit where it is now too,
 * or whoever could edit the old place could go on editing it from there.
 */
async function mayWriteBlock(from: LogKey, header: BlockHeader, baseKey: LogKey, rootDid: Did, records: readonly SystemRecord[], state: Membership): Promise<boolean> {
  const sealedTo = 'sealedTo' in header.key;
  if (!sealedTo) {
    const scope = (header.key as KeyRef).scope;
    if (scope.kind === 'group') {
      // A group's key (groups.ts): its current epoch, from a current member (or the root's device).
      const writer = from === baseKey ? null : ([...state.writers].find(([, keys]) => keys.some((w) => w.key === from))?.[0] ?? '');
      const ref = header.key as KeyRef;
      if (!groupBlockAllowed(state, ref, writer as Did | null, (k) => records.some((r) => r.t === 'key' && sameKey(r, k)))) return false;
    } else if (header.paths.length === 0 ? scope.kind !== 'root' : !header.paths.every((p) => scopeCovers(scope, p))) return false;
  }
  if (from === baseKey) return true;
  const did = [...state.writers].find(([, keys]) => keys.some((w) => w.key === from))?.[0];
  if (did === undefined || state.removed.has(state.via.get(did) ?? did)) return false;
  const chains = await writerChains(did, records, state.grants);
  // No grant in the log: a member of the whole workspace keeps its role's reach; one admitted to paths alone has none left.
  // What the writer's groups hold counts as the log gives it (groups.ts), after its own grants.
  if (chains === null) return (!state.scoped.has(state.via.get(did) ?? did) && writesFiles(roleOf(state, did))) || groupWriteAllowed(state, did, header.paths);
  const cmd = sealedTo ? FILES_ADD : FILES_EDIT;
  if (header.paths.length === 0) return (await chainsAllow(chains, did, rootDid, cmd, {})) || groupWriteAllowed(state, did, []);
  for (const path of header.paths) {
    for (const p of new Set([path, pathNow(records, path)])) if (!(await chainsAllow(chains, did, rootDid, cmd, { path: p })) && !groupWriteAllowed(state, did, [p])) return false;
  }
  return true;
}

/** The content key records in the system view, in order. */
export function keyRecords(records: readonly SystemRecord[]): KeyRecord[] {
  return records.filter((r): r is Extract<SystemRecord, { t: 'key' }> => r.t === 'key');
}

/**
 * Mint a content key (`mint`), or give one already minted to more holders:
 * a record naming it, with boxes. Boxes go in records of at most MAX_BOXES.
 */
export async function appendKey(base: MultiLog, signer: Signer, rootDid: Did, ref: KeyRef, boxes: readonly KeyBox[], mint: boolean): Promise<void> {
  for (let at = 0; at < boxes.length || at === 0; at += MAX_BOXES) {
    const sealedBy = boxes.slice(at, at + MAX_BOXES);
    // A path scope's invocation names its path, for the `.path` policy of a grant limited to one.
    const path = 'path' in ref.scope ? { path: ref.scope.path } : {};
    // A group's member may hold what it gives through its group alone: its own invocation then (groups.ts).
    const cmd = mint && at === 0 ? KEY_MINT : KEY_GIVE;
    const args = { ...ref, ...path, sealedBy };
    const { ucan, self } = ref.scope.kind === 'root' ? { ucan: await signed(signer, rootDid, cmd, args), self: undefined } : await signedOrSelf(signer, rootDid, cmd, args);
    await appendManaging(base, { t: 'key', ucan, ...(self ? { self } : {}) });
  }
}

/** The longest invite chain an `invite` record may carry, in base64 characters. */
const MAX_INVITE_CHARS = 8_192;

/**
 * An invite's chain (base64), as the log takes it: it verifies to the root,
 * ends in the invite command, holds whoever claims it to one role, names its
 * uses and an expiry, and its maker reaches that role (a Manager at least).
 */
async function invited(text: unknown, rootDid: Did, state: Membership): Promise<Omit<Extract<SystemRecord, { t: 'invite' }>, 't' | 'at' | 'cid'> | null> {
  if (typeof text !== 'string' || text.length > MAX_INVITE_CHARS) return null;
  try {
    const chain = await readChain(b4a.from(text, 'base64'));
    const leaf = chain.at(-1);
    if (leaf === undefined || leaf.cmd !== INVITE_COMMAND || leaf.expiration === null) return null;
    const role = leaf.meta?.role;
    const uses = leaf.meta?.uses;
    const path = leaf.meta?.path;
    if (!isRole(role) || typeof uses !== 'number' || !Number.isSafeInteger(uses) || uses < 1) return null;
    // A path invite pins its path as it pins its role.
    if (path !== undefined && (!isWorkspacePath(path) || role === 'admin')) return null;
    const pinned = path === undefined ? [['==', '.role', role]] : [['==', '.role', role], ['==', '.path', path]];
    if (JSON.stringify(leaf.policy) !== JSON.stringify(pinned)) return null;
    const args = path === undefined ? { role } : { role, path };
    if (!(await checkChain(chain, { holder: leaf.audience, subject: rootDid, cmd: INVITE_COMMAND, args, now: 0 })).ok) return null;
    const maker = leaf.issuer;
    // A whole-workspace invite needs the maker's reach over the workspace; a path invite, its rank on the path:
    // a Manager there at least, reaching its role.
    const limited = chain.slice(0, -1).some((d) => d.policy.length > 0);
    const reach =
      maker === rootDid ? OWNER_RANK : path === undefined ? reachOf({ issuer: maker, held: chain.at(-2)?.cmd ?? null, limited }, rootDid, state) : pathRank(state, rootDid, maker, path);
    if (reach < Math.max(RANK.manager, RANK[role])) return null;
    return { id: leaf.cid, maker, role, ...(path === undefined ? {} : { path }), expiresAt: leaf.expiration, uses, key: leaf.audience, chain: text };
  } catch {
    return null;
  }
}

/** The longest delivery a `deliver` record may carry, in base64 characters. */
const MAX_DELIVERY_CHARS = 32_768;

/**
 * Who a delivery (base64) is for, from whom, for which role, when the log
 * takes it: a member admitted itself and not removed, a chain from the root to
 * it for each command, every one issued by `by`, giving exactly the role the
 * log gives the member now, by someone who manages and reaches that role.
 * `cid` names it, so a copy is applied once.
 */
async function deliverable(text: string, rootDid: Did, state: Membership): Promise<{ to: Did; by: Did; role: Role; cid: string } | null> {
  if (text.length > MAX_DELIVERY_CHARS) return null;
  const envelope = decodeDelivery(b4a.from(text, 'base64'));
  if (envelope === null || !isDid(envelope.recipient)) return null;
  const to = envelope.recipient;
  if (to === rootDid || !state.members.has(to) || state.removed.has(to) || state.via.has(to)) return null;
  // A member admitted to paths alone is never given the whole workspace this way.
  if (state.scoped.has(to)) return null;
  try {
    const chains = await readChains(envelope.ucan);
    if (chains.length === 0) return null;
    const by = chains[0]!.at(-1)!.issuer;
    for (const chain of chains) {
      const leaf = chain.at(-1)!;
      if (leaf.audience !== to || leaf.issuer !== by) return null;
      // Policies bind each use of a grant (a path, a share), not who holds it (#186).
      if (!(await checkChain(chain, { holder: to, subject: rootDid, cmd: leaf.cmd, now: 0, policies: false })).ok) return null;
    }
    const role = grantRole(chains);
    if (role === null || role !== roleOf(state, to)) return null;
    // Its maker's rank on the whole workspace: none for one given paths alone.
    const reach = by === rootDid ? OWNER_RANK : wholeRank(state, rootDid, by);
    if (reach < RANK.manager || RANK[role] > reach) return null;
    return { to, by, role, cid: chains.map((c) => c.at(-1)!.cid).sort().join(',') };
  } catch {
    return null;
  }
}

/** The role of the newest grant delivered in the base to each member, from records in order. */
export function deliveredRoles(records: readonly SystemRecord[]): Map<Did, Role> {
  const out = new Map<Did, Role>();
  for (const r of records) if (r.t === 'deliver') out.set(r.to, r.role);
  return out;
}

/**
 * A `remove` invocation a peer sent as its reason for refusing this device,
 * when it holds: a valid invocation chained to this workspace's root, removing
 * one of `about` (this device, or the member that vouched for it), by someone
 * who reaches that far as far as this device's own copy of the log knows.
 * `at` is when it was made, whole seconds, if it says.
 */
export async function removalHolds(
  container: Uint8Array,
  rootDid: Did,
  about: readonly Did[],
  records: readonly SystemRecord[],
): Promise<{ did: Did; cid: string; at: number | null } | null> {
  const a = await authorised({ ucan: b4a.toString(container, 'base64') }, rootDid, MEMBERS_REMOVE);
  if (a === null || !isDid(a.args.did) || !about.includes(a.args.did)) return null;
  const state = membership(records);
  const reach = reachOf(a, rootDid, state);
  if (reach < RANK.manager || rankNow(state, rootDid, a.args.did) > reach) return null;
  return { did: a.args.did, cid: a.cid, at: typeof a.args.at === 'number' ? a.args.at : null };
}

/** The highest epoch any key of `scope` has in the log, or -1 when it has none. */
function newestEpoch(records: readonly SystemRecord[], scope: KeyRef['scope']): number {
  const name = JSON.stringify(scope);
  let newest = -1;
  for (const r of records) if (r.t === 'key' && r.epoch > newest && JSON.stringify(r.scope) === name) newest = r.epoch;
  return newest;
}

/** How a box is named for telling it apart: whom it is to, or what key it is under. */
function boxName(b: KeyBox): string {
  return 'to' in b ? `to:${b.to}` : `under:${b.under.id}`;
}

/** The boxes the log has for key `ref` so far, by giver (a member, for the devices it linked) and name. */
function boxesGiven(records: readonly SystemRecord[], ref: KeyRef, state: Membership, rootDid: Did): Set<string> {
  const out = new Set<string>();
  for (const r of records) {
    if (r.t !== 'key' || !sameKey(r, ref)) continue;
    const giver = r.by === rootDid ? rootDid : (state.via.get(r.by) ?? r.by);
    for (const b of r.sealedBy) out.add(`${giver}>${boxName(b)}`);
  }
  return out;
}

/**
 * The devices that a device of `me` counts as holding key `ref` through a box
 * `to` them, when it decides whom to give the key: a box from the root, one in
 * the record that minted the key, or one from a giver that ranks at least as
 * high as `me` over the key's scope. Only its recipient can open a box, so one
 * from lower down never stops `me` giving its own; each rank gives at most once.
 */
export function boxedTo(records: readonly SystemRecord[], state: Membership, rootDid: Did, ref: KeyRef, me: Did): Set<Did> {
  const rank = (did: Did) =>
    did === rootDid ? OWNER_RANK : 'path' in ref.scope ? pathRank(state, rootDid, did, ref.scope.path) : wholeRank(state, rootDid, did);
  const mine = rank(me);
  const out = new Set<Did>();
  let minted = false;
  for (const r of records) {
    if (r.t !== 'key' || !sameKey(r, ref)) continue;
    const counts = !minted || r.by === rootDid || r.by === me || rank(r.by) >= mine;
    minted = true;
    if (counts) for (const b of r.sealedBy) if ('to' in b) out.add(b.to);
  }
  return out;
}

/** Whether `membership` (base64 container) holds delegations to `did` issued by `by` on its own chains from the root. */
async function delegatedBy(membership: string, by: Did, did: Did, rootDid: Did): Promise<boolean> {
  try {
    const chains = await readChains(b4a.from(membership, 'base64'));
    if (chains.length === 0) return false;
    for (const chain of chains) {
      const leaf = chain.at(-1)!;
      if (leaf.audience !== did || leaf.issuer !== by) return false;
      if (!(await checkChain(chain, { holder: did, subject: rootDid, cmd: leaf.cmd, now: 0, policies: false })).ok) return false;
    }
    return true;
  } catch {
    return false;
  }
}

type ShareFields = Omit<Extract<SystemRecord, { t: 'share' }>, 't' | 'madeBy' | 'cid'>;

/** Whether two records are of one form link, wherever its table is. */
function sameLink(a: ShareFields, b: ShareFields): boolean {
  return (
    a.access === b.access &&
    a.scope.kind === b.scope.kind &&
    a.scope.view === b.scope.view &&
    a.guest === b.guest &&
    a.expiresAt === b.expiresAt &&
    a.meet === b.meet &&
    a.grant === b.grant &&
    a.hostDid === b.hostDid
  );
}

/** How many boxes of a form's host key the record keeps for one device: more than one, so a box that doesn't open can't shut it out. */
export const BOXES_PER_DEVICE = 3;

/**
 * The boxes of a form's host key from two records of it: one from each giver for each device, and no device's
 * more than BOXES_PER_DEVICE. Only its recipient can tell whether a box opens, so another giver's is kept.
 */
export function hostBoxesOf(had: readonly KeyBox[], added: readonly KeyBox[]): KeyBox[] {
  const out = [...had];
  for (const box of added) {
    if (!('to' in box)) continue;
    const theirs = out.filter((b) => 'to' in b && b.to === box.to);
    if (theirs.length < BOXES_PER_DEVICE && !theirs.some((b) => b.box === box.box || ('to' in b && b.by !== undefined && b.by === box.by))) out.push(box);
  }
  return out;
}

/**
 * Whether a link's grant (base64) is delegations from `by` to the link's key. Its members check the rest when
 * they serve it. A form link's is from its own host key (`hostDidOf`), never a member's.
 */
async function grantedBy(grant: string, by: Did, guest: Did, share?: string): Promise<boolean> {
  try {
    const chains = await readChains(b4a.from(grant, 'base64'));
    // With `share`: each delegation is for that link alone, as its policy says.
    const only = JSON.stringify([['==', '.share', share]]);
    return chains.every((chain) => chain.at(-1)!.audience === guest && chain.at(-1)!.issuer === by && (share === undefined || chain.every((d) => JSON.stringify(d.policy) === only)));
  } catch {
    return false;
  }
}

/** Whether a form's path is one file inside the workspace, written one way: an app is handed it as it is. */
function isTablePath(path: string): boolean {
  try {
    return path !== '' && cleanPath(path) === path;
  } catch {
    return false;
  }
}

/** A share's fields from its invocation's arguments, or null if they are not a share. */
function parseShare(args: Record<string, unknown> | undefined): ShareFields | null {
  if (!args) return null;
  const { share, scope, access, expiresAt, guest, updatedAt, meet, grant, hostDid, hostBoxes } = args as Record<string, unknown>;
  if (typeof share !== 'string' || !isDid(guest) || typeof updatedAt !== 'number') return null;
  if (access !== 'view' && access !== 'edit' && access !== 'form') return null;
  if (expiresAt !== null && typeof expiresAt !== 'number') return null;
  const sc = scope as { kind?: unknown; path?: unknown; also?: unknown } | null;
  if (!sc || (sc.kind !== 'file' && sc.kind !== 'folder') || typeof sc.path !== 'string') return null;
  const also = Array.isArray(sc.also) && sc.also.every((p) => typeof p === 'string') ? (sc.also as string[]) : undefined;
  // Where any member waits for the guest at the relay (workspace#1088).
  const meetKey = typeof meet === 'string' && /^[0-9a-f]{64}$/.test(meet) ? meet : undefined;
  // The guest's grant, so the device that made the link can send it again: useless without the guest's key.
  const grantText = typeof grant === 'string' && grant.length <= 16_384 && /^[A-Za-z0-9+/]*={0,2}$/.test(grant) ? grant : undefined;
  // Every link has a key of its own (workspace-protocol#213): those who may serve it hold its seed, sealed to
  // their devices. Never the seed itself: a Viewer reads this record too. One without all of this is from
  // before links had keys, and is no link now.
  const boxes = readBoxes(hostBoxes);
  if (meetKey === undefined || grantText === undefined || !isDid(hostDid) || boxes === null || !boxes.every((b) => 'to' in b)) return null;
  const path = sharedPath(sc.path);
  const others = also?.map(sharedPath);
  if (path === null || others?.includes(null)) return null;
  const keyed = { id: share, access: access as 'view' | 'edit' | 'form', expiresAt, guest, updatedAt, meet: meetKey, grant: grantText, hostDid, hostBoxes: hostBoxesOf([], boxes) };
  if (access === 'form') {
    const view = (sc as { view?: unknown }).view;
    if (sc.kind !== 'file' || !isTablePath(path) || typeof view !== 'string' || view === '' || view.length > 256) return null;
    return { ...keyed, scope: { kind: 'file', path, view } };
  }
  return { ...keyed, scope: { kind: sc.kind, path, ...(others ? { also: others as string[] } : {}) } };
}

/**
 * Who was removed and then admitted again, from records in order: the last
 * word on them is a `member` record, and a `remove` came before it. Only the
 * admin removes and re-admits a removed device (a vouch for one is refused),
 * so this is the admin letting them back in. A device whose removal hasn't
 * reached this replica yet is not in it: its original admission alone never
 * counts, so a revocation that arrives first is never undone by it.
 */
export function readmitted(records: readonly SystemRecord[]): Set<Did> {
  const removedOnce = new Set<Did>();
  const out = new Set<Did>();
  for (const r of records) {
    if (r.t === 'remove') {
      removedOnce.add(r.did);
      out.delete(r.did);
    } else if (r.t === 'member' && removedOnce.has(r.did)) {
      out.add(r.did);
    }
  }
  return out;
}

/** What each writer key's device calls itself, from records in order: the latest name, none when cleared. */
export function deviceNames(records: readonly SystemRecord[]): Map<LogKey, string> {
  const names = new Map<LogKey, string>();
  for (const r of records) {
    if (r.t !== 'name') continue;
    if (r.name === '') names.delete(r.key);
    else names.set(r.key, r.name);
  }
  return names;
}

/**
 * Whose device each writer key is, what each person goes by, and which device
 * writes to each key (from its writer record, whether or not it has said whose
 * it is), from records in order.
 */
export function people(records: readonly SystemRecord[]): {
  devices: Map<LogKey, { did: Did; person: Did }>;
  names: Map<Did, string>;
  parts: Map<Did, NameParts>;
  writers: Map<LogKey, Did>;
} {
  const devices = new Map<LogKey, { did: Did; person: Did }>();
  const names = new Map<Did, string>();
  const parts = new Map<Did, NameParts>();
  const writers = new Map<LogKey, Did>();
  for (const r of records) {
    if (r.t === 'writer') {
      writers.set(r.key, r.did);
      continue;
    }
    if (r.t !== 'person') continue;
    if (r.person === null) {
      devices.delete(r.key);
      continue;
    }
    devices.set(r.key, { did: r.did, person: r.person });
    if (r.name === '') names.delete(r.person);
    else names.set(r.person, r.name);
    // The latest binding says the parts too: one without any clears them.
    if (r.parts) parts.set(r.person, r.parts);
    else parts.delete(r.person);
  }
  return { devices, names, parts, writers };
}

/**
 * Say whose device this is: `cert` is the person's delegation to this device
 * from the person's own workspace (a container, base64), and the invocation
 * ties this device to the log it writes to.
 */
export async function bindPerson(base: MultiLog, signer: Signer, rootDid: Did, person: Did, cert: string, name: string, parts?: NameParts): Promise<void> {
  const kept = cleanNameParts(parts);
  if (kept === null) throw new Error('a name’s parts are lists of names: given, family, additional, prefix and suffix');
  const ucan = await signed(signer, rootDid, ATTRIBUTE, { base: base.key, writerKey: base.localWriterKey, person, name: cleanDeviceName(name), ...(kept ? { parts: kept } : {}) });
  await base.append(tagged(SYSTEM, enc({ t: 'person', ucan, cert })));
}

/** End this device's binding to a person: what it writes from here on is its own. */
export async function unbindPerson(base: MultiLog, signer: Signer, rootDid: Did): Promise<void> {
  const ucan = await signed(signer, rootDid, ATTRIBUTE, { base: base.key, writerKey: base.localWriterKey, person: null, name: '' });
  await base.append(tagged(SYSTEM, enc({ t: 'person', ucan })));
}

/**
 * Who each writer was, entry by entry: every name and binding with the
 * position in the data view it took effect at, in order. History reads an
 * entry's author as it was when the entry was written, from these.
 */
export function authorship(records: readonly SystemRecord[]): Authorship {
  const out: Authorship = { names: [], bindings: [] };
  for (const r of records) {
    if (r.t === 'name') out.names.push({ key: r.key, name: r.name, at: r.at });
    else if (r.t === 'person') out.bindings.push({ key: r.key, person: r.person, name: r.name, at: r.at });
  }
  return out;
}

/** See `authorship`. */
export interface Authorship {
  names: Array<{ key: LogKey; name: string; at: number }>;
  bindings: Array<{ key: LogKey; person: Did | null; name: string; at: number }>;
}

/**
 * Vouch for another device, as a member that writes: it becomes a member
 * through this one. `membership` is the device's delegations from this member
 * (a container), which every device checks.
 */
export async function vouchForDevice(base: MultiLog, did: Did, membership: Uint8Array): Promise<void> {
  await base.append(tagged(SYSTEM, enc({ t: 'device', did, membership: b4a.toString(membership, 'base64') })));
}

/** Name this device, for the writers' records: what other devices show beside its changes. */
export async function nameDevice(base: MultiLog, name: string): Promise<void> {
  await base.append(tagged(SYSTEM, enc({ t: 'name', name: cleanDeviceName(name) })));
}

/**
 * A record that manages members or settings: from a writer as any record, or
 * optimistically from a managing device that isn't a writer yet, which
 * `apply` takes when its invocation holds.
 */
export async function appendManaging(base: MultiLog, record: { t: string } & Record<string, unknown>): Promise<void> {
  await base.append(tagged(SYSTEM, enc(record)), base.writable ? {} : { optimistic: true });
}

/** Append a record and an entry's block together: a device that stops has written both or neither. */
export async function appendWithEntry(base: MultiLog, record: { t: string } & Record<string, unknown>, block: Uint8Array): Promise<void> {
  await base.append([tagged(SYSTEM, enc(record)), tagged(DATA, block)]);
}

/** Admit `did`: the record that it is a member, and what it may write. An editor when no role is given. */
export async function admitMember(base: MultiLog, signer: Signer, rootDid: Did, did: Did, role?: Role, invite?: string, opts: { scoped?: boolean; path?: string } = {}): Promise<void> {
  const ucan = await signed(signer, rootDid, MEMBERS_ADD, {
    did,
    ...(role && role !== 'editor' ? { role } : {}),
    ...(invite ? { invite } : {}),
    ...(opts.scoped ? { scoped: true } : {}),
    // The path it is admitted to, for one admitted to a path alone: a Manager given that path alone signs only with it.
    ...(opts.scoped && opts.path !== undefined ? { path: opts.path } : {}),
    at: Math.floor(Date.now() / 1000),
  });
  await appendManaging(base, { t: 'member', ucan } satisfies Authorised & { t: string });
}

/**
 * Change what a member the admin admitted may do. A viewer's writer keys, and
 * those of the devices it vouched for, stop counting; an editor's devices ask
 * to write again on their own.
 */
export async function setRole(base: MultiLog, signer: Signer, rootDid: Did, did: Did, role: Role): Promise<void> {
  const ucan = await signed(signer, rootDid, MEMBERS_ROLE, { did, role });
  await appendManaging(base, { t: 'role', ucan });
}

/** The most relays a workspace may name. */
export const MAX_WORKSPACE_RELAYS = 8;

/** `v` as a list of relays, or undefined if it is not one: 1 to 8, each a ws(s) URL with a kind, host and operator. */
function relayList(v: unknown): RelayDescription[] | undefined {
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_WORKSPACE_RELAYS) return undefined;
  const out: RelayDescription[] = [];
  for (const r of v) {
    if (typeof r !== 'object' || r === null) return undefined;
    const { url, kind, host, operator } = r as Record<string, unknown>;
    const text = (s: unknown) => typeof s === 'string' && s.trim().length > 0 && s.length <= 100;
    if (typeof url !== 'string' || url.length > 300 || !/^wss?:\/\/[^\s/]+/.test(url)) return undefined;
    if (kind !== 'serverless' && kind !== 'server') return undefined;
    if (!text(host) || !text(operator)) return undefined;
    out.push({ url, kind, host: (host as string).trim(), operator: (operator as string).trim() });
  }
  return out;
}

/**
 * Set this workspace's rule on relays: the admin's record, which every
 * member's device follows. `only` limits it to those relays.
 */
export async function setRelaysAllowed(base: MultiLog, signer: Signer, rootDid: Did, allow: boolean, only?: RelayDescription[]): Promise<void> {
  const ucan = await signed(signer, rootDid, SETTINGS_RELAYS, { allow, ...(allow && only ? { only: only as unknown as Record<string, unknown>[] } : {}) });
  await appendManaging(base, { t: 'relays', ucan });
}

/**
 * Remove `did`: the record that takes away every writer key it has, and that
 * every member's gate refuses it, and the devices it vouched for, on. `at`,
 * signed with it, is when.
 */
export async function removeMember(base: MultiLog, signer: Signer, rootDid: Did, did: Did): Promise<void> {
  const ucan = await signed(signer, rootDid, MEMBERS_REMOVE, { did, at: Math.floor(Date.now() / 1000) });
  await appendManaging(base, { t: 'remove', ucan });
}

/**
 * Record an invite link made: its chain (a UCAN container), which names its
 * delegation, maker, role, expiry and uses, so every device that answers
 * claims knows of it. Never the invite's seed, which only the link holds.
 */
export async function recordInvite(base: MultiLog, chain: Uint8Array, at: number): Promise<void> {
  await appendManaging(base, { t: 'invite', chain: b4a.toString(chain, 'base64'), at });
}

/**
 * Take back the invite whose delegation is `invite` (its CID), for every
 * device that answers claims: the record they honour when its issuer made
 * the invite or is an Admin (the Owner's device revokes the delegation too).
 */
export async function uninvite(base: MultiLog, signer: Signer, rootDid: Did, invite: string, path?: string): Promise<void> {
  const ucan = await signed(signer, rootDid, MEMBERS_UNINVITE, { invite, ...(path === undefined ? {} : { path }) });
  await appendManaging(base, { t: 'uninvite', ucan });
}

/**
 * Deliver a grant in the base, where every member replicates it: from a writer
 * as any record, or optimistically from a manager that isn't a writer yet. `apply` takes it only for
 * a member, for the role the log gives that member.
 */
export async function deliverGrant(base: MultiLog, envelope: Envelope): Promise<void> {
  await appendManaging(base, { t: 'deliver', envelope: b4a.toString(encodeDelivery(envelope), 'base64') });
}

/** Record a live share, or a change to one: what, with whom, and how (workspace#1088). */
export async function recordShare(
  base: MultiLog,
  signer: Signer,
  rootDid: Did,
  share: Omit<Extract<SystemRecord, { t: 'share' }>, 't' | 'madeBy' | 'cid' | 'id'> & { id: string },
): Promise<void> {
  const { id, ...rest } = share;
  // Named at the top too, for the `.path` policy of a grant limited to a path (#186): a folder as one, ending `/`.
  const ucan = await signed(signer, rootDid, SHARE, { share: id, path: rest.scope.kind === 'folder' ? asFolder(rest.scope.path) : rest.scope.path, ...rest });
  await base.append(tagged(SYSTEM, enc({ t: 'share', ucan })));
}

/**
 * Record that a live share was turned off, with the `/ucan/revoke` of each of
 * its guest's delegations (UCAN containers), so every member refuses the link.
 */
export async function recordUnshare(
  base: MultiLog,
  signer: Signer,
  rootDid: Did,
  id: string,
  updatedAt: number,
  revocations: readonly Uint8Array[] = [],
  path?: string,
): Promise<void> {
  const ucan = await signed(signer, rootDid, SHARE, {
    share: id,
    ...(path === undefined ? {} : { path }),
    updatedAt,
    ...(revocations.length > 0 ? { revoke: revocations.map((r) => b4a.toString(r, 'base64')) } : {}),
  });
  await base.append(tagged(SYSTEM, enc({ t: 'unshare', ucan })));
}

/**
 * Ask to write, if this device is a member that isn't a writer yet: an
 * optimistic, signed `join`. Appended only once its `member` record is in the
 * view, so the join comes causally after it and is never ordered before it.
 * True when a join was appended.
 */
export async function askToWrite(base: MultiLog, signer: Signer, rootDid: Did, blobs: LogKey | undefined, values?: LogKey): Promise<boolean> {
  if (base.writable) return false;
  const did = signer.principal.did();
  const state = membership(await systemRecords(base));
  const { members, removed, writers } = state;
  if (!members.has(did) || removed.has(did)) return false;
  // A Viewer's join would not be applied; it asks once its role writes files.
  if (!writesAnywhere(state, did, roleOf)) return false;
  if ((writers.get(did) ?? []).some((w) => w.key === base.localWriterKey)) return false;
  const args = { base: base.key, writerKey: base.localWriterKey, ...(blobs ? { blobs } : {}), ...(values ? { values } : {}) };
  const { ucan, self } = groupWrites(state, did) ? await signedOrSelf(signer, rootDid, JOIN, args) : { ucan: await signed(signer, rootDid, JOIN, args), self: undefined };
  await base.append(tagged(SYSTEM, enc({ t: 'join', ucan, ...(self ? { self } : {}) })), { optimistic: true });
  return true;
}

/**
 * The base as the `Log` this package reads documents from: the data view,
 * appended to through this device's input core.
 */
export function baseDataLog(base: MultiLog): Log {
  return {
    get key(): LogKey {
      return base.key;
    },
    get writable(): boolean {
      return base.writable;
    },
    get length(): number {
      return base.length;
    },
    // The view is built locally: everything in it can be read now.
    get contiguousLength(): number {
      return base.length;
    },
    async append(block: Uint8Array): Promise<number> {
      await base.append(tagged(DATA, block));
      return base.length;
    },
    async get(index: number): Promise<Uint8Array> {
      return unwrapData(await base.get(index)).bytes;
    },
    on(event: 'append', cb: () => void): () => void {
      if (event !== 'append') throw new Error(`unknown event: ${String(event)}`);
      return base.on('update', cb);
    },
    close(): Promise<void> {
      return base.close();
    },
  };
}
