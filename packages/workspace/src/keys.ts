// Content keys: the second layer of keys inside the workspace's log
// (docs/permissions/roles-and-sharing.md § Content keys; workspace-protocol#186).
//
// `K0_org` encrypts the log as a whole and every member holds it, because
// `apply` has to read every block. What a document says is sealed again, under
// the key of the scope that covers it: the workspace root's for now, a
// folder's or a file's once paths are shared, a group's for what a group is
// given, a path's editors' for what its viewers may not open (editors.ts).
// Holding `K0` alone opens no document.
//
// A key is minted in a `key` record: its scope, its epoch, its id, and boxes,
// each the key sealed either to one device's public key (`to`) or under
// another key a holder already has (`under`). A later `key` record naming the
// same id adds boxes: that is how a key reaches someone admitted after it was
// minted. The id is a hash of the key, so a device that opens a box checks it
// got the key the record names, and a box that opens to anything else is
// ignored.
//
// A writer seals under the key with the lowest id at the highest epoch it
// holds for the scope, so two devices that minted the same epoch at once still
// agree on which one new writes use; readers keep every one.

import b4a from 'b4a';

import { open, publicKeyFromDid, seal, sha256, unwrap, wrap, type Did, type Log, type LogKey } from '@workspace.sh/p2p-runtime';

export type KeyScope = { kind: 'root' } | { kind: 'path'; path: string } | { kind: 'group'; id: string } | { kind: 'editors'; path: string };

/** A key, named: its scope, its epoch, and its id. */
export interface KeyRef {
  scope: KeyScope;
  epoch: number;
  id: string;
}

/** One way to a key: sealed to a device (`to`), or under another key (`under`). Boxes are base64. */
/** `by`: on a form's host key box, the member who gave it, as `apply` saw it. */
export type KeyBox = { to: Did; box: string; by?: Did } | { under: KeyRef; box: string };

/** A content key as the system view keeps it: who minted or added to it, and its boxes. */
export interface KeyRecord extends KeyRef {
  by: Did;
  sealedBy: KeyBox[];
  cid: string;
}

/**
 * A key made for one block and sealed to each of its readers: what an entry
 * whose writer may only add (a form's answer) is sealed under, since an
 * answerer holds no key of the table's (#186, step 4).
 */
export interface SealedTo {
  sealedTo: Array<{ to: Did; box: string }>;
}

/**
 * A document block's open header: the paths its entry touches (a move lists
 * both ends; none means the workspace as a whole), and the key its entry is
 * sealed under. Anything else a header says is kept, and ignored here: later
 * steps add to it (#186).
 */
export interface BlockHeader {
  paths: string[];
  key: KeyRef | SealedTo;
  [more: string]: unknown;
}

/** The most paths one block may name, and the longest path. */
export const MAX_PATHS = 64;

/** Whether `path` reads as a workspace path: relative, `/`-separated, with no empty, `.` or `..` part and nothing hidden in `.workspace`. */
export function isWorkspacePath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length === 0 || path.length > MAX_PATH_CHARS || path.includes('\\') || path.includes('\0')) return false;
  const parts = path.split('/');
  // A folder may end with one `/`.
  if (parts.at(-1) === '') parts.pop();
  return parts.length > 0 && parts.every((p) => p !== '' && p !== '.' && p !== '..') && parts[0] !== '.workspace';
}

/** Whether a scope's key may seal what touches `path`: the root's covers everything, a folder's (ending `/`) what is under it, a file's itself, and an editors' key the one path it is for. */
export function scopeCovers(scope: KeyScope, path: string): boolean {
  if (scope.kind === 'root') return true;
  if (scope.kind === 'path') return scope.path.endsWith('/') ? path.startsWith(scope.path) || `${path}/` === scope.path : path === scope.path;
  if (scope.kind === 'editors') return path === scope.path;
  return false;
}

const isSealedTo = (k: BlockHeader['key']): k is SealedTo => 'sealedTo' in k;

/** Whether a grant or scope on `on` (a folder ends `/`) covers `path`. */
export function pathUnder(path: string, on: string): boolean {
  return on.endsWith('/') ? path.startsWith(on) : path === on;
}

/** The UCAN policy limiting a grant to `path`: under a folder (`like`, with `*` and `\\` escaped), or one file (`==`). */
export function pathPolicy(path: string): unknown[][] {
  return path.endsWith('/') ? [['like', '.path', `${path.replace(/[\\*]/g, (c) => `\\${c}`)}*`]] : [['==', '.path', path]];
}

/** The scope a path's key has: a folder's or a file's own. */
export const pathScope = (path: string): KeyScope => ({ kind: 'path', path });

const KEY_BYTES = 32;
const ID_CONTEXT = b4a.from('workspace.sh content key id v1\0');
/** The most boxes one record may carry, and the longest box, in base64 characters. */
export const MAX_BOXES = 256;
const MAX_BOX_CHARS = 512;
const MAX_PATH_CHARS = 1024;

/** A key's id: a hash of the key under a fixed context, 32 hex characters. Names a key without revealing it. */
export function keyId(key: Uint8Array): string {
  return b4a.toString(sha256(b4a.concat([ID_CONTEXT, key])), 'hex').slice(0, 32);
}

/** One string per scope, for maps. */
export function scopeName(scope: KeyScope): string {
  return scope.kind === 'root' ? 'root' : scope.kind === 'group' ? `group:${scope.id}` : `${scope.kind}:${scope.path}`;
}

export const ROOT_SCOPE: KeyScope = { kind: 'root' };

function readScope(v: unknown): KeyScope | null {
  if (typeof v !== 'object' || v === null) return null;
  const s = v as Record<string, unknown>;
  if (s.kind === 'root') return ROOT_SCOPE;
  if ((s.kind === 'path' || s.kind === 'editors') && typeof s.path === 'string' && s.path.length > 0 && s.path.length <= MAX_PATH_CHARS) return { kind: s.kind, path: s.path };
  if (s.kind === 'group' && typeof s.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(s.id)) return { kind: 'group', id: s.id };
  return null;
}

/** A key reference as a record or header carries it, or null when it isn't one. */
export function readKeyRef(v: unknown): KeyRef | null {
  if (typeof v !== 'object' || v === null) return null;
  const r = v as Record<string, unknown>;
  const scope = readScope(r.scope);
  if (scope === null || !Number.isSafeInteger(r.epoch) || (r.epoch as number) < 0) return null;
  if (typeof r.id !== 'string' || !/^[0-9a-f]{32}$/.test(r.id)) return null;
  return { scope, epoch: r.epoch as number, id: r.id };
}

/** A device's DID, and one that decodes: what a record names is read before anything is sealed or checked with it. */
export function isDid(v: unknown): v is Did {
  if (typeof v !== 'string' || !v.startsWith('did:key:z') || v.length > 128) return false;
  try {
    return publicKeyFromDid(v as Did).length === 32;
  } catch {
    return false;
  }
}

/** The boxes a record carries, or null when any of them doesn't read as a box. */
export function readBoxes(v: unknown): KeyBox[] | null {
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_BOXES) return null;
  const out: KeyBox[] = [];
  for (const b of v) {
    if (typeof b !== 'object' || b === null) return null;
    const box = (b as Record<string, unknown>).box;
    if (typeof box !== 'string' || box.length === 0 || box.length > MAX_BOX_CHARS) return null;
    const to = (b as Record<string, unknown>).to;
    if (to !== undefined) {
      if (!isDid(to)) return null;
      out.push({ to, box });
      continue;
    }
    const under = readKeyRef((b as Record<string, unknown>).under);
    if (under === null) return null;
    out.push({ under, box });
  }
  return out;
}

/** A fresh content key. */
export function newContentKey(random: (n: number) => Uint8Array): Uint8Array {
  return random(KEY_BYTES);
}

/** A box for `key`, sealed to the device `to`. */
export function boxTo(key: Uint8Array, to: Did): KeyBox {
  return { to, box: b4a.toString(wrap(key, publicKeyFromDid(to)), 'base64') };
}

/** A box for `key`, sealed under `parent` (whose reference is `under`). */
export function boxUnder(key: Uint8Array, under: KeyRef, parent: Uint8Array): KeyBox {
  return { under, box: b4a.toString(seal(key, parent), 'base64') };
}

/** The keys one device holds: scope → epoch → id → key. */
export class Keyring {
  private readonly keys = new Map<string, Map<number, Map<string, Uint8Array>>>();
  private readonly byName = new Map<string, KeyScope>();
  private readonly ids = new Map<string, { key: Uint8Array; kind: KeyScope['kind'] }>();

  /** Every scope this device holds a key for. */
  scopes(): KeyScope[] {
    return [...this.byName.values()];
  }

  get size(): number {
    let n = 0;
    for (const epochs of this.keys.values()) for (const ids of epochs.values()) n += ids.size;
    return n;
  }

  has(ref: KeyRef): boolean {
    return this.get(ref) !== null;
  }

  get(ref: KeyRef): Uint8Array | null {
    return this.keys.get(scopeName(ref.scope))?.get(ref.epoch)?.get(ref.id) ?? null;
  }

  /** A key by its id alone, whichever scope it is held under: the id is a hash of the key, so it is that key and no other. */
  named(id: string): Uint8Array | null {
    return this.ids.get(id)?.key ?? null;
  }

  /** Whose key that is: a path's editors', a group's, or everyone's who reads there. */
  kindOf(id: string): KeyScope['kind'] | null {
    return this.ids.get(id)?.kind ?? null;
  }

  add(ref: KeyRef, key: Uint8Array): void {
    const name = scopeName(ref.scope);
    this.byName.set(name, ref.scope);
    const epochs = this.keys.get(name) ?? new Map<number, Map<string, Uint8Array>>();
    this.keys.set(name, epochs);
    const ids = epochs.get(ref.epoch) ?? new Map<string, Uint8Array>();
    epochs.set(ref.epoch, ids);
    ids.set(ref.id, key);
    this.ids.set(ref.id, { key, kind: ref.scope.kind });
  }

  /** Every key held for `scope`, the oldest epoch first. */
  all(scope: KeyScope): Array<{ ref: KeyRef; key: Uint8Array }> {
    const epochs = [...(this.keys.get(scopeName(scope)) ?? [])].sort(([a], [b]) => a - b);
    return epochs.flatMap(([epoch, ids]) => [...ids].map(([id, key]) => ({ ref: { scope, epoch, id }, key })));
  }

  /** The key new writes under `scope` use: the lowest id at the highest epoch held. Null when none is held. */
  current(scope: KeyScope): { ref: KeyRef; key: Uint8Array } | null {
    const epochs = this.keys.get(scopeName(scope));
    if (!epochs || epochs.size === 0) return null;
    const epoch = Math.max(...epochs.keys());
    const ids = epochs.get(epoch)!;
    const id = [...ids.keys()].sort()[0]!;
    return { ref: { scope, epoch, id }, key: ids.get(id)! };
  }
}

/**
 * The keys this device can open, from the system view's key records: boxes to
 * any of `selves` (this device, and the root when it holds the root key),
 * then boxes under keys already open, until nothing more opens. A box that
 * opens to a key whose id isn't the record's is ignored.
 */
export function openKeyring(records: readonly KeyRecord[], selves: ReadonlyArray<{ did: Did; secretKey: Uint8Array }>): Keyring {
  const ring = new Keyring();
  const tryOpen = (ref: KeyRef, sealed: Uint8Array, opener: (b: Uint8Array) => Uint8Array): boolean => {
    try {
      const key = opener(sealed);
      if (key.length !== KEY_BYTES || keyId(key) !== ref.id) return false;
      ring.add(ref, key);
      return true;
    } catch {
      return false;
    }
  };
  let pending = records.filter((r) => !ring.has(r));
  for (;;) {
    let opened = false;
    const left: KeyRecord[] = [];
    for (const r of pending) {
      if (ring.has(r)) continue;
      let got = false;
      for (const b of r.sealedBy) {
        if ('to' in b) {
          const self = selves.find((s) => s.did === b.to);
          if (self && tryOpen(r, b4a.from(b.box, 'base64'), (s) => unwrap(s, self.secretKey))) got = true;
        } else {
          const parent = ring.get(b.under);
          if (parent && tryOpen(r, b4a.from(b.box, 'base64'), (s) => open(s, parent))) got = true;
        }
        if (got) break;
      }
      if (got) opened = true;
      else left.push(r);
    }
    pending = left;
    if (!opened || pending.length === 0) return ring;
  }
}

// A sealed document block: SEALED, the header's length (4 bytes, big-endian),
// the header as JSON, then the entry sealed under the key the header names.
const SEALED = 0xb1;
const MAX_HEADER_BYTES = 16 * 1024;

/** A document entry sealed under `key`, with a header naming it. */
export function sealBlock(entry: Uint8Array, ref: KeyRef, key: Uint8Array, paths: readonly string[] = [], more: Record<string, unknown> = {}): Uint8Array {
  return block({ ...more, paths: [...paths], key: ref }, seal(entry, key));
}

/** A document entry sealed under a fresh key, boxed to each of `readers` alone. */
export function sealBlockTo(entry: Uint8Array, readers: readonly Did[], paths: readonly string[], random: (n: number) => Uint8Array, more: Record<string, unknown> = {}): Uint8Array {
  if (readers.length === 0 || readers.length > MAX_BOXES) throw new Error('an entry sealed to its readers needs between 1 and 256 of them');
  const key = random(KEY_BYTES);
  const sealedTo = readers.map((to) => ({ to, box: b4a.toString(wrap(key, publicKeyFromDid(to)), 'base64') }));
  return block({ ...more, paths: [...paths], key: { sealedTo } }, seal(entry, key));
}

function block(head: BlockHeader, body: Uint8Array): Uint8Array {
  const header = b4a.from(JSON.stringify(head));
  if (header.length > MAX_HEADER_BYTES) throw new Error('an entry names too many paths or values: write it as several');
  const out = new Uint8Array(5 + header.length + body.length);
  out[0] = SEALED;
  new DataView(out.buffer, out.byteOffset).setUint32(1, header.length);
  out.set(header, 5);
  out.set(body, 5 + header.length);
  return out;
}

/** A sealed block's header and sealed body, or null when the bytes aren't one. */
export function readBlock(bytes: Uint8Array): { header: BlockHeader; sealed: Uint8Array } | null {
  if (bytes.length < 5 || bytes[0] !== SEALED) return null;
  const length = new DataView(bytes.buffer, bytes.byteOffset).getUint32(1);
  if (length > MAX_HEADER_BYTES || 5 + length > bytes.length) return null;
  try {
    const header = JSON.parse(b4a.toString(bytes.subarray(5, 5 + length))) as Record<string, unknown>;
    if (typeof header !== 'object' || header === null) return null;
    const key = readKeyRef(header.key) ?? readSealedTo(header.key);
    if (key === null) return null;
    const paths = header.paths ?? [];
    if (!Array.isArray(paths) || paths.length > MAX_PATHS || !paths.every(isWorkspacePath)) return null;
    return { header: { ...header, paths: paths as string[], key }, sealed: bytes.subarray(5 + length) };
  } catch {
    return null;
  }
}

function readSealedTo(v: unknown): SealedTo | null {
  if (typeof v !== 'object' || v === null) return null;
  const boxes = readBoxes((v as Record<string, unknown>).sealedTo);
  if (boxes === null || boxes.some((b) => !('to' in b))) return null;
  return { sealedTo: boxes as SealedTo['sealedTo'] };
}

/**
 * A block's entry, opened with this device's keys (and, for one sealed to its
 * readers, `selves`' secret keys), or null when it holds no key for it or it
 * isn't a sealed block.
 */
export function openBlock(bytes: Uint8Array, ring: Keyring, selves: ReadonlyArray<{ did: Did; secretKey: Uint8Array }> = []): Uint8Array | null {
  const block = readBlock(bytes);
  if (block === null) return null;
  const ref = block.header.key;
  let key: Uint8Array | null = null;
  if (isSealedTo(ref)) {
    for (const b of ref.sealedTo) {
      const self = selves.find((s) => s.did === b.to);
      if (!self) continue;
      try {
        key = unwrap(b4a.from(b.box, 'base64'), self.secretKey);
        break;
      } catch {
        key = null;
      }
    }
  } else {
    // Or by its id alone: what was shared has moved, and its keys are held under where it is now.
    key = ring.get(ref) ?? ring.named(ref.id);
  }
  if (key === null) return null;
  try {
    return open(block.sealed, key);
  } catch {
    return null;
  }
}

/**
 * A log whose blocks are sealed under a content key on the way in and opened
 * on the way out (blob chunks, #186). A block this device holds no key for
 * throws on `get`, which a blob read reports as content it can't open.
 */
export function contentLog(log: Log, keys: { seal(block: Uint8Array): Promise<Uint8Array>; open(block: Uint8Array): Promise<Uint8Array | null> }): Log {
  return {
    get key(): LogKey {
      return log.key;
    },
    get writable(): boolean {
      return log.writable;
    },
    get length(): number {
      return log.length;
    },
    get unshared(): number | undefined {
      return log.unshared;
    },
    get contiguousLength(): number | undefined {
      return log.contiguousLength;
    },
    async append(block: Uint8Array): Promise<number> {
      return log.append(await keys.seal(block));
    },
    async get(index: number): Promise<Uint8Array> {
      const opened = await keys.open(await log.get(index));
      if (opened === null) throw new Error('this device holds no key for that content');
      return opened;
    },
    on(event: 'append', cb: () => void): () => void {
      return log.on(event, cb);
    },
    close(): Promise<void> {
      return log.close();
    },
    ...(log.keepDownloaded ? { keepDownloaded: (cb: () => void) => log.keepDownloaded!(cb) } : {}),
    ...(log.catchUp ? { catchUp: () => log.catchUp!() } : {}),
  };
}
