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
}
