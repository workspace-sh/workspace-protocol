// A share link: everything a browser needs to reach a share, in the part of
// a URL that never leaves it (the fragment, `#share=…`).
//
// It carries the relay to meet at, the sharing device's public key, the
// guest's own key seed, and the grant the sharing device signed for that
// guest. Whoever holds the link is the guest, so it is as secret as the
// access it gives. What the share covers, its access and expiry ride along
// for the page to show; the sharing device goes by its own record and the
// grant, never by these.

import b4a from 'b4a';

import type { Access } from './wire.ts';

export interface ShareLink {
  /** The relay both sides meet at, e.g. wss://relay.example */
  relay: string;
  /** The sharing device's public key. */
  sharer: Uint8Array;
  /** The guest's key seed: 32 bytes. */
  guestSeed: Uint8Array;
  /** The guest's grant: a UCAN container, the member's chain and the guest's delegations (./grant.ts). */
  grant: Uint8Array;
  /** The share's id. */
  id: string;
  /** What the share covers, for the page to show. */
  paths: string[];
  access: Access;
  /** When the link stops working, in milliseconds since epoch, or null for never. */
  expiresAt: number | null;
  /**
   * Where any member serving the link waits at the relay for its guest
   * (workspace#1088): 32 bytes, as secret as the link, and kept in the
   * workspace's record of the share so every member knows it. Absent, the
   * guest meets the sharing device alone.
   */
  meet?: Uint8Array;
}

export class ShareLinkError extends Error {}

const b64url = (bytes: Uint8Array) =>
  b4a.toString(bytes, 'base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (text: unknown, name: string): Uint8Array => {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) throw new ShareLinkError(`the link's ${name} is not readable`);
  return new Uint8Array(b4a.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
};

/** The value that follows `#share=`. */
export function encodeShareLink(link: ShareLink): string {
  const body = {
    v: 1,
    r: link.relay,
    s: b64url(link.sharer),
    g: b64url(link.guestSeed),
    t: b64url(link.grant),
    i: link.id,
    p: link.paths,
    a: link.access,
    e: link.expiresAt,
    ...(link.meet ? { m: b64url(link.meet) } : {}),
  };
  return b64url(b4a.from(JSON.stringify(body), 'utf8'));
}

/** A whole URL for a share, on the web client at `base`. */
export function shareUrl(base: string, link: ShareLink | FormLink): string {
  return `${base.replace(/#.*$/, '')}#share=${'paths' in link ? encodeShareLink(link) : encodeFormLink(link)}`;
}

/**
 * A form link (docs/network/live-share.md, "Forms"): the same value, with
 * access `form`. It opens for anybody, so it doesn't say what the form is in,
 * or which device made it.
 */
export interface FormLink {
  relay: string;
  /** The link's key seed: 32 bytes. Everybody holding the link has it. */
  guestSeed: Uint8Array;
  /** A UCAN container: the member's chain, and what the link's key may do (./form-grant.ts). */
  grant: Uint8Array;
  /** The share's id. */
  id: string;
  /** When the link stops working, in milliseconds since epoch, or null for never. */
  expiresAt: number | null;
  /** Where members serving it wait at the relay: 32 bytes. */
  meet: Uint8Array;
}

/** The value that follows `#share=`, for a form. */
export function encodeFormLink(link: FormLink): string {
  const body = { v: 1, r: link.relay, g: b64url(link.guestSeed), t: b64url(link.grant), i: link.id, a: 'form', e: link.expiresAt, m: b64url(link.meet) };
  return b64url(b4a.from(JSON.stringify(body), 'utf8'));
}

/** The JSON a link carries: the value after `#share=`, or a fragment or whole URL holding one. */
function bodyOf(text: string): Record<string, unknown> {
  let value = text.trim();
  const hash = value.indexOf('#');
  if (hash !== -1) value = value.slice(hash + 1);
  const found = value.split('&').find((part) => part.startsWith('share='));
  if (found) value = found.slice('share='.length);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(b4a.toString(fromB64url(value, 'body'), 'utf8')) as Record<string, unknown>;
  } catch {
    throw new ShareLinkError('this is not a share link');
  }
  if (typeof body !== 'object' || body === null || body.v !== 1) throw new ShareLinkError('this is not a share link');
  return body;
}

/** Whether a link opens a form (`openForm`) rather than files (`connect`). False for anything that isn't a link. */
export function isFormLink(text: string): boolean {
  try {
    return bodyOf(text).a === 'form';
  } catch {
    return false;
  }
}

/** Read a form link: the value after `#share=`, or a fragment or whole URL holding one. */
export function decodeFormLink(text: string): FormLink {
  const body = bodyOf(text);
  if (body.a !== 'form') throw new ShareLinkError('this link does not open a form');
  if (typeof body.r !== 'string' || !/^wss?:\/\//.test(body.r)) throw new ShareLinkError("the link's relay is not readable");
  const guestSeed = fromB64url(body.g, 'key');
  const meet = fromB64url(body.m, 'meeting key');
  if (guestSeed.length !== 32 || meet.length !== 32) throw new ShareLinkError("the link's keys are not readable");
  if (typeof body.i !== 'string' || body.i === '') throw new ShareLinkError("the link's share is not readable");
  if (body.e !== null && typeof body.e !== 'number') throw new ShareLinkError("the link's expiry is not readable");
  return { relay: body.r, guestSeed, grant: fromB64url(body.t, 'grant'), id: body.i, expiresAt: body.e, meet };
}

/**
 * Read a share link: the value after `#share=`, or a fragment or whole URL
 * holding one.
 */
export function decodeShareLink(text: string): ShareLink {
  const body = bodyOf(text);
  if (body.a === 'form') throw new ShareLinkError('this link opens a form, not files');
  const relay = body.r;
  if (typeof relay !== 'string' || !/^wss?:\/\//.test(relay)) throw new ShareLinkError("the link's relay is not readable");
  const sharer = fromB64url(body.s, 'sharer');
  const guestSeed = fromB64url(body.g, 'guest key');
  if (sharer.length !== 32 || guestSeed.length !== 32) throw new ShareLinkError("the link's keys are not readable");
  const grant = fromB64url(body.t, 'grant');
  const id = body.i;
  if (typeof id !== 'string' || id === '') throw new ShareLinkError("the link's share is not readable");
  const paths = body.p;
  if (!Array.isArray(paths) || !paths.every((p) => typeof p === 'string')) throw new ShareLinkError("the link's paths are not readable");
  const access = body.a;
  if (access !== 'view' && access !== 'edit') throw new ShareLinkError("the link's access is not readable");
  const expiresAt = body.e;
  if (expiresAt !== null && typeof expiresAt !== 'number') throw new ShareLinkError("the link's expiry is not readable");
  const meet = body.m === undefined ? undefined : fromB64url(body.m, 'meeting key');
  if (meet !== undefined && meet.length !== 32) throw new ShareLinkError("the link's meeting key is not readable");
  return { relay, sharer, guestSeed, grant, id, paths: paths as string[], access, expiresAt, ...(meet ? { meet } : {}) };
}
