// What a link gives of a `.table`: the files it takes to draw the table, and
// no others (docs/network/live-share.md, "What a link gives of a table").
//
// A table's folder also holds what is kept for the people who edit it: its
// edit history (`history.ndjson`) and the form answers held for review
// (`held.ndjson`). This is a list of what is given, not of what is kept back:
// a file the format gains later is kept back until it is added here, and so
// is a name written in another case. It is about paths alone, so it holds
// wherever in a share a table is: shared itself, in a shared folder, embedded
// in a shared document, or inside another table's attachments.
//
// A table can also be kept as one file, a zip of all of it. None of that is
// given: its bytes can't be parted from its history.

/** A table by its name: a folder, or one file (exported, as a `.table.zip`), or that file being written. */
const TABLE = /\.table(\.zip|(\..*)?\.tmp)?$/i;
/** Those of them that are one file in place, whose name is listed. */
const LISTED = /\.table(\.zip)?$/i;
/** A numbered file of rows, or of cells' formulas. */
const NUMBERED = /^\d{4,}[a-z]*\.ndjson$/;
const FILES = new Set(['schema.json', 'rows.ndjson', 'views.json', 'meta.json', 'agreed.ndjson']);
const FOLDERS = new Set(['rows', 'cells', 'bodies', 'attachments']);

type Kind = 'file' | 'folder';

/** Whether `inside`, a path's parts below a table's folder, is part of what draws the table. */
function drawn(inside: readonly string[], kind: Kind): boolean {
  const [tables, table, name, ...rest] = inside;
  if (tables === undefined) return kind === 'folder';
  if (table === undefined) return kind === 'folder' ? tables === 'tables' : tables === 'meta.json';
  if (tables !== 'tables' || table.startsWith('.')) return false;
  if (name === undefined) return kind === 'folder';
  if (rest.length === 0) return (kind === 'folder' ? FOLDERS : FILES).has(name);
  // An attachment is whatever was attached, in folders of its own or not.
  if (name === 'attachments') return true;
  if (kind === 'folder' || rest.length > 1) return false;
  return name === 'bodies' ? rest[0]!.endsWith('.md') : (name === 'rows' || name === 'cells') && NUMBERED.test(rest[0]!);
}

/** Whether a share gives the file, or the folder, at `path` (cleaned), once the share covers it. */
export function isGiven(path: string, kind: Kind): boolean {
  const parts = path.split('/');
  return parts.every((part, i) => {
    if (!TABLE.test(part)) return true;
    // A file by a table's name is the whole table.
    if (i === parts.length - 1 && kind === 'file') return false;
    return drawn(parts.slice(i + 1), kind);
  });
}

/** Whether a listing names what is at `path`: what is given, and a table kept as one file, though not its bytes. */
export function isListed(path: string, directory: boolean): boolean {
  if (isGiven(path, directory ? 'folder' : 'file')) return true;
  const slash = path.lastIndexOf('/');
  return !directory && LISTED.test(path) && isGiven(path.slice(0, Math.max(0, slash)), 'folder');
}

/** Whether `path` is a table, or a folder of one: a guest moves neither, as what is given of them goes by where they are. */
export function isTableFolder(path: string, directory: boolean): boolean {
  const parts = path.split('/');
  return TABLE.test(parts.at(-1)!) || (directory && parts.some((part) => TABLE.test(part)));
}

/** Whether `path` is a table's edit history: never given, and only added to. */
export function isTableHistory(path: string): boolean {
  return path.endsWith('/history.ndjson') && isGiven(path.replace(/history\.ndjson$/, 'schema.json'), 'file') && TABLE.test(path.split('/').at(-4) ?? '');
}

/**
 * A table's history with a guest's edits added. The guest isn't given the
 * history, so what it sends is its own edits: each line `sent` that `kept`
 * hasn't already, after what is there. Null when there is nothing to add.
 */
export function historyWith(kept: string, sent: string): string | null {
  const there = new Set(kept.split('\n'));
  const added = sent.split('\n').filter((line) => line.trim() !== '' && !there.has(line));
  for (const line of added) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      event = null;
    }
    if (typeof event !== 'object' || event === null || Array.isArray(event)) throw new Error('not a table’s history');
  }
  if (added.length === 0) return null;
  return `${kept}${kept === '' || kept.endsWith('\n') ? '' : '\n'}${added.join('\n')}\n`;
}
