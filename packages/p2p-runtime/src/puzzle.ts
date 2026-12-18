// A small proof of work for public endpoints (workspace-protocol#181): before
// a stranger's request is taken, their browser spends a moment computing, so
// a script that floods an endpoint pays for every request. No third party is
// asked and nothing tracks anyone.
//
// The challenges and solutions are ALTCHA's, version 2 (https://altcha.org),
// so its MIT widget solves them in a page: SHA-256 key derivation over a
// nonce and a counter, in its "deterministic" mode. The issuer picks the
// counter, derives the key once, and signs the challenge and that key with
// HMAC; the solver tries counters from 0 until the key's prefix matches; the
// verifier only checks two HMACs. The work is therefore bounded and known:
// about `counter` key derivations, never more.
//
// Written here rather than taken from altcha-lib because that library reaches
// for the Web Crypto API (`crypto.subtle`, `crypto.getRandomValues`), which a
// Bare worklet does not have. This is the same format, computed with
// @noble/hashes (pure JavaScript), so it runs alike in Bare, Node and a
// browser; tests check it against altcha-lib both ways.
//
// Each purpose ("form:<share id>:<member>", later a join request, …) gets its
// own secrets, derived from one key, and its name is signed into the
// challenge, so a solution for one endpoint is refused by another. Each
// solution is taken once: its challenge's nonce is remembered until the
// challenge expires. That memory is one verifier's, so a caller whose
// endpoint is served from several devices names the device in the purpose,
// and only the device that issued a challenge takes its solution: one
// solution, one request, wherever it is sent.
//
// Nothing here knows what an endpoint does.

import b4a from 'b4a';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';

/** A challenge, as ALTCHA's widget takes it. */
export interface PuzzleChallenge {
  readonly parameters: {
    readonly algorithm: 'SHA-256';
    readonly nonce: string;
    readonly salt: string;
    readonly cost: number;
    readonly keyLength: number;
    readonly keyPrefix: string;
    readonly keySignature: string;
    readonly expiresAt: number;
    readonly data: { readonly purpose: string };
  };
  readonly signature: string;
}

/** A solution, as ALTCHA's widget makes it. */
export interface PuzzleSolution {
  readonly counter: number;
  readonly derivedKey: string;
}

/** Why a solution isn't taken. */
export type PuzzleRefusal = 'missing' | 'invalid' | 'expired' | 'reused' | 'other-purpose';

export interface PuzzleOptions {
  /** The secret the challenges are signed with: anyone who may verify holds it, and nobody who solves. */
  key: Uint8Array;
  /** What the challenges are for, signed into each: a solution for one purpose is refused by another. */
  purpose: string;
  /** Random bytes: the platform's own (sodium in Bare, where there is no `crypto` global). */
  random(n: number): Uint8Array;
  /** How many key derivations a solve takes, from `[min, max]`: about a second on an old phone at the defaults. */
  work?: { min: number; max: number };
  /**
   * The work rises with the rate of solutions taken: for each `step` taken in
   * the last `windowS` seconds it is that much more again, up to `most` times
   * the base. A quiet endpoint costs the base; one being flooded costs each
   * new sender more, and eases back as the flood stops.
   */
  load?: { windowS: number; step: number; most: number };
  /** How long a challenge can be solved and sent for, in seconds. */
  ttlS?: number;
  now?: () => number;
}

export interface Puzzles {
  /** A new challenge, to give to whoever will solve it. */
  issue(): Promise<PuzzleChallenge>;
  /**
   * Whether `payload` (what the widget hands back: base64 JSON of the challenge
   * and its solution, or the two as an object) solves a challenge issued here
   * for this purpose, unexpired and not taken before. Taken once it's `ok`.
   */
  check(payload: unknown): Promise<{ ok: true } | { ok: false; reason: PuzzleRefusal }>;
  /** How many times the base work a challenge issued now asks for. */
  factor(): number;
}

/** The defaults, measured on an old phone in a browser (workspace-protocol#181). */
export const PUZZLE_WORK = { min: 20_000, max: 40_000 };
/** Every ten solutions taken in the last ten minutes add the base work again, up to eight times the base. */
export const PUZZLE_LOAD = { windowS: 600, step: 10, most: 8 };
export const PUZZLE_TTL_S = 30 * 60;

const encoder = new TextEncoder();

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

function unhex(text: string): Uint8Array {
  if (text.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(text)) throw new Error('not hex');
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** HMAC-SHA256 with a text secret, as ALTCHA signs (the secret's UTF-8 bytes are the key). */
const sign = (secret: string, data: Uint8Array | string): string => hex(hmac(sha256, encoder.encode(secret), typeof data === 'string' ? encoder.encode(data) : data));

/** Equal, in time that doesn't depend on where they differ. */
function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Keys sorted, and undefined left out, at every level: ALTCHA's canonical JSON. */
function sortKeys(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .flatMap((k) => {
        const v = (value as Record<string, unknown>)[k];
        return v === undefined ? [] : [[k, sortKeys(v)]];
      }),
  );
}

/** ALTCHA's SHA-256 key derivation: `cost` rounds over salt ‖ nonce ‖ counter (big-endian uint32). */
export function deriveKey(salt: Uint8Array, nonce: Uint8Array, counter: number, cost: number, keyLength = 32): Uint8Array {
  const password = new Uint8Array(nonce.length + 4);
  password.set(nonce, 0);
  new DataView(password.buffer).setUint32(nonce.length, counter, false);
  let key = new Uint8Array(salt.length + password.length);
  key.set(salt, 0);
  key.set(password, salt.length);
  for (let i = 0; i < Math.max(1, cost); i++) key = sha256(key);
  return key.slice(0, keyLength);
}

/** Solve a challenge here, for a caller with no page to show the widget in (an app sending on a person's behalf). */
export function solvePuzzle(challenge: PuzzleChallenge, limit = 10_000_000): PuzzleSolution | null {
  const { nonce, salt, cost, keyLength, keyPrefix } = challenge.parameters;
  const n = unhex(nonce);
  const s = unhex(salt);
  const prefix = keyPrefix.toLowerCase();
  for (let counter = 0; counter <= limit; counter++) {
    const derived = hex(deriveKey(s, n, counter, cost, keyLength));
    if (derived.startsWith(prefix)) return { counter, derivedKey: derived };
  }
  return null;
}

/** The base64 JSON payload ALTCHA's widget submits, for a solution solved elsewhere. */
export function puzzlePayload(challenge: PuzzleChallenge, solution: PuzzleSolution): string {
  // b4a rather than btoa: Bare has no btoa.
  return b4a.toString(b4a.from(JSON.stringify({ challenge, solution })), 'base64');
}

function readPayload(payload: unknown): { challenge: PuzzleChallenge; solution: PuzzleSolution } | null {
  let value: unknown = payload;
  if (typeof payload === 'string') {
    try {
      value = JSON.parse(b4a.toString(b4a.from(payload, 'base64')));
    } catch {
      return null;
    }
  }
  if (typeof value !== 'object' || value === null) return null;
  const { challenge, solution } = value as { challenge?: unknown; solution?: unknown };
  if (typeof challenge !== 'object' || challenge === null || typeof solution !== 'object' || solution === null) return null;
  const p = (challenge as { parameters?: unknown }).parameters;
  if (typeof p !== 'object' || p === null || typeof (challenge as { signature?: unknown }).signature !== 'string') return null;
  return { challenge: challenge as PuzzleChallenge, solution: solution as PuzzleSolution };
}

/** Challenges for one purpose, and the check of their solutions. */
export function puzzles(opts: PuzzleOptions): Puzzles {
  if (opts.key.length < 16) throw new Error('a puzzle key is at least 16 bytes');
  if (opts.purpose.length === 0) throw new Error('a puzzle is for a named purpose');
  const now = opts.now ?? Date.now;
  const work = opts.work ?? PUZZLE_WORK;
  const load = opts.load ?? PUZZLE_LOAD;
  const ttlS = opts.ttlS ?? PUZZLE_TTL_S;
  /** When each recent solution was taken (seconds), for the load. */
  const recent: number[] = [];
  const factor = () => {
    const nowS = Math.floor(now() / 1000);
    while (recent.length > 0 && recent[0]! <= nowS - load.windowS) recent.shift();
    return Math.min(load.most, 1 + Math.floor(recent.length / load.step));
  };
  // One secret for the challenge, another for its key, both for this purpose alone.
  const secret = (what: string) => hex(hmac(sha256, opts.key, encoder.encode(`workspace-sh/puzzle/v1\n${what}\n${opts.purpose}`)));
  const challengeSecret = secret('challenge');
  const keySecret = secret('key');
  /** Nonces taken, and when each one's challenge expires (seconds). */
  const taken = new Map<string, number>();

  const sweep = (nowS: number) => {
    for (const [nonce, ends] of taken) if (ends < nowS) taken.delete(nonce);
  };

  return {
    factor,
    async issue() {
      const times = factor();
      const min = work.min * times;
      const span = Math.max(0, work.max - work.min) * times;
      const pick = new DataView(opts.random(4).slice().buffer).getUint32(0, false);
      // A counter is a uint32 in the challenge's encoding.
      const counter = Math.min(0xffffffff, min + (span === 0 ? 0 : pick % (span + 1)));
      const nonce = opts.random(16);
      const salt = opts.random(16);
      const cost = 1;
      const keyLength = 32;
      const derived = deriveKey(salt, nonce, counter, cost, keyLength);
      const parameters = sortKeys({
        algorithm: 'SHA-256',
        nonce: hex(nonce),
        salt: hex(salt),
        cost,
        keyLength,
        // Half the key: only the issuer's counter (or a 2^-128 chance) matches it.
        keyPrefix: hex(derived.slice(0, keyLength / 2)),
        keySignature: sign(keySecret, derived),
        expiresAt: Math.floor(now() / 1000) + ttlS,
        data: { purpose: opts.purpose },
      }) as PuzzleChallenge['parameters'];
      return { parameters, signature: sign(challengeSecret, JSON.stringify(parameters)) };
    },

    async check(payload) {
      if (payload === undefined || payload === null || payload === '') return { ok: false, reason: 'missing' };
      const read = readPayload(payload);
      if (read === null) return { ok: false, reason: 'invalid' };
      const { challenge, solution } = read;
      const p = challenge.parameters as PuzzleChallenge['parameters'] & Record<string, unknown>;
      const nowS = Math.floor(now() / 1000);
      // Unsigned values decide nothing: the signature is checked before anything in the parameters is believed.
      let signed: string;
      try {
        signed = sign(challengeSecret, JSON.stringify(sortKeys(p)));
      } catch {
        return { ok: false, reason: 'invalid' };
      }
      if (!same(signed, challenge.signature)) {
        // Signed here for another purpose, or not here at all: either way not this endpoint's.
        return { ok: false, reason: typeof p.data === 'object' && p.data !== null && (p.data as { purpose?: unknown }).purpose !== opts.purpose ? 'other-purpose' : 'invalid' };
      }
      if (typeof p.expiresAt !== 'number' || p.expiresAt < nowS) return { ok: false, reason: 'expired' };
      if (typeof solution.derivedKey !== 'string' || !/^(?:[0-9a-f]{2})+$/.test(solution.derivedKey)) return { ok: false, reason: 'invalid' };
      if (typeof p.keySignature !== 'string' || !same(p.keySignature, sign(keySecret, unhex(solution.derivedKey)))) return { ok: false, reason: 'invalid' };
      sweep(nowS);
      if (taken.has(p.nonce)) return { ok: false, reason: 'reused' };
      taken.set(p.nonce, p.expiresAt);
      recent.push(nowS);
      return { ok: true };
    },
  };
}
