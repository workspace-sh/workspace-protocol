// Erasing for good (docs/format/values.md § Erasing for good): a record that
// says what of a table is over, whoever wrote it and whenever it turns up.
//
// Ending a value (values.ts) is an edit like any other, and says nothing of
// why. This is the decision, which every device checks and then carries out:
//
// - An `erase` record names a table's path and why. What it erases (rows, or
//   single fields of them) is sealed under the key the table is read with, so
//   the rest of the workspace learns that something was erased there and no
//   more. It holds nothing of what was erased.
// - Who may: whoever manages the path, anything (`chosen`). Whoever edits the
//   table, an answer to a form whose last day has passed (`expired`), or one
//   whose sender asks for it (`asked`), with the sender's own signed request.
//   A member erases an answer of their own directly, with no more than that.
// - An answer's last day is fixed when it comes. A sooner one given to it since is erasing it, only later, and keeping it
//   longer undoes a promise, so either is for whoever manages the path, and counts only as an `answer-days` record says.
// - `apply` checks the rank. What is sealed it can't check, as it runs on
//   devices that don't hold the key: those who open the record check that the
//   request is the answer's sender's, and the application that the last day has
//   passed. Both come out the same on every device that can read the table.
// - A request that has to be approved first is recorded as one that `waits`.
//   It erases nothing.
// - An `erase-done` record says that a device has carried some out: from its
//   stores, its folder, and everything the application kept beside them.
//
// `apply` reads no clock, so the day is the writer's word; each device looks at
// its own clock too before it destroys anything for being past its day.

import b4a from 'b4a';
import { open, publicKeyFromDid, seal, type Did, type LogKey } from '@workspace.sh/p2p-runtime';
import { invocationContainer, invoke, principalFromSeed } from '@workspace.sh/ucan-boundary';

import type { Membership, SystemRecord } from './base.ts';
import { dayOf, ENTRY_ID, type FormsRecord, type Invoked } from './forms.ts';
import { selfInvoked } from './groups.ts';
import { isWorkspacePath, readKeyRef, scopeCovers, type KeyRef, type Keyring } from './keys.ts';
import { answerIdOf } from './share/answer.ts';

/** Erase from a table. Under `/workspace/files`, as editing is; the rank on the path is what decides. */
export const ERASE = '/workspace/files/erase';
/** Erase an answer one sent oneself. It reads nothing and edits nothing else. */
export const ERASE_OWN = '/workspace/files/submit/erase';
/** Give answers another last day: a sooner one is erasing them, only later. */
export const ANSWER_DAYS = '/workspace/files/erase/days';
/** Say that this device has carried some out. */
export const ERASE_DONE = '/workspace/files/erase/done';

export type EraseReason = 'asked' | 'expired' | 'chosen';

/** One thing erased: a row of a table, or one field of it (by the field's id), and the erasure's own id. */
export interface ErasedThing {
  id: string;
  /** The table in the `.table`. Absent where only the row is known: an answer erased by the member who sent it. */
  table?: string;
  row: string;
  field?: string;
}

export type EraseRecord = {
  t: 'erase';
  path: string;
  reason: EraseReason;
  /** The day, epoch ms: no closer. */
  at: number;
  /** Whether whoever wrote it may erase it in every other table of the workspace too, as copies of the row may be. */
  everywhere?: true;
  /** The whole table. */
  whole?: true;
  /** It hasn't been approved, so it erases nothing. */
  waits?: true;
  /** An answer erased by the member who sent it, by its id, which their own record of it says already. */
  entry?: string;
  /** What is erased, sealed under the key `under`. */
  sealed?: { under: KeyRef; box: string };
  by: Did;
  cid: string;
};
export type EraseDoneRecord = { t: 'erase-done'; of: string[]; by: Did; log: LogKey; cid: string };
/** Answers given another last day by whoever may erase them: which, and until when, sealed as an erasure is. */
export type AnswerDaysRecord = { t: 'answer-days'; path: string; sealed: { under: KeyRef; box: string }; by: Did; cid: string };
export type ErasureRecord = EraseRecord | EraseDoneRecord | AnswerDaysRecord;

/** The most one record erases, and the longest box: more takes several. */
export const MOST_ERASED = 400;
const MAX_BOX = 96 * 1024;
export const MOST_DONE = 1_000;

const isTablePath = (path: unknown): path is string => isWorkspacePath(path) && !(path as string).endsWith('/');
const isWord = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256;

/**
 * An `erase` record, when the log takes it. `rank` is the issuer's on the
 * path, `wide` over the whole workspace.
 */
export function checkErase(a: Invoked, rank: number, wide: number, records: readonly SystemRecord[], ranks: { manager: number; editor: number }): EraseRecord | null {
  const { path, reason, at } = a.args;
  if (!isTablePath(path) || (reason !== 'asked' && reason !== 'expired' && reason !== 'chosen')) return null;
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at !== dayOf(at)) return null;
  const whole = a.args.whole === true;
  const waits = a.args.waits === true;
  // A whole table is only ever by choice, and only a sender's request is one that anybody approves.
  if ((whole && reason !== 'chosen') || (waits && reason !== 'asked')) return null;
  const need = reason === 'chosen' ? ranks.manager : ranks.editor;
  if (rank < need) return null;
  const out = { t: 'erase' as const, path, reason: reason as EraseReason, at, ...(wide >= need ? { everywhere: true as const } : {}), ...(waits ? { waits: true as const } : {}), by: a.issuer, cid: a.cid };
  if (whole) return a.args.sealed === undefined ? { ...out, whole: true } : null;
  const sealed = checkSealed(a.args.sealed, path, records);
  return sealed === null ? null : { ...out, sealed };
}

/** What a record holds sealed, under a key the log has for that path. */
function checkSealed(s: unknown, path: string, records: readonly SystemRecord[]): { under: KeyRef; box: string } | null {
  if (typeof s !== 'object' || s === null) return null;
  const { box } = s as Record<string, unknown>;
  const under = readKeyRef((s as Record<string, unknown>).under);
  if (under === null || !scopeCovers(under.scope, path) || typeof box !== 'string' || box.length === 0 || box.length > MAX_BOX) return null;
  if (!records.some((r) => r.t === 'key' && r.id === under.id && r.epoch === under.epoch)) return null;
  return { under, box };
}

/** An `answer-days` record: from whoever may erase from the table by choice, as `rank`, theirs on the path, says. */
export function checkAnswerDays(a: Invoked, rank: number, records: readonly SystemRecord[], ranks: { manager: number }): AnswerDaysRecord | null {
  const { path } = a.args;
  if (!isTablePath(path) || rank < ranks.manager) return null;
  const sealed = checkSealed(a.args.sealed, path, records);
  return sealed === null ? null : { t: 'answer-days', path, sealed, by: a.issuer, cid: a.cid };
}

/** The same, from the member who sent the answer it erases: whatever they may do in the workspace now, while they are in it. */
export function checkEraseOwn(a: Invoked, state: Membership, records: readonly SystemRecord[]): EraseRecord | null {
  const { path, entry, at } = a.args;
  if (!isTablePath(path) || typeof entry !== 'string' || typeof at !== 'number' || !Number.isSafeInteger(at) || at !== dayOf(at)) return null;
  const member = state.via.get(a.issuer) ?? a.issuer;
  if (!state.members.has(a.issuer) || state.removed.has(a.issuer) || state.removed.has(member)) return null;
  const all = records as readonly (SystemRecord | FormsRecord | ErasureRecord)[];
  if (!all.some((r) => r.t === 'form-entry' && r.entry === entry && r.path === path && r.author === member)) return null;
  if (all.some((r) => r.t === 'erase' && r.entry === entry && r.path === path)) return null;
  return { t: 'erase', path, reason: 'asked', at, entry, everywhere: true, by: a.issuer, cid: a.cid };
}

/** An `erase-done` record: from a device in the workspace, whose log is `log`, of erasures the log has and that it hasn't said so of. */
export function checkEraseDone(a: Invoked, member: boolean, log: LogKey, records: readonly SystemRecord[]): EraseDoneRecord | null {
  const { of } = a.args;
  if (!member || !Array.isArray(of) || of.length === 0 || of.length > MOST_DONE || !of.every((c): c is string => typeof c === 'string')) return null;
  const left = new Set<string>();
  for (const r of records as readonly (SystemRecord | ErasureRecord)[]) {
    if (r.t === 'erase') left.add(r.cid);
    else if (r.t === 'erase-done' && r.log === log) for (const c of r.of) left.delete(c);
  }
  const mine = [...new Set(of)].filter((c) => left.has(c));
  return mine.length === 0 ? null : { t: 'erase-done', of: mine, by: a.issuer, log, cid: a.cid };
}

/** An answer's other last day (YYYY-MM-DD): a sooner one than its sender was promised, or a later one it's kept to. */
export interface AnswerDays {
  row: string;
  until?: string;
  longer?: string;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function sealAnswerDays(days: readonly AnswerDays[], under: { ref: KeyRef; key: Uint8Array }): AnswerDaysRecord['sealed'] {
  if (days.length === 0 || days.length > MOST_ERASED) throw new Error(`one record is of one to ${MOST_ERASED} answers`);
  const text = JSON.stringify({ days: days.map(({ row, until, longer }) => [row, until ?? null, longer ?? null]) });
  return { under: under.ref, box: b4a.toString(seal(b4a.from(text), under.key), 'base64') };
}

/** Every answer given another last day that this device can read of, in the log's order, with the table's path then. */
export function answerDaysIn(records: readonly SystemRecord[], ring: Keyring): Array<AnswerDays & { path: string }> {
  const out: Array<AnswerDays & { path: string }> = [];
  for (const r of records as readonly (SystemRecord | ErasureRecord)[]) {
    if (r.t !== 'answer-days') continue;
    const key = ring.get(r.sealed.under) ?? ring.named(r.sealed.under.id);
    if (key === null) continue;
    try {
      const { days } = JSON.parse(b4a.toString(open(b4a.from(r.sealed.box, 'base64'), key))) as { days?: unknown };
      if (!Array.isArray(days) || days.length > MOST_ERASED) continue;
      for (const [row, until, longer] of days as unknown[][]) {
        const isDay = (v: unknown): v is string => typeof v === 'string' && DAY.test(v);
        if (isWord(row)) out.push({ path: r.path, row, ...(isDay(until) ? { until } : {}), ...(isDay(longer) ? { longer } : {}) });
      }
    } catch {
      // Not one of ours.
    }
  }
  return out;
}

/** What a record erases, opened. */
export interface Said {
  what: ErasedThing[];
  /** The sender's own request (`askToErase`), for an answer they asked to have erased. */
  request?: string;
}

/** What a record erases, sealed. */
export function sealErased(said: Said, under: { ref: KeyRef; key: Uint8Array }): NonNullable<EraseRecord['sealed']> {
  if (said.what.length === 0 || said.what.length > MOST_ERASED) throw new Error(`one record erases from one to ${MOST_ERASED} things`);
  const text = JSON.stringify({ what: said.what.map(({ id, table, row, field }) => [id, table ?? null, row, ...(field === undefined ? [] : [field])]), ...(said.request === undefined ? {} : { request: said.request }) });
  return { under: under.ref, box: b4a.toString(seal(b4a.from(text), under.key), 'base64') };
}

/** What a record erases, or null when this device can't open it, or it isn't one. */
export function openErased(r: EraseRecord, ring: Keyring): Said | null {
  if (r.entry !== undefined) return { what: [{ id: r.cid, row: r.entry }] };
  if (r.sealed === undefined) return { what: [] };
  const key = ring.get(r.sealed.under) ?? ring.named(r.sealed.under.id);
  if (key === null) return null;
  try {
    const { what, request } = JSON.parse(b4a.toString(open(b4a.from(r.sealed.box, 'base64'), key))) as { what?: unknown; request?: unknown };
    if (!Array.isArray(what) || what.length > MOST_ERASED) return null;
    const things = what.map((w): ErasedThing | null => {
      if (!Array.isArray(w)) return null;
      const [id, table, row, field] = w as unknown[];
      if (!isWord(id) || !isWord(row) || (table !== null && !isWord(table)) || (field !== undefined && !isWord(field))) return null;
      return { id, ...(table === null ? {} : { table }), row, ...(field === undefined ? {} : { field }) };
    });
    if (things.some((t) => t === null)) return null;
    return { what: things as ErasedThing[], ...(typeof request === 'string' ? { request } : {}) };
  } catch {
    return null;
  }
}

/**
 * A sender's request to have their answer erased, signed with the answer's own
 * key (share/answer.ts), or with the key of the device that sent it for a
 * member. Whoever edits the table can carry it out, and nobody can make one
 * for an answer that isn't theirs.
 */
export async function askToErase(seed: Uint8Array, workspace: Did, entry: string): Promise<string> {
  const issuer = await principalFromSeed(seed);
  const self = issuer.did() as Did;
  const inv = await invoke({ issuer, subject: self, cmd: ERASE_OWN, args: { entry, root: workspace }, proofs: [], expiration: null });
  return JSON.stringify({ self, ucan: b4a.toString(invocationContainer(inv), 'base64') });
}

/** Whether a request is for this answer, from whoever sent it. */
export async function askedBySender(request: string, workspace: Did, entry: string, records: readonly SystemRecord[]): Promise<boolean> {
  if (!ENTRY_ID.test(entry)) return false;
  try {
    const a = await selfInvoked(JSON.parse(request) as object, ERASE_OWN, workspace);
    if (a === null || a.args.entry !== entry) return false;
    if (answerIdOf(publicKeyFromDid(a.issuer)) === entry) return true;
    return (records as readonly (SystemRecord | FormsRecord)[]).some((r) => r.t === 'form-entry' && r.entry === entry && r.device === a.issuer);
  } catch {
    return false;
  }
}

/**
 * Whether an answer may not be erased for now, whoever asks. The question every
 * erasure is asked, on every device; nothing holds an answer yet, so it's no.
 */
export const isKeptBack = (_path: string, _row: string): boolean => false;

/** An erasure, as a device that reads the table has it. */
export interface Erasure {
  /** The record's own name, by which a device says it has carried it out. */
  cid: string;
  /** Where the table was when it was erased from. */
  path: string;
  reason: EraseReason;
  /** The day, epoch ms. */
  at: number;
  by: Did;
  everywhere: boolean;
  whole: boolean;
  what: ErasedThing[];
  /** `waits`: to be approved. `kept`: some of it may not be erased for now. Neither erases anything. */
  state: 'stands' | 'waits' | 'kept';
  /** Whether this device has said it carried it out. */
  done: boolean;
}

/**
 * Every erasure the log has that this device can read and that is what it says
 * it is, in order. `opened`: what was found of each before, by its name, so
 * that nothing is opened or checked twice: a record never says anything else.
 */
export async function erasuresIn(records: readonly SystemRecord[], ring: Keyring, workspace: Did, log: LogKey, opened = new Map<string, Said>()): Promise<Erasure[]> {
  const all = records as readonly (SystemRecord | ErasureRecord)[];
  const done = new Set(all.flatMap((r) => (r.t === 'erase-done' && r.log === log ? r.of : [])));
  const out: Erasure[] = [];
  for (const r of all) {
    if (r.t !== 'erase') continue;
    const said = opened.get(r.cid) ?? openErased(r, ring);
    if (said === null) continue;
    // One request is for one answer, whole.
    if (!opened.has(r.cid) && r.reason === 'asked' && r.entry === undefined) {
      const [only] = said.what;
      if (only === undefined || said.what.length !== 1 || only.field !== undefined || said.request === undefined) continue;
      if (!(await askedBySender(said.request, workspace, only.row, records))) continue;
    }
    opened.set(r.cid, said);
    const kept = said.what.some((w) => isKeptBack(r.path, w.row));
    out.push({ cid: r.cid, path: r.path, reason: r.reason, at: r.at, by: r.by, everywhere: r.everywhere === true, whole: r.whole === true, what: said.what, state: r.waits ? 'waits' : kept ? 'kept' : 'stands', done: done.has(r.cid) });
  }
  return out;
}
