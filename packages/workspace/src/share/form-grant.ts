// A form link's grant, the visitor's own key under it, and each request, as
// UCAN 1.0 (docs/network/live-share.md, "Forms").
//
// The grant is two delegations to the link's key, `/workspace/files/read/form`
// and `/workspace/files/edit/add`, each naming the share in its policy, made
// by the link's own host key (workspace-protocol#213): the link is the root of
// its own authority, so nothing a visitor is sent names the workspace or a
// member. A member may make one only if its own role shares and adds. The
// questions are asked for with the link's key. An answer is added with a key
// the visitor's page made, which the link's key delegates the second command
// to: that one hop, and no other. The serving member holds the grant in the
// workspace's record, so every proof it will take is known beforehand, and a
// container holding any other is refused before anything in it is evaluated.

import b4a from 'b4a';
import { sha256 } from '@workspace.sh/p2p-runtime/hash';
import { publicKeyFromDid } from '@workspace.sh/p2p-runtime/did';
import { answerIdOf } from './answer.ts';
import {
  chainFor,
  checkChain,
  checkInvocation,
  containerDecode,
  containerEncode,
  delegate,
  invocationContainer,
  invoke,
  principalFromSeed,
  readChains,
  readDelegation,
  type AcceptDelegation,
  type Delegated,
  type Did,
  type Invoked,
  type IsRevoked,
  type Principal,
  type ReplayStore,
} from '@workspace.sh/ucan-boundary';

import { REQUEST_TTL_S, SHARE_EDIT, SHARE_MAKE, SHARE_READ } from './grant.ts';
import type { FormReason } from './form-wire.ts';

/** See a form's questions. */
export const SHARE_FORM = `${SHARE_READ}/form`;
/** Add an answer. */
export const SHARE_ADD = `${SHARE_EDIT}/add`;

/** The largest chain or request a member reads: a grant is at most 12 KiB. */
export const MAX_TOKENS_BYTES = 64 * 1024;

/** What an entry's id may be: long enough that nobody guesses another's, and safe to name a row with. */
export const ENTRY_ID = /^[A-Za-z0-9_-]{16,64}$/;

const policyFor = (share: string) => [['==', '.share', share]];

/** A form link can't be made from this membership. */
export class FormGrantError extends Error {}

/**
 * Sign a form link's grant: the link's host key delegates each of the two commands to the link's key. The
 * member making it is checked first (its role must share, as well as add), but its chain isn't put in the
 * grant, so the link says nothing of the member or the workspace.
 */
export async function issueFormGrant(opts: {
  member: Principal;
  /** The member's membership, root to this device. Absent when this device is the root. */
  membership?: Uint8Array;
  rootDid: Did;
  /** The link's own host key: the grant's issuer and subject. */
  host: Principal;
  guest: Did;
  share: string;
  /** Milliseconds since epoch, or null for no end. */
  expiresAt: number | null;
}): Promise<Uint8Array> {
  if (opts.member.did() !== opts.rootDid) {
    const chains = opts.membership === undefined ? [] : await readChains(opts.membership);
    // Making any link is sharing: the member's role must share, as well as add.
    for (const cmd of [SHARE_MAKE, SHARE_FORM, SHARE_ADD]) {
      if (chainFor(chains, cmd) === undefined) throw new FormGrantError('only someone who can edit this workspace’s files can make a form link');
    }
  }
  const expiration = opts.expiresAt === null ? null : Math.floor(opts.expiresAt / 1000);
  const to = (cmd: string) =>
    delegate({ issuer: opts.host, audience: opts.guest, subject: opts.host.did() as Did, cmd, policy: policyFor(opts.share), expiration });
  return containerEncode([await to(SHARE_FORM), await to(SHARE_ADD)].map((d) => d.bytes), 'bytes');
}

/** The grant's chain to the link's key for `cmd`, root first. */
async function chainIn(grant: Uint8Array, guest: Did, cmd: string): Promise<readonly Delegated[]> {
  const chain = (await readChains(grant)).find((c) => c.at(-1)!.audience === guest && c.at(-1)!.cmd === cmd);
  if (chain === undefined) throw new Error(`this link does not allow ${cmd}`);
  return chain;
}

/** The key a form link's grant comes from (its host key, workspace-protocol#213), read from the grant. */
export async function formRoot(grant: Uint8Array, guestSeed: Uint8Array): Promise<Did> {
  const guest = (await principalFromSeed(guestSeed)).did();
  await chainIn(grant, guest, SHARE_ADD);
  return (await chainIn(grant, guest, SHARE_FORM))[0]!.subject as Did;
}

/** Who is asking, and the chain its key holds for what it asks. */
export interface FormAsker {
  readonly key: Principal;
  readonly chain: readonly Delegated[];
}

/** The link's key, to ask for the questions. */
export async function asLink(grant: Uint8Array, guestSeed: Uint8Array): Promise<FormAsker> {
  const key = await principalFromSeed(guestSeed);
  return { key, chain: await chainIn(grant, key.did(), SHARE_FORM) };
}

/**
 * A visitor's own key, to add an answer: the link's key delegates to it, narrowed the same way. It lasts as long
 * as the link does, whoever makes it: an end counted from the visitor's clock would say what that clock says.
 */
export async function asVisitor(opts: { grant: Uint8Array; guestSeed: Uint8Array; visitorSeed: Uint8Array; share: string }): Promise<FormAsker> {
  const link = await principalFromSeed(opts.guestSeed);
  const key = await principalFromSeed(opts.visitorSeed);
  const chain = await chainIn(opts.grant, link.did(), SHARE_ADD);
  const hop = await delegate({
    issuer: link,
    audience: key.did(),
    subject: chain[0]!.subject as Did,
    cmd: SHARE_ADD,
    policy: policyFor(opts.share),
    expiration: chain[0]!.expiration ?? null,
  });
  return { key, chain: [...chain, hop] };
}

/** What the asker says hello with. */
export function helloOf(asker: FormAsker): Uint8Array {
  return containerEncode(asker.chain.map((d) => d.bytes), 'bytes');
}

const request = async (asker: FormAsker, cmd: string, args: Record<string, unknown>, now?: number): Promise<Uint8Array> =>
  invocationContainer(
    await invoke({
      issuer: asker.key,
      subject: asker.chain[0]!.subject as Did,
      cmd,
      args,
      proofs: asker.chain,
      ...(now === undefined ? {} : { now: Math.floor(now / 1000) }),
      expiration: Math.floor((now ?? Date.now()) / 1000) + REQUEST_TTL_S,
    }),
  );

/** Ask for the questions. */
export function formRequest(asker: FormAsker, share: string, now?: number): Promise<Uint8Array> {
  return request(asker, SHARE_FORM, { share }, now);
}

/** Ask to add `bytes`, as the answer the asker's own key names. */
export function addRequest(asker: FormAsker, share: string, bytes: Uint8Array, now?: number): Promise<Uint8Array> {
  return request(asker, SHARE_ADD, { share, entry: answerIdOf(publicKeyFromDid(asker.key.did() as Did)), digest: sha256(bytes) }, now);
}

/** A form link as a serving member knows it, from the workspace's record. */
export interface FormLinkRecord {
  /** The link's host key's DID: what the grant, and every request, is rooted in. */
  readonly rootDid: Did;
  readonly share: string;
  /** The link's key. */
  readonly guest: Did;
  readonly grant: Uint8Array;
  readonly expiresAt: number | null;
}

export type FormCheck<T> = ({ ok: true } & T) | { ok: false; reason: Extract<FormReason, 'expired' | 'revoked' | 'clock' | 'refused'>; error: string };

/** Checks what visitors to one form link send. */
export interface FormChecker {
  /** Why nobody can use the link now, or null. */
  over(now?: number): Promise<'expired' | 'revoked' | null>;
  /** The chain a connection says hello with: whether its key (`peer`) holds the link. */
  hello(container: Uint8Array, peer: Did, now?: number): Promise<FormCheck<{ op: 'form' | 'add' }>>;
  /** A request for the questions, by the link's key. */
  form(container: Uint8Array, peer: Did, now?: number): Promise<FormCheck<object>>;
  /** A request to add `bytes`, by a visitor's key. */
  add(container: Uint8Array, peer: Did, bytes: Uint8Array, now?: number): Promise<FormCheck<{ entry: string }>>;
}

/** A replay store that forgets invocations once they have expired, for a link that is served for months. */
export function expiringReplayStore(): ReplayStore {
  const seen = new Map<string, number | null>();
  let swept = 0;
  return {
    async checkAndSet(key, expiration) {
      const now = Math.floor(Date.now() / 1000);
      if (now - swept >= 60) {
        swept = now;
        // Kept a while past their end: a checker whose clock is set (in tests) or steps back still refuses them.
        for (const [k, ends] of seen) if (ends !== null && ends + 600 < now) seen.delete(k);
      }
      if (seen.has(key)) return false;
      seen.set(key, expiration);
      return true;
    },
  };
}

export async function formChecker(
  link: FormLinkRecord,
  opts: { isRevoked?: IsRevoked; replayStore?: ReplayStore } = {},
): Promise<FormChecker> {
  const { rootDid, share, guest } = link;
  const replayStore = opts.replayStore ?? expiringReplayStore();
  const tokens = containerDecode(link.grant);
  const ours = new Set(tokens.map((t) => b4a.toString(t, 'base64')));
  const held = await Promise.all(tokens.map(readDelegation));
  const policy = JSON.stringify(policyFor(share));
  const endsAt = Math.min(
    link.expiresAt === null ? Infinity : Math.floor(link.expiresAt / 1000),
    ...held.map((d) => d.expiration ?? Infinity),
  );

  /**
   * The only proofs a request may carry: the record's own, byte for byte, and
   * one hop from the link's key to the key on this connection, for adding to
   * this share and nothing wider.
   */
  const acceptFor = (peer: Did): AcceptDelegation => (d) =>
    ours.has(b4a.toString(d.bytes, 'base64')) ||
    (peer !== guest &&
      d.issuer === guest &&
      d.audience === peer &&
      d.subject === rootDid &&
      d.cmd === SHARE_ADD &&
      samePolicy(d.policy, policy));

  const seconds = (now?: number) => Math.floor((now ?? Date.now()) / 1000);
  const revoked = async () => {
    if (!opts.isRevoked) return false;
    for (const d of held) if (await opts.isRevoked(d.cid)) return true;
    return false;
  };
  const over = async (now?: number) => {
    if (seconds(now) >= endsAt) return 'expired' as const;
    return (await revoked()) ? ('revoked' as const) : null;
  };
  const refuse = async (error: string, now?: number) => {
    const why = await over(now);
    // What is left that has to do with time is the visitor's own clock.
    return { ok: false as const, reason: why ?? (/expir|not valid yet/i.test(error) ? ('clock' as const) : ('refused' as const)), error };
  };

  /** A request's invocation, checked as every invocation is, and signed by the key on this connection. */
  const invocation = async (container: Uint8Array, peer: Did, cmd: string, now?: number): Promise<FormCheck<{ invocation: Invoked }>> => {
    if (container.length > MAX_TOKENS_BYTES) return refuse('the request is too large', now);
    const checked = await checkInvocation(container, {
      audience: rootDid,
      subject: rootDid,
      cmd,
      accept: acceptFor(peer),
      replayStore,
      maxTtl: REQUEST_TTL_S * 2,
      now: seconds(now),
      ...(opts.isRevoked ? { isRevoked: opts.isRevoked } : {}),
    });
    if (!checked.ok) return refuse(checked.error, now);
    if (checked.invocation.issuer !== peer) return refuse('the request is not this connection’s', now);
    if (checked.invocation.args.share !== share) return refuse('the request is for another share', now);
    return { ok: true, invocation: checked.invocation };
  };

  return {
    over,
    async hello(container, peer, now) {
      try {
        if (container.length > MAX_TOKENS_BYTES) throw new Error('the chain is too large');
        const chains = await readChains(container, { accept: acceptFor(peer) });
        if (chains.length !== 1) throw new Error('not one chain');
        const op = peer === guest ? ('form' as const) : ('add' as const);
        const checked = await checkChain(chains[0]!, {
          holder: peer,
          subject: rootDid,
          cmd: op === 'form' ? SHARE_FORM : SHARE_ADD,
          args: { share },
          now: seconds(now),
          ...(opts.isRevoked ? { isRevoked: opts.isRevoked } : {}),
        });
        return checked.ok ? { ok: true, op } : await refuse(checked.error, now);
      } catch (error) {
        return refuse((error as Error).message, now);
      }
    },
    async form(container, peer, now) {
      const checked = await invocation(container, peer, SHARE_FORM, now);
      if (!checked.ok) return checked;
      if (peer !== guest) return refuse('the questions are the link’s own key’s to ask for', now);
      if (Object.keys(checked.invocation.args).length !== 1) return refuse('not the arguments of this command', now);
      return { ok: true };
    },
    async add(container, peer, bytes, now) {
      const checked = await invocation(container, peer, SHARE_ADD, now);
      if (!checked.ok) return checked;
      const { args, proofs } = checked.invocation;
      // Everybody holding the link holds its key: an answer is signed by the visitor's own, one hop on.
      const hop = proofs.at(-1);
      if (peer === guest || hop?.issuer !== guest || hop.audience !== peer) return refuse('an answer is signed by a key the link delegated to', now);
      if (Object.keys(args).length !== 3) return refuse('not the arguments of this command', now);
      if (typeof args.entry !== 'string' || !ENTRY_ID.test(args.entry)) return refuse('the entry’s id is not readable', now);
      // Named by the key that signs it: nobody sends one under an id that is somebody else's.
      if (args.entry !== answerIdOf(publicKeyFromDid(peer))) return refuse('the entry’s id is not its signer’s', now);
      if (!(args.digest instanceof Uint8Array) || !b4a.equals(args.digest, sha256(bytes))) return refuse('the answer is not the one that was signed', now);
      return { ok: true, entry: args.entry };
    },
  };
}

/** Whether a delegation's policy, unchecked and from a stranger, is exactly the one a form link's delegations carry. */
function samePolicy(policy: unknown, expected: string): boolean {
  if (!Array.isArray(policy) || policy.length !== 1) return false;
  const [only] = policy as unknown[];
  if (!Array.isArray(only) || only.length !== 3 || !only.every((p) => typeof p === 'string')) return false;
  return JSON.stringify(policy) === expected;
}
