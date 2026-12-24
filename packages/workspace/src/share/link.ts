// A share link: everything a browser needs to reach a share, in the part of
// a URL that never leaves it (the fragment, `#share=…`).
//
// It carries as little as it can (workspace-protocol#197): the relay to meet
// at, the link's own public key (workspace-protocol#213), the guest's own key
// seed, and the share's id, in binary, written in z-base-32 as an invite's
// seed is: 133 characters. Whoever holds the
// link is the guest, so it is as secret as the access it gives. What the
// share covers, its access and expiry, and the grant the sharing device
// signed for the guest, come over the relay connection once it is up: the
// device serving it sends them to the guest's key, which the connection
// proves. Where members wait for the guest (`meet`) is derived from the link's key.

import b4a from 'b4a';

import { sha256 } from '@workspace.sh/p2p-runtime/hash';

import type { Access } from './wire.ts';

export interface ShareLink {
  /** The relay both sides meet at, e.g. wss://relay.example */
  relay: string;
  /**
   * The link's own public key: 32 bytes, made for this one link. Its secret half is held by the members who
   * may serve it, so the handshake proves whoever answers is one, and turning the link off at the relay is final.
   */
  hostKey: Uint8Array;
  /** The guest's key seed: 32 bytes. */
  guestSeed: Uint8Array;
  /** The share's id: 32 hex characters. */
  id: string;
  /** Where any member serving the link waits at the relay for its guest (workspace#1088): a hosted meeting of `hostKey`. */
  meet: Uint8Array;
  /** The guest's grant (a UCAN container, ./grant.ts): sent over the connection, absent until then. */
  grant?: Uint8Array;
  /** What the share covers, its access and when it stops working (ms since epoch, or null): sent with the grant. */
  paths?: string[];
  access?: Access;
  expiresAt?: number | null;
}

/**
 * A form link (docs/network/live-share.md, "Forms"): the same, with no
 * sharing device, since any member serves it. It opens for anybody, so it
 * says nothing of the workspace behind it (workspace-protocol#213): no root
 * key, from which the workspace's network topic follows, and no member's key.
 */
export interface FormLink {
  relay: string;
  /**
   * The link's own public key: 32 bytes, made for this one link. Its secret
   * half is in the workspace's record, which only members read. It is the
   * root of the link's grant, the key a member serving the link connects
   * with (so the handshake itself proves it holds the link), and what the
   * relay asks a member to sign with before letting it wait for visitors.
   */
  host: Uint8Array;
  /** The link's key seed: 32 bytes. Everybody holding the link has it. */
  guestSeed: Uint8Array;
  /** The share's id. */
  id: string;
  /** Where members serving it wait at the relay: derived from the seed. */
  meet: Uint8Array;
  /** A UCAN container: the member's chain, and what the link's key may do (./form-grant.ts). Sent over the connection. */
  grant?: Uint8Array;
  /** When the link stops working, in milliseconds since epoch, or null for never. Sent with the grant. */
  expiresAt?: number | null;
}

export class ShareLinkError extends Error {}

/** A link to files made before links had keys of their own: nothing serves it now. */
export class EarlierLinkError extends ShareLinkError {
  constructor() {
    super('This link no longer works. Ask whoever sent it for a new one.');
  }
}

/** z-base-32, Zooko's alphabet, as an invite is written: no 0, no l, no v, no 2. */
const ZBASE32 = 'ybndrfg8ejkmcpqxot1uwisza345h769';
const VERSION = 2;
/** A link to files that named the sharing device instead of a key of its own: no longer read. */
const EARLIER_FILES = 0;
const FILES = 3;
/** A form link names its own key (2); one that named the workspace's root (1) is no longer read. */
const FORM = 2;
/** Relays every app knows, by number: a link to one of them names its number, not its address. */
export const KNOWN_RELAYS: readonly string[] = ['wss://relay.workspace-sh.workers.dev'];

function zbase32(bytes: Uint8Array): string {
  let out = '';
  let value = 0;
  let bits = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ZBASE32[(value >>> bits) & 31];
    }
  }
  if (bits > 0) out += ZBASE32[(value << (5 - bits)) & 31];
  return out;
}

function fromZbase32(text: string): Uint8Array {
  const out = new Uint8Array(Math.floor((text.length * 5) / 8));
  let value = 0;
  let bits = 0;
  let at = 0;
  for (const ch of text) {
    const i = ZBASE32.indexOf(ch);
    if (i < 0) throw new ShareLinkError('this is not a share link');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out[at++] = (value >>> bits) & 0xff;
    }
  }
  return out;
}

/** What a hosted meeting's key is made from: the relay's `HOST_MEET_CONTEXT`. */
const HOST_MEET_CONTEXT = 'workspace form host\0';

/**
 * Where members serving a link wait for whoever opens it: a hosted meeting (relay `/v1/host`, `/v1/visit`), its
 * key committed to the link's key, so only a device holding that key's secret half can wait there.
 */
export function formMeetOf(host: Uint8Array): Uint8Array {
  return sha256(b4a.concat([b4a.from(HOST_MEET_CONTEXT), host]));
}

/** `key`: the link's own. */
function encode(kind: number, relay: string, key: Uint8Array, guestSeed: Uint8Array, id: string): string {
  if (guestSeed.length !== 32 || key.length !== 32) throw new ShareLinkError('a link’s keys are 32 bytes');
  if (!/^[0-9a-f]{32}$/.test(id)) throw new ShareLinkError('a share’s id is 32 hex characters');
  const known = KNOWN_RELAYS.indexOf(relay);
  const address = known === -1 ? b4a.from(relay, 'utf8') : null;
  if (address !== null && address.length > 255) throw new ShareLinkError('a relay’s address is too long for a link');
  const relayPart = address === null ? [known + 1] : [0, address.length, ...address];
  return zbase32(new Uint8Array([VERSION, kind, ...relayPart, ...key, ...guestSeed, ...b4a.from(id, 'hex')]));
}

/** The value after `#share=` or `#form=` (the address the apps give a form): from a whole URL, a fragment holding one, or the value itself. */
function valueOf(text: string): string {
  let value = text.trim();
  const hash = value.indexOf('#');
  if (hash !== -1) value = value.slice(hash + 1);
  const found = value.split('&').find((part) => /^(share|form)=/.test(part));
  return found ? found.slice(found.indexOf('=') + 1) : value;
}

function decode(text: string): { kind: number; relay: string; key: Uint8Array; guestSeed: Uint8Array; id: string } {
  const value = valueOf(text);
  const bytes = fromZbase32(value);
  // One spelling: a character added, dropped or changed is not the same link.
  if (zbase32(bytes) !== value) throw new ShareLinkError('this is not a share link');
  if (bytes.length < 3 || bytes[0] !== VERSION || (bytes[1] !== FILES && bytes[1] !== FORM && bytes[1] !== EARLIER_FILES)) throw new ShareLinkError('this is not a share link');
  const kind = bytes[1]!;
  let at = 2;
  let relay: string;
  if (bytes[at] === 0) {
    const length = bytes[at + 1] ?? 0;
    relay = b4a.toString(bytes.subarray(at + 2, at + 2 + length), 'utf8');
    at += 2 + length;
  } else {
    const known = KNOWN_RELAYS[bytes[at]! - 1];
    if (known === undefined) throw new ShareLinkError("the link's relay is not one this app knows");
    relay = known;
    at += 1;
  }
  if (!/^wss?:\/\//.test(relay)) throw new ShareLinkError("the link's relay is not readable");
  const key = bytes.slice(at, at + 32);
  at += 32;
  const guestSeed = bytes.slice(at, at + 32);
  at += 32;
  const id = b4a.toString(bytes.subarray(at, at + 16), 'hex');
  at += 16;
  // Exactly the bytes a link holds: none short, none over, and one spelling.
  if (key.length !== 32 || guestSeed.length !== 32 || id.length !== 32 || at !== bytes.length) throw new ShareLinkError('this is not a share link');
  return { kind, relay, key, guestSeed, id };
}

/** The value that follows `#share=`. */
export function encodeShareLink(link: Pick<ShareLink, 'relay' | 'hostKey' | 'guestSeed' | 'id'>): string {
  return encode(FILES, link.relay, link.hostKey, link.guestSeed, link.id);
}

/** A whole URL for a share, on the web client at `base`. */
export function shareUrl(base: string, link: ShareLink | FormLink): string {
  return `${base.replace(/#.*$/, '')}#share=${'hostKey' in link ? encodeShareLink(link) : encodeFormLink(link)}`;
}

/** The value that follows `#share=`, for a form. */
export function encodeFormLink(link: Pick<FormLink, 'relay' | 'host' | 'guestSeed' | 'id'>): string {
  return encode(FORM, link.relay, link.host, link.guestSeed, link.id);
}

/** Whether a link opens a form (`openForm`) rather than files (`connect`). False for anything that isn't a link. */
export function isFormLink(text: string): boolean {
  try {
    return decode(text).kind === FORM;
  } catch {
    return false;
  }
}

/** Read a form link: the value after `#form=` or `#share=`, or a fragment or whole URL holding one. */
export function decodeFormLink(text: string): FormLink {
  const link = decode(text);
  if (link.kind !== FORM) throw new ShareLinkError('this link does not open a form');
  return { relay: link.relay, host: link.key, guestSeed: link.guestSeed, id: link.id, meet: formMeetOf(link.key) };
}

/**
 * Read a share link: the value after `#share=`, or a fragment or whole URL
 * holding one.
 */
export function decodeShareLink(text: string): ShareLink {
  const link = decode(text);
  if (link.kind === EARLIER_FILES) throw new EarlierLinkError();
  if (link.kind !== FILES) throw new ShareLinkError('this link opens a form, not files');
  return { relay: link.relay, hostKey: link.key, guestSeed: link.guestSeed, id: link.id, meet: formMeetOf(link.key) };
}
