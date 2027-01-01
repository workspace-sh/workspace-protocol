// Line-delimited JSON framing.
//
// Both sides write `JSON.stringify(msg) + "\n"` and read by accumulating
// chunks until a "\n" is seen. Simple, language-agnostic, easy to debug
// (you can `cat` the stream to see traffic).
//
// We deliberately do not pick netstring / length-prefixed framing. Newline-
// delimited JSON works fine for our message sizes (<<1 MB) and lets us tail
// the wire visually during development. If a single message ever exceeds
// the OS stdio pipe buffer (typically 64KB on macOS) it'll still work —
// child_process / NSTask handle that for us.
//
// Every reader of the stream is a `LineDecoder` given the bytes as they came.
// Never turn a chunk into text first: a read can end in the middle of a
// character, and each half by itself is not one.

import b4a from 'b4a';

export function encode(msg: unknown): string {
  return JSON.stringify(msg) + '\n';
}

const NEWLINE = 10;

export class LineDecoder {
  /** The line so far, in the pieces it came in: joined once, and read as text, when its end arrives. */
  private held: Uint8Array[] = [];

  /** Feed a chunk; emit zero or more complete messages. Text is taken from a caller that has whole lines. */
  feed(chunk: Uint8Array | string): unknown[] {
    const bytes: Uint8Array = typeof chunk === 'string' ? b4a.from(chunk, 'utf8') : chunk;
    const out: unknown[] = [];
    let from = 0;
    let end: number;
    while ((end = bytes.indexOf(NEWLINE, from)) >= 0) {
      this.held.push(bytes.subarray(from, end));
      from = end + 1;
      const line = b4a.toString(this.held.length === 1 ? this.held[0]! : b4a.concat(this.held), 'utf8').trim();
      this.held = [];
      if (!line) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        // Skip malformed lines but say so. In practice this only happens if
        // the child crashed mid-write or the channel got mixed with non-JSON
        // (e.g. a stray console.log on stdout instead of stderr). Not what it
        // said: that can be someone's document.
        // eslint-disable-next-line no-console
        console.error(`[ipc/framing] dropped a malformed line of ${line.length} characters`);
      }
    }
    if (from < bytes.length) this.held.push(bytes.subarray(from));
    return out;
  }
}
