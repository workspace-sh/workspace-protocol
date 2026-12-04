// The workspace's multi-writer base: who may write, decided in `apply`, and
// the base dressed as the `Log` the rest of this package already reads.
//
// workspace-sh/workspace docs/internal/multi-writer-plan.md § 3 and § 6. In short:
//
//   - The admin's input core IS the base (its key is the base's key). Only the
//     admin's blocks admit (`member`) or remove (`remove`) someone.
//   - An admitted member, once it holds K0_org, appends an optimistic `join`
//     signed by its device key. `apply` makes it a writer when the DID is a
//     member, not removed, and the signature verifies, on every device alike.
//     The admin need not be online again after admitting someone.
//   - A member that writes may vouch for another device (`device`): that
//     device becomes a member through it, joins the same way, and goes when
//     the member that vouched for it is removed. This is how one person's
//     linked devices get into a workspace only one of them was invited to.
//   - A writer may say whose device it is (`person`): the person key's
//     delegation to that device, and the device's signature tying it to the
//     log it writes to. Nothing is taken on the writer's word.
//   - Everything `apply` reads is in `nodes` or the views: Autobase undoes and
//     reapplies it when new blocks reorder old ones.
//
// Blocks are tagged with one byte: DATA for a document entry (what `write`
// takes), SYSTEM for the JSON records above. The base is encrypted with
// K0_org as a whole, so nothing here seals anything.

import b4a from 'b4a';
import type { RelayDescription } from './relays.ts';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
import sodiumModule from 'sodium-universal';

import { publicKeyFromDid, type BaseApply, type Did, type Log, type LogKey, type MultiLog } from '@workspace.sh/p2p-runtime';
import { workspaceIdForRoot } from '@workspace.sh/portable-bootstrap';
import { chainHolders, fromBytes as ucanFromBytes, validateDelegation } from '@workspace.sh/ucan-boundary';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sodium = sodiumModule as any;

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
 * What a member may do. An editor reads and writes; a viewer only reads.
 * A member admitted with no role is an editor, as every member was before
 * roles. A device a member vouched for has that member's role.
 */
export type Role = 'editor' | 'viewer';

const isRole = (v: unknown): v is Role => v === 'editor' || v === 'viewer';

/** A record in the system view, and the system blocks that make them. */
export type SystemRecord =
  /** `via` is the member that vouched for this device; absent when the admin admitted it. */
  | { t: 'member'; did: Did; via?: Did; role?: Role }
  | { t: 'remove'; did: Did }
  /** The admin sets what a member it admitted may do; the latest one counts. */
  | { t: 'role'; did: Did; role: Role }
  | { t: 'writer'; did: Did; key: LogKey; blobs?: LogKey }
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
  | { t: 'person'; key: LogKey; did: Did; person: Did | null; name: string; at: number }
  /**
   * Whether members' devices may meet through relays for this workspace, and
   * if `only` is given, through those relays alone (an organisation's own,
   * say), never the ones a device lists itself; the
   * admin's, the latest one counts. Absent, they may.
   */
  | { t: 'relays'; allow: boolean; only?: RelayDescription[] };

/** What a writer appends to say it is no longer anyone's: signed as a binding is, over no person. */
interface UnbindBlock {
  t: 'person';
  did: Did;
  person: null;
  sig: string;
}

/** What a writer appends to say whose device it is. */
interface PersonBlock {
  t: 'person';
  /** This device. */
  did: Did;
  /** The person: the root of the workspace that person's devices share. */
  person: Did;
  /** The person key's delegation to `did`, base64: the proof that the person calls this device theirs. */
  cert: string;
  /** What the person goes by. */
  name: string;
  /** ed25519 signature by `did` over `personMessage(baseKey, writerKey, person)`, hex. */
  sig: string;
}

/** What a member appends to become a writer. */
interface JoinBlock {
  t: 'join';
  did: Did;
  /** This device's blob log, so others can read the images it adds. */
  blobs?: LogKey;
  /** ed25519 signature by `did` over `joinMessage(baseKey, writerKey, blobs)`, hex. */
  sig: string;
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

/** A device name as kept: one line, trimmed, at most DEVICE_NAME_MAX characters; empty for none. */
export function cleanDeviceName(name: unknown): string {
  if (typeof name !== 'string') return '';
  return [...name.replace(/\s+/g, ' ').trim()].slice(0, DEVICE_NAME_MAX).join('');
}

function joinMessage(baseKey: LogKey, writerKey: LogKey, blobs: LogKey | undefined): Uint8Array {
  return b4a.from(`workspace-writer\n${baseKey}\n${writerKey}\n${blobs ?? ''}`);
}

function personMessage(baseKey: LogKey, writerKey: LogKey, person: Did | null): Uint8Array {
  return b4a.from(`workspace-person\n${baseKey}\n${writerKey}\n${person ?? 'none'}`);
}

/** The resource a person's own workspace is, which a device's certificate must name. */
function personResource(person: Did): string {
  return `workspace://v1/${workspaceIdForRoot(person)}`;
}

/**
 * Whether `cert` is `person`'s own delegation to `did`: one link, signed by
 * the person key, for that person's workspace. Times are not checked: `apply`
 * reads no clock, and a certificate that was true when the device was linked
 * stays true of what it wrote.
 */
async function certifies(cert: string, person: Did, did: Did): Promise<boolean> {
  try {
    const token = await ucanFromBytes(b4a.from(cert, 'base64'));
    const holders = chainHolders(token);
    if (holders.length !== 2 || holders[0] !== person || holders[1] !== did) return false;
    const result = await validateDelegation(token, { rootForResource: () => person, now: 0 });
    return result.ok && result.audience === did && result.capability.with === personResource(person);
  } catch {
    return false;
  }
}

function verifies(did: Did, message: Uint8Array, sigHex: string): boolean {
  try {
    const sig = b4a.from(sigHex, 'hex');
    if (sig.length !== 64) return false;
    return sodium.crypto_sign_verify_detached(sig, message, b4a.from(publicKeyFromDid(did))) === true;
  } catch {
    return false;
  }
}

const isDid = (v: unknown): v is Did => typeof v === 'string' && v.startsWith('did:key:z');

function parse(body: Uint8Array): Record<string, unknown> | null {
  try {
    const v = JSON.parse(b4a.toString(body));
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The system view's records, in order. */
export async function systemRecords(base: MultiLog): Promise<SystemRecord[]> {
  const out: SystemRecord[] = [];
  for (let i = 0; i < base.systemLength; i++) {
    const r = parse(await base.getSystem(i));
    if (r !== null) out.push(r as SystemRecord);
  }
  return out;
}

/** What `membership` folds records into. */
export interface Membership {
  members: Set<Did>;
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
}

/** What `did` may do: its own role, or for a vouched device the role of the member that vouched for it. */
export function roleOf(state: Membership, did: Did): Role {
  return state.roles.get(state.via.get(did) ?? did) ?? 'editor';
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
  const state: Membership = { members, removed, writers, via, roles, relaysAllowed: true, relaysOnly: null };
  for (const r of records) {
    if (r.t === 'member') {
      members.add(r.did);
      if (r.via) {
        via.set(r.did, r.via);
      } else {
        via.delete(r.did);
        removed.delete(r.did);
        if (r.role) roles.set(r.did, r.role);
        else roles.delete(r.did);
      }
    } else if (r.t === 'role') {
      roles.set(r.did, r.role);
      // A viewer's writer keys, and those of the devices it vouched for, were taken away.
      if (r.role === 'viewer') for (const did of [r.did, ...vouchedBy(state, r.did)]) writers.delete(did);
    } else if (r.t === 'remove') {
      // What it vouched for goes with it.
      for (const device of vouchedBy(state, r.did)) {
        members.delete(device);
        writers.delete(device);
        via.delete(device);
      }
      removed.add(r.did);
      writers.delete(r.did);
      via.delete(r.did);
    } else if (r.t === 'relays') {
      state.relaysAllowed = r.allow;
      state.relaysOnly = r.allow && r.only ? r.only : null;
    } else if (r.t === 'writer') {
      const list = writers.get(r.did) ?? [];
      list.push({ key: r.key, ...(r.blobs ? { blobs: r.blobs } : {}) });
      writers.set(r.did, list);
    }
  }
  return state;
}

/**
 * The workspace's `apply`. `baseKey` is read when a block is applied, never
 * before: a new base learns its key only once it exists.
 */
export function workspaceApply(baseKey: () => LogKey): BaseApply {
  return async (nodes, views, host) => {
    // Read once per batch from the system view (small: one record per member
    // and per writer), then kept in step with what this batch adds.
    const records: SystemRecord[] = [];
    for (let i = 0; i < views.system.length; i++) {
      const r = parse(await views.system.get(i));
      if (r !== null) records.push(r as SystemRecord);
    }
    const state = membership(records);
    const bound = new Map<LogKey, Extract<SystemRecord, { t: 'person' }>>();
    for (const r of records) if (r.t === 'person') bound.set(r.key, r);
    const named = new Map<LogKey, string>();
    for (const r of records) if (r.t === 'name') named.set(r.key, r.name);
    const record = async (r: SystemRecord) => {
      records.push(r);
      await views.system.append(enc(r));
    };

    for (const node of nodes) {
      const block = node.value;
      if (block === null || block.length === 0) continue;
      const body = block.subarray(1);
      if (block[0] === DATA) {
        // Only writers' blocks reach here unacknowledged; an optimistic data
        // block from anyone else is never acknowledged, so never applied.
        if (node.optimistic) continue;
        await views.data.append(authored(node.from, body));
        continue;
      }
      if (block[0] !== SYSTEM) continue;
      const v = parse(body);
      if (v === null) continue;
      const admin = node.from === baseKey();

      if (v.t === 'member' && admin && isDid(v.did)) {
        state.members.add(v.did);
        state.removed.delete(v.did);
        state.via.delete(v.did);
        if (isRole(v.role)) state.roles.set(v.did, v.role);
        else state.roles.delete(v.did);
        await record({ t: 'member', did: v.did, ...(isRole(v.role) ? { role: v.role } : {}) });
      } else if (v.t === 'relays' && admin && typeof v.allow === 'boolean') {
        const only = v.allow && v.only !== undefined ? relayList(v.only) : null;
        // A list that does not read as relays is refused whole, not trimmed.
        if (only === undefined) continue;
        if (state.relaysAllowed === v.allow && JSON.stringify(state.relaysOnly) === JSON.stringify(only)) continue;
        state.relaysAllowed = v.allow;
        state.relaysOnly = only;
        await record({ t: 'relays', allow: v.allow, ...(only ? { only } : {}) });
      } else if (v.t === 'role' && admin && isDid(v.did) && isRole(v.role)) {
        // Only for a member the admin admitted itself: a vouched device has
        // the role of the member that vouched for it.
        if (!state.members.has(v.did) || state.removed.has(v.did) || state.via.has(v.did)) continue;
        if ((state.roles.get(v.did) ?? 'editor') === v.role) continue;
        state.roles.set(v.did, v.role);
        if (v.role === 'viewer') {
          for (const did of [v.did, ...vouchedBy(state, v.did)]) {
            for (const w of state.writers.get(did) ?? []) await host.removeWriter(w.key);
            state.writers.delete(did);
          }
        }
        await record({ t: 'role', did: v.did, role: v.role });
      } else if (v.t === 'remove' && admin && isDid(v.did)) {
        for (const did of [v.did, ...vouchedBy(state, v.did)]) {
          for (const w of state.writers.get(did) ?? []) await host.removeWriter(w.key);
          state.writers.delete(did);
          state.via.delete(did);
          if (did !== v.did) state.members.delete(did);
        }
        state.removed.add(v.did);
        await record({ t: 'remove', did: v.did });
      } else if (v.t === 'device' && !node.optimistic && isDid(v.did)) {
        // A member vouches for another device. Never optimistic, so only a
        // writer's block; the writer must be a member the admin admitted
        // itself, so what was vouched for cannot vouch on.
        const by = [...state.writers].find(([, keys]) => keys.some((w) => w.key === node.from))?.[0];
        if (by === undefined || !state.members.has(by) || state.removed.has(by) || state.via.has(by)) continue;
        if (state.members.has(v.did) || state.removed.has(v.did)) continue;
        state.members.add(v.did);
        state.via.set(v.did, by);
        await record({ t: 'member', did: v.did, via: by });
      } else if (v.t === 'person' && !node.optimistic && isDid(v.did) && v.person === null) {
        // A device ends its own binding: only the device that is bound to
        // this log, and only with its own signature.
        const b = v as unknown as UnbindBlock;
        const last = bound.get(node.from);
        if (!last || last.person === null || last.did !== b.did || typeof b.sig !== 'string') continue;
        if (!verifies(b.did, personMessage(baseKey(), node.from, null), b.sig)) continue;
        const r: SystemRecord = { t: 'person', key: node.from, did: b.did, person: null, name: '', at: views.data.length };
        bound.set(node.from, r);
        await record(r);
      } else if (v.t === 'person' && !node.optimistic && isDid(v.did) && isDid(v.person)) {
        const b = v as unknown as PersonBlock;
        if (typeof b.cert !== 'string' || typeof b.sig !== 'string') continue;
        const name = cleanDeviceName(b.name);
        const last = bound.get(node.from);
        if (last && last.did === b.did && last.person === b.person && last.name === name) continue;
        if (!verifies(b.did, personMessage(baseKey(), node.from, b.person), b.sig)) continue;
        if (!(await certifies(b.cert, b.person, b.did))) continue;
        const r: SystemRecord = { t: 'person', key: node.from, did: b.did, person: b.person, name, at: views.data.length };
        bound.set(node.from, r);
        await record(r);
      } else if (v.t === 'join' && isDid(v.did) && typeof v.sig === 'string') {
        const j = v as unknown as JoinBlock;
        if (!state.members.has(j.did) || state.removed.has(j.did)) continue;
        if (roleOf(state, j.did) !== 'editor') continue;
        if (!verifies(j.did, joinMessage(baseKey(), node.from, j.blobs), j.sig)) continue;
        if ((state.writers.get(j.did) ?? []).some((w) => w.key === node.from)) continue;
        await host.ackWriter(node.from);
        await host.addWriter(node.from, { indexer: false });
        const writer: SystemRecord = {
          t: 'writer',
          did: j.did,
          key: node.from,
          ...(typeof j.blobs === 'string' ? { blobs: j.blobs } : {}),
        };
        state.writers.set(j.did, [...(state.writers.get(j.did) ?? []), { key: node.from, ...(j.blobs ? { blobs: j.blobs } : {}) }]);
        await record(writer);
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
    }
  };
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
  writers: Map<LogKey, Did>;
} {
  const devices = new Map<LogKey, { did: Did; person: Did }>();
  const names = new Map<Did, string>();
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
  }
  return { devices, names, writers };
}

/**
 * Say whose device this is: `cert` is the person key's delegation to `did`
 * (base64), and the signature ties `did` to the log this device writes to.
 */
export async function bindPerson(
  base: MultiLog,
  did: Did,
  secretKey: Uint8Array,
  person: Did,
  cert: string,
  name: string,
): Promise<void> {
  const sig = b4a.alloc(64);
  sodium.crypto_sign_detached(sig, personMessage(base.key, base.localWriterKey, person), b4a.from(secretKey));
  const block: PersonBlock = { t: 'person', did, person, cert, name: cleanDeviceName(name), sig: b4a.toString(sig, 'hex') };
  await base.append(tagged(SYSTEM, enc(block)));
}

/** End this device's binding to a person: what it writes from here on is its own. */
export async function unbindPerson(base: MultiLog, did: Did, secretKey: Uint8Array): Promise<void> {
  const sig = b4a.alloc(64);
  sodium.crypto_sign_detached(sig, personMessage(base.key, base.localWriterKey, null), b4a.from(secretKey));
  const block: UnbindBlock = { t: 'person', did, person: null, sig: b4a.toString(sig, 'hex') };
  await base.append(tagged(SYSTEM, enc(block)));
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

/** Vouch for another device, as a member that writes: it becomes a member through this one. */
export async function vouchForDevice(base: MultiLog, did: Did): Promise<void> {
  await base.append(tagged(SYSTEM, enc({ t: 'device', did })));
}

/** Name this device, for the writers' records: what other devices show beside its changes. */
export async function nameDevice(base: MultiLog, name: string): Promise<void> {
  await base.append(tagged(SYSTEM, enc({ t: 'name', name: cleanDeviceName(name) })));
}

/** Admit `did`: the admin's record that it is a member, and what it may do. An editor when no role is given. */
export async function admitMember(base: MultiLog, did: Did, role?: Role): Promise<void> {
  await base.append(tagged(SYSTEM, enc({ t: 'member', did, ...(role === 'viewer' ? { role } : {}) })));
}

/**
 * Change what a member the admin admitted may do. A viewer's writer keys, and
 * those of the devices it vouched for, stop counting; an editor's devices ask
 * to write again on their own.
 */
export async function setRole(base: MultiLog, did: Did, role: Role): Promise<void> {
  await base.append(tagged(SYSTEM, enc({ t: 'role', did, role })));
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
export async function setRelaysAllowed(base: MultiLog, allow: boolean, only?: RelayDescription[]): Promise<void> {
  await base.append(tagged(SYSTEM, enc({ t: 'relays', allow, ...(allow && only ? { only } : {}) })));
}

/** Stop `did` writing: the admin's record, which removes every writer key it has. */
export async function removeMember(base: MultiLog, did: Did): Promise<void> {
  await base.append(tagged(SYSTEM, enc({ t: 'remove', did })));
}

/**
 * Ask to write, if this device is a member that isn't a writer yet: an
 * optimistic, signed `join`. Appended only once its `member` record is in the
 * view, so the join comes causally after it and is never ordered before it.
 * True when a join was appended.
 */
export async function askToWrite(
  base: MultiLog,
  did: Did,
  secretKey: Uint8Array,
  blobs: LogKey | undefined,
): Promise<boolean> {
  if (base.writable) return false;
  const state = membership(await systemRecords(base));
  const { members, removed, writers } = state;
  if (!members.has(did) || removed.has(did)) return false;
  // A viewer's join would not be applied; it asks once it is made an editor.
  if (roleOf(state, did) !== 'editor') return false;
  if ((writers.get(did) ?? []).some((w) => w.key === base.localWriterKey)) return false;
  const sig = b4a.alloc(64);
  sodium.crypto_sign_detached(sig, joinMessage(base.key, base.localWriterKey, blobs), b4a.from(secretKey));
  const join: JoinBlock = { t: 'join', did, ...(blobs ? { blobs } : {}), sig: b4a.toString(sig, 'hex') };
  await base.append(tagged(SYSTEM, enc(join)), { optimistic: true });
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
