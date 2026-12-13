// The share protocol on the wire: one Protomux channel on the end-to-end
// encrypted connection, carrying one kind of message, a frame of a JSON header
// and optional bytes.
//
//   guest  → sharer   { t: 'hello', id }            + the grant
//   sharer → guest    { t: 'ready', access, expiresAt }   + the member's own chain
//   guest  → sharer   { t: 'req', n, op, ...args }   + bytes for a write
//   sharer → guest    { t: 'res', n, error?, result? } + bytes for a read
//   sharer → guest    { t: 'changed', path }
//   sharer → guest    { t: 'moved', from, to }      what was shared moved there
//   sharer → guest    { t: 'closed', reason }        then the connection ends
//
// The relay limits a frame to 1 MiB, so reads and writes move in pieces of
// CHUNK bytes at most.

import b4a from 'b4a';

export const SHARE_PROTOCOL = 'workspace-share/v1';

/** The most bytes one read answer or write piece carries. */
export const CHUNK = 256 * 1024;

/** The largest file a guest may write. */
export const MAX_WRITE_BYTES = 64 * 1024 * 1024;

/** Why a share ended, as the web client's FilesHost names it. */
export type ClosedReason = 'offline' | 'expired' | 'revoked';

export type Access = 'view' | 'edit';

export interface Header {
  t: string;
  [k: string]: unknown;
}

export function frame(header: Header, data?: Uint8Array | null): Uint8Array {
  const json = b4a.from(JSON.stringify(header), 'utf8');
  const out = b4a.alloc(4 + json.length + (data?.length ?? 0));
  new DataView(out.buffer, out.byteOffset, 4).setUint32(0, json.length);
  out.set(json, 4);
  if (data) out.set(data, 4 + json.length);
  return out;
}

export function unframe(bytes: Uint8Array): { header: Header; data: Uint8Array } {
  if (bytes.length < 4) throw new Error('short share frame');
  const length = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
  if (4 + length > bytes.length) throw new Error('short share frame');
  const header = JSON.parse(b4a.toString(bytes.subarray(4, 4 + length), 'utf8')) as Header;
  if (typeof header !== 'object' || header === null || typeof header.t !== 'string') throw new Error('bad share frame');
  return { header, data: bytes.subarray(4 + length) };
}
