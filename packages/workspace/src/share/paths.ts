// Which paths a share covers, and the one shape a path may take on the wire.
//
// Paths are `/`-separated and relative to the folder being shared, with ""
// for the folder itself. A path from a guest is never trusted: anything that
// could climb out of the folder (`..`, an absolute path, a backslash) is
// refused before it reaches a file system, and so is anything inside a
// workspace's own `.workspace` folder, which holds its keys, whatever a share
// covers.

export class SharePathError extends Error {}

/** The folder a workspace keeps its own state in; never shared. */
const PRIVATE = '.workspace';

/** A path as a share reads it, or a SharePathError. */
export function cleanPath(path: string): string {
  if (typeof path !== 'string') throw new SharePathError('a path must be text');
  const trimmed = path.replace(/^\/+|\/+$/g, '');
  if (trimmed === '') return '';
  if (/[\\\0]/.test(trimmed)) throw new SharePathError(`not a shared path: ${path}`);
  const parts = trimmed.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') throw new SharePathError(`not a shared path: ${path}`);
    if (part.toLowerCase() === PRIVATE) throw new SharePathError(`not a shared path: ${path}`);
  }
  return parts.join('/');
}

/** The paths one share covers: each one, and everything under it. */
export class ShareScope {
  readonly paths: readonly string[];

  constructor(paths: readonly string[]) {
    if (paths.length === 0) throw new SharePathError('a share covers at least one path');
    const cleaned = paths.map(cleanPath);
    // A whole workspace is never shared by link: a link names files and folders in it.
    if (cleaned.includes('')) throw new SharePathError('a whole workspace is not shared by link');
    this.paths = [...new Set(cleaned)];
  }

  /** Whether `path` is one the share covers, or under one. */
  covers(path: string): boolean {
    return this.paths.some((p) => path === p || path.startsWith(`${p}/`));
  }

  /**
   * The scope once what is at `from` has moved to `to` on the sharing device:
   * a path that is `from`, or under it, follows it there. Null when the share
   * covers nothing that moved.
   */
  moved(from: string, to: string): ShareScope | null {
    const a = cleanPath(from);
    const b = cleanPath(to);
    if (a === '' || a === b) return null;
    let changed = false;
    const next = this.paths.map((p) => {
      if (p === a) return ((changed = true), b);
      if (p.startsWith(`${a}/`)) return ((changed = true), `${b}${p.slice(a.length)}`);
      return p;
    });
    return changed ? new ShareScope(next) : null;
  }

  /** Whether `path` is one of the paths the share was made with. */
  isShared(path: string): boolean {
    return this.paths.includes(path);
  }

  /**
   * For a folder above what is shared, the names inside it that lead to a
   * shared path, each with whether it goes on past that name. Empty for a
   * folder that leads to nothing shared.
   */
  leadsTo(folder: string): { name: string; beyond: boolean }[] {
    const prefix = folder === '' ? '' : `${folder}/`;
    const found = new Map<string, boolean>();
    for (const p of this.paths) {
      if (p === '' || !p.startsWith(prefix) || p === folder) continue;
      const rest = p.slice(prefix.length);
      const slash = rest.indexOf('/');
      const name = slash === -1 ? rest : rest.slice(0, slash);
      found.set(name, (found.get(name) ?? false) || slash !== -1);
    }
    return [...found].map(([name, beyond]) => ({ name, beyond }));
  }
}

/** Whether a name is the workspace's own folder, which a listing leaves out. */
export function isPrivateName(name: string): boolean {
  return name.toLowerCase() === PRIVATE;
}
