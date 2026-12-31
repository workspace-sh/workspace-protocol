// What a link gives of a `.table`: the files it takes to draw the table, and
// no others (docs/network/live-share.md, "What a link gives of a table").
//
// A table's folder also holds what is kept for the people who edit it: its
// edit history (`history/`), the form answers held for review (`held.ndjson`)
// and when each answer came (`answers.ndjson`). This is a list of what is
// given, not of what is kept back: a file the format gains later is kept back
// until it is added here, and so is a name written in another case. It is about paths alone, so it holds
// wherever in a share a table is: shared itself, in a shared folder, embedded
// in a shared document, or inside another table's attachments.
//
// A table can also be kept as one file, a zip of all of it. None of that is
// given: its bytes can't be parted from its history.
//
// Someone who edits through a link is also given what was erased from the table
// (`erased.ndjson`: ids, days and reasons, and nothing of what it was). Without
// it a page would write back what it read before the erasure, and a new value
// in an erased field couldn't name the erasure it comes after, and would be
// taken for the old one.

import type { Access } from './wire.ts';

/** A table by its name: a folder, or one file (exported, as a `.table.zip`), or that file being written. */
const TABLE = /\.table(\.zip|(\..*)?\.tmp)?$/i;
/** Those of them that are one file in place, whose name is listed. */
const LISTED = /\.table(\.zip)?$/i;
/** A numbered file of rows, or of cells' formulas. */
const NUMBERED = /^\d{4,}[a-z]*\.ndjson$/;
const FILES = new Set(['schema.json', 'rows.ndjson', 'views.json', 'meta.json', 'agreed.ndjson']);
const FOLDERS = new Set(['rows', 'cells', 'bodies', 'attachments']);
const ERASED = 'erased.ndjson';
/** A new history file is started once the last has passed this, as the `.table` library does. */
const HISTORY_FILE_BYTES = 25_000_000;

type Kind = 'file' | 'folder';

/** Whether `inside`, a path's parts below a table's folder, is part of what draws the table. */
function drawn(inside: readonly string[], kind: Kind, access: Access): boolean {
  const [tables, table, name, ...rest] = inside;
  if (tables === undefined) return kind === 'folder';
  if (table === undefined) return kind === 'folder' ? tables === 'tables' : tables === 'meta.json';
  if (tables !== 'tables' || table.startsWith('.')) return false;
  if (name === undefined) return kind === 'folder';
  if (rest.length === 0) return (kind === 'folder' ? FOLDERS : FILES).has(name) || (kind === 'file' && name === ERASED && access === 'edit');
  // An attachment is whatever was attached, in folders of its own or not.
  if (name === 'attachments') return true;
  if (kind === 'folder' || rest.length > 1) return false;
  return name === 'bodies' ? rest[0]!.endsWith('.md') : (name === 'rows' || name === 'cells') && NUMBERED.test(rest[0]!);
}

/** Whether a share gives the file, or the folder, at `path` (cleaned), once the share covers it: to view, unless `access` says more. */
export function isGiven(path: string, kind: Kind, access: Access = 'view'): boolean {
  const parts = path.split('/');
  return parts.every((part, i) => {
    if (!TABLE.test(part)) return true;
    // A file by a table's name is the whole table.
    if (i === parts.length - 1 && kind === 'file') return false;
    return drawn(parts.slice(i + 1), kind, access);
  });
}

/** Whether a listing names what is at `path`: what is given, and a table kept as one file, though not its bytes. */
export function isListed(path: string, directory: boolean, access: Access = 'view'): boolean {
  if (isGiven(path, directory ? 'folder' : 'file', access)) return true;
  const slash = path.lastIndexOf('/');
  return !directory && LISTED.test(path) && isGiven(path.slice(0, Math.max(0, slash)), 'folder');
}

/** Whether `path` is a table, or a folder of one: a guest moves neither, as what is given of them goes by where they are. */
export function isTableFolder(path: string, directory: boolean): boolean {
  const parts = path.split('/');
  return TABLE.test(parts.at(-1)!) || (directory && parts.some((part) => TABLE.test(part)));
}

/** The folder of the table whose `history` folder `path` is, or a file in it. Null for anything else. */
export function historyOf(path: string, kind: Kind): string | null {
  const parts = path.split('/');
  if (kind === 'file' && !NUMBERED.test(parts.pop()!)) return null;
  if (parts.pop() !== 'history' || parts.length < 3 || !TABLE.test(parts.at(-3)!)) return null;
  const table = parts.join('/');
  return isGiven(`${table}/schema.json`, 'file') ? table : null;
}

/** The folder of the table whose `saving.ndjson` `path` is: what somebody is saving to it, said while they do. Null for anything else. */
export function savingOf(path: string): string | null {
  const slash = path.lastIndexOf('/');
  const table = path.slice(0, Math.max(0, slash));
  return path.slice(slash + 1) === 'saving.ndjson' && TABLE.test(table.split('/').at(-3) ?? '') && isGiven(`${table}/schema.json`, 'file') ? table : null;
}

/** The history file new events go in, of a table with these: the last, or the one after it once that is full. */
export function historyFileFor(names: readonly string[], lastBytes: number): string {
  const last = names.at(-1);
  if (last === undefined) return '0001.ndjson';
  if (lastBytes < HISTORY_FILE_BYTES) return last;
  const digits = /^\d+/.exec(last)![0];
  return `${String(Number(digits) + 1).padStart(digits.length, '0')}.ndjson`;
}

/** A table's history files among what its `history` folder lists, in their order. */
export const historyFiles = (names: readonly string[]): string[] => names.filter((n) => NUMBERED.test(n)).sort();

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function objectIn(line: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(line) as unknown;
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * What takes erased values out of a table's history events (SPEC sections 14
 * and 15 of `.table`): an erased row's events go, and so does an erased
 * field's value, unless its event names every erasure of that field. `erased`
 * and `schema` are the table's files, null where it has none.
 */
function withoutErased(erased: string | null, schema: string | null): (event: Record<string, unknown>) => Record<string, unknown> | null {
  const rows = new Set<unknown>();
  const fields = new Map<unknown, Array<{ id: unknown; field: unknown }>>();
  for (const e of (erased ?? '').split('\n').map(objectIn)) {
    if (e === null) continue;
    if (e.field === undefined) rows.add(e.row);
    else fields.set(e.row, [...(fields.get(e.row) ?? []), { id: e.id, field: e.field }]);
  }
  const named = new Map<unknown, unknown>();
  const listed = objectIn(schema ?? '')?.fields;
  for (const f of Array.isArray(listed) ? listed.filter(isObject) : []) named.set(f.name, f.id);
  /** A name the schema has no id for may be the erased field's, before it was renamed. */
  const stands = (row: unknown, field: unknown, after: unknown): boolean => {
    const id = named.get(field);
    return (fields.get(row) ?? []).every((e) => (id !== undefined && e.field !== id) || (Array.isArray(after) && after.includes(e.id)));
  };
  return (event) => {
    if (rows.has(event.row)) return null;
    if (!fields.has(event.row) || event.op === 'page') return event;
    if (event.op === 'set' || event.op === 'formula' || event.op === 'note') return stands(event.row, event.field, event['erased.after']) ? event : null;
    if ((event.op !== 'insert' && event.op !== 'delete') || !isObject(event.values)) return null;
    const { cells, ...rest } = event;
    const { values } = event;
    const left = Object.entries(values).filter(([k]) => k === 'id' || k === 'erased.after' || stands(event.row, k, values['erased.after']));
    const formulas = isObject(cells) ? Object.entries(cells).filter(([k, v]) => stands(event.row, k, isObject(v) ? v['erased.after'] : undefined)) : [];
    return { ...rest, values: Object.fromEntries(left), ...(formulas.length > 0 ? { cells: Object.fromEntries(formulas) } : {}) };
  };
}

/**
 * A history file with a guest's edits added. The guest isn't given the
 * history, so what it sends is its own edits: each line `sent` that `kept`
 * hasn't already, after what is there, without anything the table has erased
 * since. Null when there is nothing to add.
 */
export function historyWith(kept: string, sent: string, table: { erased: string | null; schema: string | null }): string | null {
  const there = new Set(kept.split('\n'));
  const strip = withoutErased(table.erased, table.schema);
  const added: string[] = [];
  for (const line of sent.split('\n')) {
    if (line.trim() === '') continue;
    const event = objectIn(line);
    if (event === null) throw new Error('not a table’s history');
    const left = strip(event);
    const text = left === event ? line : JSON.stringify(left);
    if (left !== null && !there.has(text)) added.push(text);
  }
  if (added.length === 0) return null;
  return `${kept}${kept === '' || kept.endsWith('\n') ? '' : '\n'}${added.join('\n')}\n`;
}

/**
 * What is being saved to a table (`kept`, others' with the guest's own from
 * before, `mine`) once the guest says `sent` of its own: theirs in place of
 * what it said last, others' as they are, and nothing the table has erased.
 */
export function savingWith(kept: string, mine: string, sent: string, table: { erased: string | null; schema: string | null }): { whole: string; mine: string } {
  const strip = withoutErased(table.erased, table.schema);
  const lines = (text: string) => text.split('\n').filter((line) => line.trim() !== '');
  const now = lines(sent).flatMap((line) => {
    const event = objectIn(line);
    if (event === null || typeof event.id !== 'string') throw new Error('not what is being saved to a table');
    const left = strip(event);
    return left === null ? [] : [{ id: event.id, text: left === event ? line : JSON.stringify(left) }];
  });
  const ids = new Set<unknown>([...lines(mine).map((line) => objectIn(line)?.id), ...now.map((e) => e.id)]);
  const others = lines(kept).filter((line) => !ids.has(objectIn(line)?.id));
  const text = (all: string[]) => all.map((line) => `${line}\n`).join('');
  return { whole: text([...others, ...now.map((e) => e.text)]), mine: text(now.map((e) => e.text)) };
}
