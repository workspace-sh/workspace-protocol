// The shapes of a file pass, apart from `files.ts` so the IPC protocol can name
// them without bringing the runtime and `fs` into an app's bundle or typecheck.

export interface TrackedFile {
  path: string;
  ref: { v: 1; id: string; size: number; chunks: number[]; contentType?: string; log?: string };
}

export interface SyncFilesInput {
  /** The files the log holds now. */
  live: TrackedFile[];
  /** Every content hash the log has held at each path. */
  seen: Record<string, string[]>;
  /** Extensions that are documents, and so not handled here. */
  textExtensions: string[];
  /**
   * The `.table`s in the folder kept as a single file, each with the absolute
   * path of the folder the app has it unpacked into, attachments and all. One
   * left out has its attachments let be: neither taken in, fetched nor deleted.
   */
  unpacked?: Record<string, string>;
  /**
   * The app takes files away itself, to a Trash say: one that was deleted (not
   * moved, or replaced) is left where it is, and given in `toDiscard`.
   */
  discards?: boolean;
}

export interface SyncFilesResult {
  /** New or changed files, stored as blobs, for the caller to record in the log. */
  added: TrackedFile[];
  /**
   * Files unchanged here whose stored copy no device online has, stored again
   * in this device's log, for the caller to record: only as long as the path
   * still holds this content, so it never undoes an edit, a move or a deletion.
   */
  storedAgain: TrackedFile[];
  /** When a file here is waiting for its stored copy to arrive: run another pass after this long, as nothing else will say. */
  againInMs?: number;
  /** Files moved on this device, found by their content, for the caller to record as moves. */
  moved: Array<{ from: string; to: string }>;
  /** Files deleted on this device, for the caller to record as deletions. */
  deleted: string[];
  fetched: number;
  removed: number;
  /** Files the log holds that couldn't be fetched yet: no peer has them right now. */
  pending: number;
  /** Files too large to share. */
  tooLarge: string[];
  /** Single-file `.table`s found with no folder given in `unpacked`: unpack each and run another pass. */
  packedTables: string[];
  /** Single-file `.table`s whose unpacked folder this pass wrote in or removed from: pack each again. */
  changedTables: string[];
  /** With `discards`: files the log has deleted that are still here, for the app to take away. Each pass gives those still there. */
  toDiscard?: string[];
}
