// Access requests — what a device with no grant says to an admin, and the
// six-digit code the two people compare (workspace-p2p-spike
// docs/permissions/join-by-link.md § Requesting access).
//
// The exchange, over `workspace/request@1` on a connection that has NOT passed
// the gate:
//
//   ask     joiner → admin   a display name, and a commitment to a nonce
//   nonce   admin  → joiner  the admin's own nonce
//   reveal  joiner → admin   the nonce it committed to
//   grant   admin  → joiner  a sealed envelope, once a person accepts
//
// Both screens then show `joinCode(...)` and the two people compare it over a
// channel they already share — email, SMS, a phone call. Neither device claims
// to know who the other is; the people do that, outside the app.
//
// WHY COMMIT-THEN-REVEAL. A six-digit code is 20 bits. Without the commitment,
// someone between the two devices could try keys until the codes on both sides
// matched — about a million tries, which is seconds. With it, each side's
// nonce is fixed before it sees the other's, so there is nothing to grind.
// Bluetooth numeric comparison and ZRTP make short codes safe the same way.
//
// Digits rather than emoji: Matrix is deprecating emoji verification
// (MSC4405), and digits read aloud in any language.
//
// b4a rather than Buffer or TextEncoder: this file runs in the Bare worklet on
// iOS and Android (#243).

import b4a from 'b4a';

import { publicKeyFromDid, sha256, type Did } from '@workspace.sh/p2p-runtime';

import type { Envelope } from './index.ts';

const VERSION = 1;
const NONCE_BYTES = 32;
const COMMITMENT_BYTES = 32;

/** The longest display name a request carries. Longer is refused, not truncated. */
export const MAX_REQUEST_NAME = 64;

/** How many digits both screens show. 20 bits, which is why the commitment exists. */
export const JOIN_CODE_DIGITS = 6;

/** What a device with no grant sends first. */
export interface AskMessage {
  kind: 'ask';
  /** What the asking person calls this device. Never trusted, only shown. */
  name: string;
  /** SHA-256 of the joiner's nonce, so its nonce is fixed before it sees the admin's. */
  commitment: Uint8Array;
}

/** The admin's nonce, sent as soon as a request is accepted into the inbox. */
export interface NonceMessage {
  kind: 'nonce';
  nonce: Uint8Array;
}

/** The joiner's nonce, which must match the commitment it sent. */
export interface RevealMessage {
  kind: 'reveal';
  nonce: Uint8Array;
}

/** The sealed envelope, sent only when a person accepts. */
export interface GrantMessage {
  kind: 'grant';
  ucan: Uint8Array;
  wrappedKey: Uint8Array;
}

/**
 * A bearer invite, from a device holding an invite link.
 *
 * The other way in, and deliberately the short one: where `ask` starts a
 * conversation for two people to finish, a claim carries its own authority and
 * is answered by `grant` or by nothing. No nonces and no code, because there
 * is no person on the other end to compare one with — that is the whole
 * difference between being invited and asking.
 *
 * The name is recorded rather than compared. It is the only thing the admin's
 * device learns about who walked in, and like `ask`'s it is the sender's own
 * words and never an identity.
 */
export interface ClaimMessage {
  kind: 'claim';
  /** What the joining person calls this device. Never trusted, only recorded. */
  name: string;
  /**
   * The claim: a `/workspace/manage/members/invite` invocation in a UCAN container,
   * signed with the invite's key, naming the claiming device, with the chain
   * from the link as its proofs.
   */
  invitation: Uint8Array;
}

/** Why a claim was not admitted. The four `no`s an invite store can give. */
export type ClaimRefusal = 'unknown' | 'expired' | 'used' | 'revoked';

const REFUSALS = ['unknown', 'expired', 'used', 'revoked'] as const;

/**
 * A claim refused, and which kind of no it is.
 *
 * The one place this exchange says why. A declined ACCESS REQUEST is told
 * nothing — the asker is a stranger and a request grants nothing — but the
 * holder of an invite is usually the person who was meant to have it, and
 * "already used, ask for a new one" is the difference between asking again
 * and deciding the app is broken. It concedes only that a secret they already
 * hold was once real.
 */
export interface RefuseMessage {
  kind: 'refuse';
  reason: ClaimRefusal;
}

/**
 * A joiner holding an invite's seed alone asks for the invite's chain, to
 * claim with (workspace-protocol#197): the invite key's public half, and its
 * signature over `chainAskMessage` naming the joining device, which the
 * Noise connection has proved.
 */
export interface ChainAskMessage {
  kind: 'chain-ask';
  key: Uint8Array;
  signature: Uint8Array;
}

/** The invite's chain, a UCAN container, for a joiner that proved it holds the invite's key. */
export interface ChainMessage {
  kind: 'chain';
  chain: Uint8Array;
}

export type RequestMessage =
  | AskMessage
  | NonceMessage
  | RevealMessage
  | GrantMessage
  | ClaimMessage
  | RefuseMessage
  | ChainAskMessage
  | ChainMessage;

// Appended, never reordered: the index IS the wire tag, so moving one renames
// every message a peer on an older build sends.
const KINDS = ['ask', 'nonce', 'reveal', 'grant', 'claim', 'refuse', 'chain-ask', 'chain'] as const;

/** The bytes of one request message. */
export function encodeRequestMessage(message: RequestMessage): Uint8Array {
  switch (message.kind) {
    case 'ask': {
      const name = b4a.from(message.name);
      if (message.name.length > MAX_REQUEST_NAME) {
        throw new Error(`a request name is at most ${MAX_REQUEST_NAME} characters`);
      }
      if (message.commitment.length !== COMMITMENT_BYTES) {
        throw new Error('a commitment is 32 bytes');
      }
      const out = b4a.alloc(2 + COMMITMENT_BYTES + 2 + name.length);
      out[0] = VERSION;
      out[1] = KINDS.indexOf('ask');
      out.set(message.commitment, 2);
      writeBytes(out, 2 + COMMITMENT_BYTES, name);
      return out;
    }
    case 'nonce':
    case 'reveal': {
      if (message.nonce.length !== NONCE_BYTES) throw new Error('a nonce is 32 bytes');
      const out = b4a.alloc(2 + NONCE_BYTES);
      out[0] = VERSION;
      out[1] = KINDS.indexOf(message.kind);
      out.set(message.nonce, 2);
      return out;
    }
    case 'grant': {
      if (message.ucan.length > 0xffff || message.wrappedKey.length > 0xffff) {
        throw new Error('envelope too large for a request message');
      }
      const out = b4a.alloc(2 + 2 + message.ucan.length + 2 + message.wrappedKey.length);
      out[0] = VERSION;
      out[1] = KINDS.indexOf('grant');
      const at = writeBytes(out, 2, message.ucan);
      writeBytes(out, at, message.wrappedKey);
      return out;
    }
    case 'refuse': {
      const reason = REFUSALS.indexOf(message.reason);
      if (reason === -1) throw new Error(`not a refusal this version sends: ${message.reason}`);
      const out = b4a.alloc(3);
      out[0] = VERSION;
      out[1] = KINDS.indexOf('refuse');
      out[2] = reason;
      return out;
    }
    case 'claim': {
      const name = b4a.from(message.name);
      if (message.name.length > MAX_REQUEST_NAME) {
        throw new Error(`a request name is at most ${MAX_REQUEST_NAME} characters`);
      }
      if (message.invitation.length === 0 || message.invitation.length > 0xffff) {
        throw new Error('a claim carries one invitation, under 64 KiB');
      }
      const out = b4a.alloc(2 + 2 + message.invitation.length + 2 + name.length);
      out[0] = VERSION;
      out[1] = KINDS.indexOf('claim');
      const at = writeBytes(out, 2, message.invitation);
      writeBytes(out, at, name);
      return out;
    }
    case 'chain-ask': {
      if (message.key.length !== 32 || message.signature.length !== 64) throw new Error('a chain ask is a 32-byte key and a 64-byte signature');
      const out = b4a.alloc(2 + 32 + 64);
      out[0] = VERSION;
      out[1] = KINDS.indexOf('chain-ask');
      out.set(message.key, 2);
      out.set(message.signature, 34);
      return out;
    }
    case 'chain': {
      if (message.chain.length === 0 || message.chain.length > 0xffff) throw new Error('a chain message carries one chain, under 64 KiB');
      const out = b4a.alloc(2 + 2 + message.chain.length);
      out[0] = VERSION;
      out[1] = KINDS.indexOf('chain');
      writeBytes(out, 2, message.chain);
      return out;
    }
  }
}

/**
 * The message `bytes` carries.
 *
 * Everything here arrives from a device that has passed no gate, so every
 * length and every field is checked before it is believed.
 */
export function decodeRequestMessage(bytes: Uint8Array): RequestMessage {
  if (bytes.length < 2 || bytes[0] !== VERSION) throw new Error('not a request message this version reads');
  const kind = KINDS[bytes[1]!];
  switch (kind) {
    case 'ask': {
      if (bytes.length < 2 + COMMITMENT_BYTES) throw new Error('request message is truncated');
      const commitment = bytes.slice(2, 2 + COMMITMENT_BYTES);
      const name = readBytes(bytes, 2 + COMMITMENT_BYTES);
      if (name.end !== bytes.length) throw new Error('request message has trailing bytes');
      const text = b4a.toString(name.value);
      if (text.length > MAX_REQUEST_NAME) throw new Error(`a request name is at most ${MAX_REQUEST_NAME} characters`);
      return { kind: 'ask', name: text, commitment };
    }
    case 'nonce':
    case 'reveal': {
      if (bytes.length !== 2 + NONCE_BYTES) throw new Error('a nonce is 32 bytes');
      return { kind, nonce: bytes.slice(2) };
    }
    case 'grant': {
      const ucan = readBytes(bytes, 2);
      const wrappedKey = readBytes(bytes, ucan.end);
      if (wrappedKey.end !== bytes.length) throw new Error('request message has trailing bytes');
      return { kind: 'grant', ucan: ucan.value, wrappedKey: wrappedKey.value };
    }
    case 'refuse': {
      if (bytes.length !== 3) throw new Error('a refusal is one byte');
      const reason = REFUSALS[bytes[2]!];
      if (reason === undefined) throw new Error('not a refusal this version reads');
      return { kind: 'refuse', reason };
    }
    case 'claim': {
      const invitation = readBytes(bytes, 2);
      if (invitation.value.length === 0) throw new Error('a claim carries an invitation');
      const name = readBytes(bytes, invitation.end);
      if (name.end !== bytes.length) throw new Error('request message has trailing bytes');
      const text = b4a.toString(name.value);
      if (text.length > MAX_REQUEST_NAME) throw new Error(`a request name is at most ${MAX_REQUEST_NAME} characters`);
      return { kind: 'claim', name: text, invitation: invitation.value };
    }
    case 'chain-ask': {
      if (bytes.length !== 2 + 32 + 64) throw new Error('a chain ask is a 32-byte key and a 64-byte signature');
      return { kind: 'chain-ask', key: bytes.slice(2, 34), signature: bytes.slice(34) };
    }
    case 'chain': {
      const chain = readBytes(bytes, 2);
      if (chain.value.length === 0 || chain.end !== bytes.length) throw new Error('a chain message carries one chain');
      return { kind: 'chain', chain: chain.value };
    }
    default:
      throw new Error('not a request message this version reads');
  }
}

/** The envelope a grant message carries, addressed to `recipient` for `resource`. */
export function envelopeFromGrantMessage(message: GrantMessage, recipient: Did, resource: string): Envelope {
  return { recipient, resource, ucan: message.ucan, wrappedKey: message.wrappedKey };
}

/** What a joiner commits to before it sees the admin's nonce. */
export function commitmentFor(nonce: Uint8Array): Uint8Array {
  if (nonce.length !== NONCE_BYTES) throw new Error('a nonce is 32 bytes');
  return sha256(nonce);
}

/** Whether a revealed nonce is the one that was committed to. */
export function commitmentHolds(commitment: Uint8Array, nonce: Uint8Array): boolean {
  if (nonce.length !== NONCE_BYTES || commitment.length !== COMMITMENT_BYTES) return false;
  return b4a.equals(commitmentFor(nonce), commitment);
}

/**
 * The code both screens show: six digits from
 * SHA-256("workspace join code\0" ‖ root key ‖ joiner key ‖ admin key ‖ nR ‖ nA).
 *
 * Both device keys are in it, so the code two people compare is a code for
 * THIS pair of devices. Someone sitting between them would have to produce a
 * different pair of keys with the same code, and the commitment is what stops
 * them searching for one.
 */
export function joinCode(args: {
  rootDid: Did;
  joinerDid: Did;
  adminDid: Did;
  joinerNonce: Uint8Array;
  adminNonce: Uint8Array;
}): string {
  if (args.joinerNonce.length !== NONCE_BYTES || args.adminNonce.length !== NONCE_BYTES) {
    throw new Error('a nonce is 32 bytes');
  }
  const hash = sha256(
    b4a.concat([
      b4a.from('workspace join code\0'),
      publicKeyFromDid(args.rootDid),
      publicKeyFromDid(args.joinerDid),
      publicKeyFromDid(args.adminDid),
      args.joinerNonce,
      args.adminNonce,
    ]),
  );
  // Six digits is 19.93 bits, so the code is reduced from the first FOUR
  // bytes rather than from exactly 20: taking 20 bits and reducing would make
  // the first 48,576 codes twice as likely as the rest, and there is no reason
  // to hand that to anyone searching. From 32 bits the bias is 0.02%.
  const bits = ((hash[0]! << 24) | (hash[1]! << 16) | (hash[2]! << 8) | hash[3]!) >>> 0;
  return String(bits % 1_000_000).padStart(JOIN_CODE_DIGITS, '0');
}

/** The code as it is read aloud: three digits, a space, three digits. */
export function formatJoinCode(code: string): string {
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

/**
 * The topic an admin announces while its workspace accepts requests:
 * SHA-256("workspace requests\0" ‖ root key), hex.
 *
 * Its own topic, not the workspace's: members that are not admins never join
 * it, so they never meet a stranger, and an admin that has requests switched
 * off is not there at all.
 */
export function requestTopicForRoot(rootDid: Did): string {
  return b4a.toString(sha256(b4a.concat([b4a.from('workspace requests\0'), publicKeyFromDid(rootDid)])), 'hex');
}

function writeBytes(out: Uint8Array, at: number, bytes: Uint8Array): number {
  out[at] = bytes.length >> 8;
  out[at + 1] = bytes.length & 0xff;
  out.set(bytes, at + 2);
  return at + 2 + bytes.length;
}

function readBytes(bytes: Uint8Array, at: number): { value: Uint8Array; end: number } {
  if (at + 2 > bytes.length) throw new Error('request message is truncated');
  const length = (bytes[at]! << 8) | bytes[at + 1]!;
  const end = at + 2 + length;
  if (end > bytes.length) throw new Error('request message is truncated');
  return { value: bytes.slice(at + 2, end), end };
}
