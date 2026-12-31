// What an admin's device keeps of its own beside the log: the invites it made
// or answered, how each member got in, and who let this device in. Each is a
// small file, written whole every time it changes.
//
// Some of it has to be on the disk before anything follows from it: a link
// whose invite this device could forget would be refused as expired, and a use
// it could forget would be there to spend again. So a change can be waited for
// (`saved`), and a workspace closes only once all of them are.

import { writeWhole } from '@workspace.sh/p2p-runtime/whole-file';

/** How a record is written. Tests stand in for it, to be slow or to fail. */
export const disk = {
  write: (path: string, text: string): Promise<void> => writeWhole(path, text, { folder: true }),
};

/** One of those files. */
export class AdminRecord {
  private readonly path: string | null;
  private readonly now: () => unknown;
  private readonly what: string;
  private changes = false;
  private writing: Promise<void> | null = null;

  /**
   * @param path where it is, or null for a workspace with no storage of its own, which keeps none.
   * @param now what it holds, as JSON.
   * @param what it is, for saying that it couldn't be written.
   */
  constructor(path: string | null, now: () => unknown, what: string) {
    this.path = path;
    this.now = now;
    this.what = what;
  }

  /** What it holds has changed: it's written, and said where it can't be. */
  changed(): void {
    this.changes = true;
    this.saved().catch((error: unknown) => {
      // eslint-disable-next-line no-console
      console.warn(`[workspace] could not write ${this.what}: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /** Resolves once everything it holds now is on the disk. Rejects where it can't be; asked again, it is tried again. */
  saved(): Promise<void> {
    if (this.path === null) return Promise.resolve();
    if (!this.changes && this.writing === null) return Promise.resolve();
    return (this.writing ??= this.write(this.path));
  }

  private async write(path: string): Promise<void> {
    await null;
    try {
      // Again where it changed meanwhile: whoever waits then waits for that too.
      while (this.changes) {
        this.changes = false;
        try {
          await disk.write(path, JSON.stringify(this.now()));
        } catch (error) {
          this.changes = true;
          throw error;
        }
      }
    } finally {
      // With the last look at `changes`: one made after it starts a write of its own.
      this.writing = null;
    }
  }
}
