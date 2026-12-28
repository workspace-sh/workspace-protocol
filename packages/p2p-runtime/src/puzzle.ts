// A small proof of work for public endpoints (workspace-protocol#181): before
// a stranger's request is taken, their browser spends a moment computing, so
// a script that floods an endpoint pays for every request. No third party is
// asked and nothing tracks anyone.
//
// The challenges and solutions are ALTCHA's, version 2 (https://altcha.org),
// so its MIT widget solves them in a page, in its "deterministic" mode. The
// issuer picks the counter, derives the key once, and signs the challenge and
// that key with HMAC; the solver tries counters from 0 until the key's prefix
// matches; the verifier only checks two HMACs. The work is therefore bounded
// and known: about `counter` key derivations, never more.
//
// The key derivation is Argon2id (ALTCHA's ARGON2ID), which needs a few MiB
// of memory for each try, so a solver gains little from special hardware or
// a graphics card over a phone. Each challenge costs its issuer one
// derivation: a few milliseconds, natively. SHA-256 (ALTCHA's SHA-256) is
// still issued on request and checked, for challenges issued before.
//
// Written here rather than taken from altcha-lib because that library reaches
// for the Web Crypto API (`crypto.subtle`, `crypto.getRandomValues`) and
// Node's `crypto`, which a Bare worklet does not have. Argon2id is libsodium's
// (`crypto_pwhash`, through sodium-universal) where it is native, in Bare and
// Node, and @noble/hashes' (pure JavaScript) in a browser; SHA-256 is
// @noble/hashes' everywhere. Tests check the formats against altcha-lib both
// ways, and the two Argon2id implementations against each other.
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
import sodiumModule from 'sodium-universal';
import { argon2idAsync } from '@noble/hashes/argon2.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sodium = sodiumModule as any;

/** The key derivations a challenge can ask for, by ALTCHA's names. */
export type PuzzleAlgorithm = 'SHA-256' | 'ARGON2ID';

/** A challenge, as ALTCHA's widget takes it. */
export interface PuzzleChallenge {
  readonly parameters: {
    readonly algorithm: PuzzleAlgorithm;
    readonly nonce: string;
    readonly salt: string;
    /** SHA-256: rounds of the hash. Argon2id: passes over its memory. */
    readonly cost: number;
    /** Argon2id: KiB of memory for each try. */
    readonly memoryCost?: number;
    /** Argon2id: lanes; always 1 here. */
    readonly parallelism?: number;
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

/** How each try's key is derived. */
export type PuzzleKdf = { algorithm: 'ARGON2ID'; memoryCost: number; cost: number } | { algorithm: 'SHA-256' };

export interface PuzzleOptions {
  /** The secret the challenges are signed with: anyone who may verify holds it, and nobody who solves. */
  key: Uint8Array;
  /** What the challenges are for, signed into each: a solution for one purpose is refused by another. */
  purpose: string;
  /** Random bytes: the platform's own (sodium in Bare, where there is no `crypto` global). */
  random(n: number): Uint8Array;
  /** How each try's key is derived: `PUZZLE_KDF` unless said. */
  kdf?: PuzzleKdf;
  /** How many key derivations a solve takes, from `[min, max]`: a few seconds on an old phone at the defaults. */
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
  /** A new challenge, to give to whoever will solve it. Issued one at a time: each costs one key derivation. */
  issue(): Promise<PuzzleChallenge>;
  /**
   * Whether `payload` (what the widget hands back: base64 JSON of the challenge
   * and its solution, or the two as an object) solves a challenge issued here
   * for this purpose, unexpired and not taken before. Taken once it's `ok`.
   * Only HMACs are checked: no key is derived.
   */
  check(payload: unknown): Promise<{ ok: true } | { ok: false; reason: PuzzleRefusal }>;
  /** How many times the base work a challenge issued now asks for. */
  factor(): number;
}

/**
 * Argon2id with 4 MiB for each try and one pass (workspace-protocol#181):
 * about 2.5 ms natively on a recent computer, so issuing stays cheap on a
 * phone, and too much memory for each try to gain much on a graphics card.
 */
export const PUZZLE_KDF = { algorithm: 'ARGON2ID', memoryCost: 4096, cost: 1 } as const satisfies PuzzleKdf;
/** The defaults, in Argon2id tries at `PUZZLE_KDF`: a few seconds on an old phone in a browser (workspace-protocol#181). */
export const PUZZLE_WORK = { min: 60, max: 140 };
/** Every ten solutions taken in the last ten minutes add the base work again, up to four times the base. */
export const PUZZLE_LOAD = { windowS: 600, step: 10, most: 4 };
export const PUZZLE_TTL_S = 30 * 60;
/**
 * The second, harder puzzle a form can ask for, ten times the first: worked
 * out from one try timed in WebAssembly and published processor scores, a
 * second or two on a new phone, 4 to 7 on a cheap one and up to 12 on one from
 * 2019. Set by the slow ones. `EXTRA_MOST_LOAD` is the most it grows under
 * load, so it stays under what a page will spend on one challenge.
 */
export const EXTRA_WORK = { min: 900, max: 1_100 };
export const EXTRA_MOST_LOAD = 1.75;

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

/** The most memory a challenge here asks for each try, and the most passes: anything above isn't solved (64 MiB, 8). */
const MOST_MEMORY_KIB = 65_536;
const MOST_PASSES = 8;

/** What a challenge's key derivation needs, or null for one this module doesn't derive. */
type Kdf = { algorithm: 'SHA-256'; cost: number; keyLength: number } | { algorithm: 'ARGON2ID'; cost: number; memoryCost: number; keyLength: number };

function kdfOf(p: Record<string, unknown>): Kdf | null {
  const { algorithm, cost, keyLength, memoryCost, parallelism } = p;
  if (!Number.isInteger(cost) || (cost as number) < 1 || !Number.isInteger(keyLength) || (keyLength as number) < 16 || (keyLength as number) > 64) return null;
  if (algorithm === 'SHA-256') return (cost as number) <= 16 ? { algorithm, cost: cost as number, keyLength: keyLength as number } : null;
  if (algorithm !== 'ARGON2ID') return null;
  if ((parallelism ?? 1) !== 1 || !Number.isInteger(memoryCost) || (memoryCost as number) < 8 || (memoryCost as number) > MOST_MEMORY_KIB || (cost as number) > MOST_PASSES) return null;
  return { algorithm, cost: cost as number, memoryCost: memoryCost as number, keyLength: keyLength as number };
}

/** Whether `value` is a challenge in a shape this module can solve: ALTCHA's, with a derivation it knows and a bounded cost. */
export function isPuzzleChallenge(value: unknown): value is PuzzleChallenge {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as { parameters?: unknown; signature?: unknown };
  const p = v.parameters as Record<string, unknown> | null | undefined;
  return (
    typeof v.signature === 'string' &&
    typeof p === 'object' &&
    p !== null &&
    typeof p.nonce === 'string' &&
    typeof p.salt === 'string' &&
    typeof p.keyPrefix === 'string' &&
    kdfOf(p) !== null
  );
}

/** libsodium's Argon2id, where it's native (Bare, Node); a browser's sodium has none. */
const nativeArgon2 = typeof sodium.crypto_pwhash === 'function' && typeof sodium.crypto_pwhash_ALG_ARGON2ID13 === 'number';

/** Salt ‖ nonce ‖ counter, as ALTCHA derives: the password is the nonce and the counter (big-endian uint32). */
function passwordOf(nonce: Uint8Array, counter: number): Uint8Array {
  const password = new Uint8Array(nonce.length + 4);
  password.set(nonce, 0);
  new DataView(password.buffer).setUint32(nonce.length, counter, false);
  return password;
}

/**
 * ALTCHA's key for one counter. SHA-256: `cost` rounds over salt ‖ password.
 * Argon2id: version 0x13, one lane, salt and password as given, `cost`
 * passes over `memoryCost` KiB.
 */
async function derive(kdf: Kdf, salt: Uint8Array, nonce: Uint8Array, counter: number): Promise<Uint8Array> {
  const password = passwordOf(nonce, counter);
  if (kdf.algorithm === 'SHA-256') {
    let key = new Uint8Array(salt.length + password.length);
    key.set(salt, 0);
    key.set(password, salt.length);
    for (let i = 0; i < kdf.cost; i++) key = sha256(key);
    return key.slice(0, kdf.keyLength);
  }
  // libsodium takes a 16-byte salt and 8 KiB at least: anything else is derived in JavaScript.
  if (nativeArgon2 && salt.length === sodium.crypto_pwhash_SALTBYTES && kdf.memoryCost * 1024 >= sodium.crypto_pwhash_MEMLIMIT_MIN) {
    const out = b4a.alloc(kdf.keyLength) as Uint8Array;
    if (typeof sodium.crypto_pwhash_async === 'function') {
      // Off this thread: an endpoint being asked for challenges goes on answering everything else.
      await sodium.crypto_pwhash_async(out, password, salt, kdf.cost, kdf.memoryCost * 1024, sodium.crypto_pwhash_ALG_ARGON2ID13);
    } else {
      sodium.crypto_pwhash(out, password, salt, kdf.cost, kdf.memoryCost * 1024, sodium.crypto_pwhash_ALG_ARGON2ID13);
    }
    return new Uint8Array(out);
  }
  // Yields as it goes, so a page that derives here goes on responding.
  return argon2idAsync(password, salt, { t: kdf.cost, m: kdf.memoryCost, p: 1, dkLen: kdf.keyLength, asyncTick: 10 });
}

/** ALTCHA's key for `counter` under a challenge's parameters, as hex (what a solution carries). */
export async function deriveKey(challenge: PuzzleChallenge, counter: number): Promise<string> {
  const kdf = kdfOf(challenge.parameters as unknown as Record<string, unknown>);
  if (kdf === null) throw new Error('not a puzzle this module derives');
  return hex(await derive(kdf, unhex(challenge.parameters.salt), unhex(challenge.parameters.nonce), counter));
}

/**
 * Solve a challenge here, for a caller with no page to show the widget in (an
 * app sending on a person's behalf), trying at most `limit` counters. Null if
 * none of them matches or the challenge is one this module doesn't derive.
 */
export async function solvePuzzle(challenge: PuzzleChallenge, limit = 10_000_000): Promise<PuzzleSolution | null> {
  if (!isPuzzleChallenge(challenge)) return null;
  const kdf = kdfOf(challenge.parameters as unknown as Record<string, unknown>)!;
  const n = unhex(challenge.parameters.nonce);
  const s = unhex(challenge.parameters.salt);
  const prefix = challenge.parameters.keyPrefix.toLowerCase();
  for (let counter = 0; counter <= limit; counter++) {
    const derived = hex(await derive(kdf, s, n, counter));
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
  const kdfOpt: PuzzleKdf = opts.kdf ?? PUZZLE_KDF;
  const work = opts.work ?? PUZZLE_WORK;
  const load = opts.load ?? PUZZLE_LOAD;
  const ttlS = opts.ttlS ?? PUZZLE_TTL_S;
  const keyLength = 32;
  const kdf: Kdf =
    kdfOpt.algorithm === 'SHA-256'
      ? { algorithm: 'SHA-256', cost: 1, keyLength }
      : { algorithm: 'ARGON2ID', cost: kdfOpt.cost, memoryCost: kdfOpt.memoryCost, keyLength };
  if (kdf.algorithm === 'ARGON2ID' && kdfOf({ ...kdf, parallelism: 1 }) === null) throw new Error('an Argon2id puzzle takes 8 KiB to 64 MiB and 1 to 8 passes');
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
  /** The challenge being issued: one derivation at a time, however many are asked for at once. */
  let issuing: Promise<unknown> = Promise.resolve();

  const sweep = (nowS: number) => {
    for (const [nonce, ends] of taken) if (ends < nowS) taken.delete(nonce);
  };

  const issueOne = async (): Promise<PuzzleChallenge> => {
    const times = factor();
    const min = work.min * times;
    const span = Math.max(0, work.max - work.min) * times;
    const pick = new DataView(opts.random(4).slice().buffer).getUint32(0, false);
    // A counter is a uint32 in the challenge's encoding.
    const counter = Math.min(0xffffffff, min + (span === 0 ? 0 : pick % (span + 1)));
    const nonce = opts.random(16);
    const salt = opts.random(16);
    const derived = await derive(kdf, salt, nonce, counter);
    const parameters = sortKeys({
      algorithm: kdf.algorithm,
      nonce: hex(nonce),
      salt: hex(salt),
      cost: kdf.cost,
      ...(kdf.algorithm === 'ARGON2ID' ? { memoryCost: kdf.memoryCost, parallelism: 1 } : {}),
      keyLength,
      // Half the key: only the issuer's counter (or a 2^-128 chance) matches it.
      keyPrefix: hex(derived.slice(0, keyLength / 2)),
      keySignature: sign(keySecret, derived),
      expiresAt: Math.floor(now() / 1000) + ttlS,
      data: { purpose: opts.purpose },
    }) as PuzzleChallenge['parameters'];
    return { parameters, signature: sign(challengeSecret, JSON.stringify(parameters)) };
  };

  return {
    factor,
    issue() {
      const next = issuing.then(issueOne, issueOne);
      issuing = next.catch(() => undefined);
      return next;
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
