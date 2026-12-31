// Forms inside a workspace (workspace-protocol#166): a member who can't read a
// table sends an entry to its form, and only the table's readers open it.
//
// - A `form` record publishes one of a table's form views: where its
//   definition is (the `.table` library's FormDefinition, as JSON, which a
//   sender draws and checks without the table), who may send (all members,
//   groups, members), and the form's sealing key. Anyone who manages the
//   table's path publishes, changes or takes back a form. What a form asks is
//   somebody's words, so it is a value (values.ts), sealed for every member,
//   and is over once the form is published again or taken back, or its table
//   is erased whole. The record keeps only what the log goes by.
// - The sealing key is an Ed25519 key pair made for the form, at one epoch of
//   the key of the table's editors (editors.ts): entries are wrapped to its public
//   half, and its seed is sealed under that key, so exactly those who edit the
//   table open them: an entry waits to be looked at, and a viewer isn't told.
//   Published again after the editors' key moves on (one left), the form gets
//   a new pair; editors keep the old ones.
// - A `form-entry` record is the sender's own invocation of
//   `/workspace/files/submit`, naming the entry and where its values are, in
//   the sender's own values log (values.ts), so that they can be erased: one
//   for each question answered, and one for the rest. A sender needn't write
//   to the workspace: it appends optimistically, as an Admin who isn't a
//   writer does, and the record is what says whose that values log is.
// - A `form-taken` record says an entry became a row, from a device that
//   writes the table, so the others don't add it again.
//
// Who may do each is decided from the log as `apply` reaches the record, on
// every device alike. `apply` reads no clock, so a form's `closes` is checked
// against the time the entry says it was made; unpublishing closes a form for
// good in the log's order. Readers check the time again when they take one.

import b4a from 'b4a';
import { keyPairFromSeed, open, seal, didFromSeed, type Did } from '@workspace.sh/p2p-runtime';

import { inGroup } from './groups.ts';
import { isDid, isWorkspacePath, readKeyRef, scopeCovers, type KeyRef, type Keyring } from './keys.ts';
import type { Membership, SystemRecord } from './base.ts';
import { readRuns, type ValueRun } from './value-runs.ts';
import type { ValueRef } from './values-types.ts';

/** Publish, change or take back a form: sharing, by someone who manages the table's path. */
export const FORM_PUBLISH = '/workspace/files/share/form';
/** Send an entry to a form. Under `/workspace/files`, outside `read` and `edit`: it reads nothing and edits nothing. */
export const FORM_SUBMIT = '/workspace/files/submit';
/** Say an entry became a row: an edit of the table. */
export const FORM_TAKE = '/workspace/files/edit/take';

/** Who may send to a form. */
export type FormSenders = { all: true } | { groups?: string[]; members?: Did[] };

/** A form's sealing key: its public half (as a DID), and its seed sealed under the key covering the table's path. */
export interface FormSealer {
  did: Did;
  under: KeyRef;
  box: string;
}

export type FormRecord = {
  t: 'form';
  path: string;
  form: string;
  /** Where the `.table` library's FormDefinition is, as JSON: a value for every member, in the publisher's values log. */
  definition: ValueRun[];
  /** What of it the log itself goes by: when it closes (epoch ms), and whether it takes one entry per member. */
  closes?: number;
  one?: true;
  senders: FormSenders;
  sealer: FormSealer;
  by: Did;
  /** Epoch ms, as the publisher says. */
  at: number;
  cid: string;
};
export type UnformRecord = { t: 'unform'; path: string; form: string; by: Did; at: number; cid: string };
export type FormEntryRecord = {
  t: 'form-entry';
  path: string;
  form: string;
  entry: string;
  /** The member who sent it (a linked device's member), and the device. */
  author: Did;
  device: Did;
  /** The day it was made, epoch ms, as the sender says. */
  at: number;
  /** The sealer it is wrapped to (a DID one of the form's records named). */
  sealer: Did;
  /** Where the entry's values are, in the sender's values log: each question's, then the rest. How many, never which. */
  values: ValueRun[];
  cid: string;
};
export type FormTakenRecord = { t: 'form-taken'; path: string; form: string; entry: string; by: Did; cid: string };
export type FormsRecord = FormRecord | UnformRecord | FormEntryRecord | FormTakenRecord;

/** What an entry's id may be: long enough that nobody guesses another's, and safe to name a row with. */
export const ENTRY_ID = /^[A-Za-z0-9_-]{16,64}$/;
const FORM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const GROUP_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** The largest definition, in bytes as JSON. */
export const MAX_DEFINITION_BYTES = 64 * 1024;
/** The most questions one entry answers, and the most blocks all of it takes. */
const MAX_ENTRY_VALUES = 1_001;
const MAX_ENTRY_BLOCKS = 4_096;
const MAX_DEFINITION_BLOCKS = 8;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The day of a time, epoch ms: all the log says of when an entry was made. Its order still gives a rough time. */
export const dayOf = (at: number): number => Math.floor(at / DAY_MS) * DAY_MS;
const MAX_SENDERS = 256;


/** Who may send, as a record says it, or null when it doesn't read as that. */
export function readSenders(v: unknown): FormSenders | null {
  if (typeof v !== 'object' || v === null) return null;
  const s = v as Record<string, unknown>;
  if (s.all === true) return { all: true };
  const groups = s.groups ?? [];
  const members = s.members ?? [];
  if (!Array.isArray(groups) || !Array.isArray(members) || groups.length + members.length > MAX_SENDERS) return null;
  if (!groups.every((g) => typeof g === 'string' && GROUP_ID.test(g)) || !members.every(isDid)) return null;
  return { ...(groups.length > 0 ? { groups: groups as string[] } : {}), ...(members.length > 0 ? { members: members as Did[] } : {}) };
}

function readSealer(v: unknown): FormSealer | null {
  if (typeof v !== 'object' || v === null) return null;
  const s = v as Record<string, unknown>;
  const under = readKeyRef(s.under);
  if (!isDid(s.did) || under === null || typeof s.box !== 'string' || s.box.length === 0 || s.box.length > 512) return null;
  return { did: s.did, under, box: s.box };
}

/** A form's table: a file inside the workspace, never a folder. */
const isTablePath = (path: unknown): path is string => isWorkspacePath(path) && !(path as string).endsWith('/');

/** When a definition says the form closes, epoch ms, or null for never. */
export function closesOf(definition: Record<string, unknown>): number | null {
  const c = definition.closes;
  if (typeof c !== 'string') return null;
  const t = Date.parse(c);
  return Number.isFinite(t) ? t : null;
}

/** Whether a definition allows one entry per member. */
export const onePerMember = (definition: Record<string, unknown>): boolean => definition.max_per_person === 1;

/** The current record of each form (a `form` or `unform`), by path and form id. A table erased whole has none. */
export function formsIn(records: readonly SystemRecord[]): Map<string, FormRecord | UnformRecord> {
  const out = new Map<string, FormRecord | UnformRecord>();
  for (const r of records) {
    if (r.t === 'form' || r.t === 'unform') out.set(formKey(r.path, r.form), r);
    else if (r.t === 'erase' && r.whole === true) for (const [key, form] of out) if (form.path === r.path) out.delete(key);
  }
  return out;
}

export const formKey = (path: string, form: string): string => `${form}\0${path}`;

const memberOf = (state: Membership, did: Did): Did => state.via.get(did) ?? did;

/** Whether `did` (a device) is someone's in the workspace now: a member's, or the Owner's, who was never let in and so is no member. */
export function isHere(state: Membership, rootDid: Did, did: Did): boolean {
  return did === rootDid || (state.members.has(did) && !state.removed.has(did) && !state.removed.has(memberOf(state, did)));
}

/** Whether `did` (a device) may send to a form with these senders, as the log stands. Everyone is everyone: the Owner too. */
export function maySend(state: Membership, senders: FormSenders, did: Did, rootDid: Did): boolean {
  const member = memberOf(state, did);
  if (!isHere(state, rootDid, did)) return false;
  if ('all' in senders) return true;
  if ((senders.members ?? []).includes(member)) return true;
  return (senders.groups ?? []).some((g) => inGroup(state, g, did));
}

/** What a checked invocation gives the checks below. */
export interface Invoked {
  issuer: Did;
  args: Record<string, unknown>;
  cid: string;
}

/**
 * A `form` or `unform` record, when the log takes it: from someone who manages
 * the table's path (`rank`, the issuer's there), with a sealer under a key the
 * log has that covers the path.
 */
export function checkPublish(a: Invoked, rank: number, records: readonly SystemRecord[], manager: number): FormRecord | UnformRecord | null {
  const { path, form } = a.args;
  if (!isTablePath(path) || typeof form !== 'string' || !FORM_ID.test(form) || rank < manager) return null;
  const at = typeof a.args.at === 'number' && Number.isSafeInteger(a.args.at) ? a.args.at : 0;
  if (a.args.unpublish === true) {
    const now = formsIn(records).get(formKey(path, form));
    return now?.t === 'form' ? { t: 'unform', path, form, by: a.issuer, at, cid: a.cid } : null;
  }
  const { definition, closes, one } = a.args;
  const refs = readRuns(definition);
  if (refs === null || refs.length !== 1 || refs[0]!.count > MAX_DEFINITION_BLOCKS) return null;
  if ((closes !== undefined && !Number.isSafeInteger(closes)) || (one !== undefined && one !== true)) return null;
  const senders = readSenders(a.args.senders);
  const sealer = readSealer(a.args.sealer);
  // Under the table's editors' key, and no wider one: a viewer never opens an entry.
  if (senders === null || sealer === null || sealer.under.scope.kind !== 'editors' || !scopeCovers(sealer.under.scope, path)) return null;
  if (!records.some((r) => r.t === 'key' && r.id === sealer.under.id && r.epoch === sealer.under.epoch)) return null;
  return { t: 'form', path, form, definition: definition as ValueRun[], ...(closes === undefined ? {} : { closes: closes as number }), ...(one ? { one } : {}), senders, sealer, by: a.issuer, at, cid: a.cid };
}

/**
 * A `form-entry` record, when the log takes it: to a form published now, from
 * one of its senders, wrapped to one of the form's sealers, made before it
 * closes, the first under its id, and, where the form takes one per member,
 * the member's first. `values` says where what was answered is.
 */
export function checkEntry(a: Invoked, state: Membership, records: readonly SystemRecord[], rootDid: Did): FormEntryRecord | null {
  const { path, form, entry, sealer, at } = a.args;
  if (typeof path !== 'string' || typeof form !== 'string' || typeof entry !== 'string' || !ENTRY_ID.test(entry)) return null;
  // The day and no closer, whatever the sender would say.
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at !== dayOf(at) || !isDid(sealer)) return null;
  const refs = readRuns(a.args.values);
  if (refs === null || refs.length === 0 || refs.length > MAX_ENTRY_VALUES || refs.some((r) => r.log !== refs[0]!.log)) return null;
  if (refs.reduce((n, r) => n + r.count, 0) > MAX_ENTRY_BLOCKS) return null;
  const now = formsIn(records).get(formKey(path, form));
  if (now?.t !== 'form') return null;
  if (!maySend(state, now.senders, a.issuer, rootDid)) return null;
  if (now.closes !== undefined && at > now.closes) return null;
  const all = records as readonly (SystemRecord | FormsRecord)[];
  // Any sealer the form has had: a sender may have drawn it before it was published again.
  if (!all.some((r) => r.t === 'form' && r.path === path && r.form === form && r.sealer.did === sealer)) return null;
  const author = memberOf(state, a.issuer);
  for (const r of all) {
    if (r.t !== 'form-entry' || r.form !== form || r.path !== path) continue;
    if (r.entry === entry) return null;
    if (now.one && r.author === author) return null;
  }
  return { t: 'form-entry', path, form, entry, author, device: a.issuer, at, sealer, values: a.args.values as ValueRun[], cid: a.cid };
}

/** A `form-taken` record, when the log takes it: an entry the log has, from someone who edits its table (`rank`, the issuer's there). */
export function checkTaken(a: Invoked, rank: number, records: readonly SystemRecord[], editor: number): FormTakenRecord | null {
  const { path, form, entry } = a.args;
  if (typeof path !== 'string' || typeof form !== 'string' || typeof entry !== 'string' || rank < editor) return null;
  const all = records as readonly (SystemRecord | FormsRecord)[];
  if (!all.some((r) => r.t === 'form-entry' && r.path === path && r.form === form && r.entry === entry)) return null;
  if (all.some((r) => r.t === 'form-taken' && r.path === path && r.form === form && r.entry === entry)) return null;
  return { t: 'form-taken', path, form, entry, by: a.issuer, cid: a.cid };
}

/** A new sealing key for a form, its seed sealed under `under` (the key of the table's editors). */
export function newSealer(random: (n: number) => Uint8Array, under: { ref: KeyRef; key: Uint8Array }): FormSealer {
  const seed = random(32);
  return { did: didFromSeed(seed), under: under.ref, box: b4a.toString(seal(seed, under.key), 'base64') };
}

/** A form's sealing secret key, opened with this device's keys, or null when it doesn't hold the key it is sealed under. */
export function openSealer(sealer: FormSealer, ring: Keyring): Uint8Array | null {
  const parent = ring.get(sealer.under) ?? ring.named(sealer.under.id);
  if (parent === null) return null;
  try {
    const seed = open(b4a.from(sealer.box, 'base64'), parent);
    if (didFromSeed(seed) !== sealer.did) return null;
    return keyPairFromSeed(seed).secretKey;
  } catch {
    return null;
  }
}

/** An entry as the values it is kept in: each answer by its question, then what is left of the entry. */
export function entryValues(entry: Record<string, unknown>): Uint8Array[] {
  const { values, ...rest } = entry;
  const answers = typeof values === 'object' && values !== null && !Array.isArray(values) ? Object.entries(values) : null;
  return [...(answers ?? []).map(([field, to]) => ({ field, to })), { rest: answers === null ? entry : rest }].map((part) => b4a.from(JSON.stringify(part)));
}

/** An entry put together from the values it was kept in, with which of them is each question's; null when they aren't one. */
export function entryOf(parts: readonly Uint8Array[]): { entry: Record<string, unknown>; fields: Array<string | null> } | null {
  try {
    const read = parts.map((p) => JSON.parse(b4a.toString(p)) as { field?: unknown; to?: unknown; rest?: unknown });
    const rest = read.find((p) => typeof p.rest === 'object' && p.rest !== null)?.rest as Record<string, unknown> | undefined;
    if (rest === undefined) return null;
    const fields = read.map((p) => (typeof p.field === 'string' ? p.field : null));
    const values = Object.fromEntries(read.flatMap((p) => (typeof p.field === 'string' ? [[p.field, p.to]] : [])));
    return { entry: { ...rest, values }, fields };
  } catch {
    return null;
  }
}

/** A form as published now, for whoever manages its table. */
export interface PublishedForm {
  path: string;
  form: string;
  definition: Record<string, unknown>;
  senders: FormSenders;
  /** Who published it last, and when (epoch ms, as they said). */
  by: Did;
  at: number;
}

/** A form this device's member may send to. */
export interface FormToSend {
  /** The table, and the form view's id. */
  path: string;
  form: string;
  /** The `.table` library's FormDefinition: draw it with TableForm, check an entry with `checkEntry`. */
  definition: Record<string, unknown>;
  /** When it closes (epoch ms), from the definition; null for never. */
  closes: number | null;
  /** Whether it takes one entry per member. */
  onePerMember: boolean;
  /** How many entries this member has sent to it. */
  sent: number;
  /** Whether it takes one from this member now: open, and not already answered where it takes one each. */
  canSend: boolean;
}

/** An entry sent to a form, opened, for a device that reads its table. */
export interface OpenedFormEntry {
  path: string;
  form: string;
  /** The entry's id: the row's id when it becomes one. */
  entry: string;
  /** The member who sent it, and the device it came from. */
  author: Did;
  device: Did;
  /** The day the sender says it was made, epoch ms. */
  at: number;
  /** The `.table` library's FormEntry, as sent: turn it into a row with `addFormEntry`/`acceptEntry`. */
  value: Record<string, unknown>;
  /** Made after the form closed, by its own account: hold it rather than add it. */
  late: boolean;
  /**
   * Where each of its values is, with the question it answers (null for the
   * rest): what the row made of it replaces, so no second copy is left.
   */
  refs: Array<{ field: string | null; ref: ValueRef }>;
}
