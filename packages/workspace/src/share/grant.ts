// A live share's grant, and each guest request under it, as UCAN 1.0
// (workspace-protocol#141 row 14; workspace-sh/workspace#1088).
//
// The grant extends the sharing member's own membership: the workspace's root
// delegated to the member, and the member delegates to the guest's key. A view
// link gets `/workspace/files/read`; an edit link gets that and
// `/workspace/files/edit`, as two delegations rather than one `/workspace/files`,
// which would also cover `/workspace/files/share` and let a guest share
// onward. Each names the share in its policy (`.share`), not a path: a share
// follows its file when it moves or becomes a TextBundle, and a path fixed in
// a signed delegation would stop matching at the first rename. Which paths a
// share covers is the share's record; who may use it, and how, is UCAN's.
//
// Every request the guest makes is an invocation of one of those commands,
// with `{share, path}`, signed by the guest's key and carrying the chain as
// its proofs. The member serving it checks it as every invocation is checked:
// the chain to the root, the policy against the arguments, revocation, expiry
// and replay. Any member holding the files can, because nothing in the chain
// names the device that made the link.

import {
  checkChain,
  checkInvocation,
  readChains,
  containerDecode,
  containerEncode,
  delegate,
  invocationContainer,
  invoke,
  principalFromSeed,
  readDelegation,
  type Delegated,
  type Did,
  type IsRevoked,
  type Principal,
  type ReplayStore,
} from '@workspace.sh/ucan-boundary';

import type { Access } from './wire.ts';

export const SHARE_READ = '/workspace/files/read';
export const SHARE_EDIT = '/workspace/files/edit';
/** What a member must hold to make a link (docs/permissions/roles-and-sharing.md § Grants). */
export const SHARE_MAKE = '/workspace/files/share';

/** Whether a delegation for `held` covers `cmd`: the same command, or one above it. */
export function covers(held: string, cmd: string): boolean {
  return held === '/' || held === cmd || cmd.startsWith(`${held}/`);
}

/**
 * Whether `member`'s chain (root first, ending with a delegation to it) lets it
 * share `path`: its policies, a grant limited to a folder or a file among them,
 * admit the path (#186). A folder's path is tried as one too (ending `/`).
 */
async function chainShares(chain: readonly Delegated[], member: Did, rootDid: Did, path: string): Promise<boolean> {
  for (const p of path.endsWith('/') ? [path] : [path, `${path}/`]) {
    if ((await checkChain(chain, { holder: member, subject: rootDid, cmd: SHARE_MAKE, args: { path: p }, now: 0 })).ok) return true;
  }
  return false;
}

/**
 * Whether `member` may make a link, from its own chain: the root may, and
 * anyone else needs a delegation to it that covers `/workspace/files/share`.
 * A Viewer's `/workspace/files/read` doesn't, so a Viewer makes no link.
 */
export function maySharePer(held: readonly Pick<Delegated, 'audience' | 'cmd'>[], member: Did, rootDid: Did): boolean {
  return member === rootDid || held.some((d) => d.audience === member && covers(d.cmd, SHARE_MAKE));
}

/** The command a request is an invocation of. */
export function commandFor(op: string): typeof SHARE_READ | typeof SHARE_EDIT {
  return op === 'list' || op === 'size' || op === 'stamp' || op === 'read' ? SHARE_READ : SHARE_EDIT;
}

/** How long a request's invocation stays good: enough to cross a relay, not enough to keep. */
export const REQUEST_TTL_S = 120;

/**
 * Sign a guest's grant: the member's chain, then a delegation to the guest for
 * each command the access gives, as one UCAN container.
 */
export async function issueGuestGrant(opts: {
  member: Principal;
  /**
   * The member's own membership, as the gate presents it: a container from the
   * root to this device. Absent when this device is the root itself (a folder
   * shared with no workspace behind it), which then delegates to the guest directly.
   */
  membership?: Uint8Array;
  rootDid: Did;
  guest: Did;
  share: string;
  access: Access;
  /** Milliseconds since epoch, or null for no end. */
  expiresAt: number | null;
  /** What the link covers: each must be a path the member may share, when its grant is limited to some (#186). */
  paths?: readonly string[];
}): Promise<Uint8Array> {
  const held = opts.membership === undefined ? [] : await Promise.all(containerDecode(opts.membership).map(readDelegation));
  if (!maySharePer(held, opts.member.did(), opts.rootDid)) throw new Error('this member can’t make links: its role doesn’t share');
  if (opts.membership !== undefined && opts.paths) {
    const chains = await readChains(opts.membership);
    for (const path of opts.paths) {
      let ok = false;
      for (const chain of chains) if (chain.at(-1)?.audience === opts.member.did() && (await chainShares(chain, opts.member.did(), opts.rootDid, path))) ok = true;
      if (!ok) throw new Error(`this member can’t make a link to ${path}: its grant doesn’t reach it`);
    }
  }
  const expiration = opts.expiresAt === null ? null : Math.floor(opts.expiresAt / 1000);
  const policy = [['==', '.share', opts.share]];
  const to = (cmd: string) =>
    delegate({ issuer: opts.member, audience: opts.guest, subject: opts.rootDid, cmd, policy, expiration });
  const guest = [await to(SHARE_READ), ...(opts.access === 'edit' ? [await to(SHARE_EDIT)] : [])];
  return containerEncode([...held, ...guest].map((d) => d.bytes), 'bytes');
}

/** The proofs for `cmd`, root first: the guest's delegation for it, and each one above it. */
function proofsFor(all: readonly Delegated[], guest: Did, cmd: string): Delegated[] {
  const leaf = all.find((d) => d.audience === guest && (d.cmd === cmd || cmd.startsWith(`${d.cmd}/`)));
  if (!leaf) throw new Error(cmd === SHARE_EDIT ? 'this link can only view' : `this link does not allow ${cmd}`);
  const chain = [leaf];
  while (chain[0]!.issuer !== chain[0]!.subject) {
    // One that covers `cmd` first: a member may hold several (a Manager's `/workspace/manage` beside its files).
    const above =
      all.find((d) => d.audience === chain[0]!.issuer && covers(d.cmd, cmd)) ?? all.find((d) => d.audience === chain[0]!.issuer);
    if (!above) throw new Error('the link’s grant is not a whole chain');
    chain.unshift(above);
  }
  return chain;
}

/** What access a grant gives, and the workspace it is for, read on the guest's side. */
export async function readGuestGrant(grant: Uint8Array, guestSeed: Uint8Array): Promise<{ rootDid: Did; access: Access }> {
  const guest = (await principalFromSeed(guestSeed)).did();
  const all = await Promise.all(containerDecode(grant).map(readDelegation));
  const read = proofsFor(all, guest, SHARE_READ);
  const edit = all.some((d) => d.audience === guest && d.cmd === SHARE_EDIT);
  return { rootDid: read[0]!.subject as Did, access: edit ? 'edit' : 'view' };
}

/** A guest's request as an invocation: signed by its key, `{share, path}`, with the grant's chain for that command. */
export async function guestRequest(opts: {
  grant: Uint8Array;
  guestSeed: Uint8Array;
  share: string;
  op: string;
  path: string;
}): Promise<Uint8Array> {
  const key = await principalFromSeed(opts.guestSeed);
  const all = await Promise.all(containerDecode(opts.grant).map(readDelegation));
  const cmd = commandFor(opts.op);
  const proofs = proofsFor(all, key.did(), cmd);
  const inv = await invoke({
    issuer: key,
    subject: proofs[0]!.subject as Did,
    cmd,
    args: { share: opts.share, path: opts.path },
    proofs,
    ttl: REQUEST_TTL_S,
  });
  return invocationContainer(inv);
}

export type RequestCheck = { ok: true; expiresAt: number | null } | { ok: false; expired: boolean; error: string };

/**
 * Check a guest's request on the member serving it: a valid invocation of the
 * request's command, by the guest on this connection, for this share and this
 * path. `expiresAt` is the soonest any delegation in its chain ends.
 */
export async function checkGuestRequest(
  invocation: Uint8Array,
  opts: {
    rootDid: Did;
    guest: Did;
    share: string;
    op: string;
    path: string;
    replayStore: ReplayStore;
    isRevoked?: IsRevoked;
    now?: number;
  },
): Promise<RequestCheck> {
  const checked = await checkInvocation(invocation, {
    audience: opts.rootDid,
    subject: opts.rootDid,
    cmd: commandFor(opts.op),
    // The link's key passes nothing on: a delegation it signed would bring a policy of the guest's own making.
    accept: (d) => d.issuer !== opts.guest,
    replayStore: opts.replayStore,
    maxTtl: REQUEST_TTL_S * 2,
    ...(opts.isRevoked ? { isRevoked: opts.isRevoked } : {}),
    ...(opts.now === undefined ? {} : { now: Math.floor(opts.now / 1000) }),
  });
  if (!checked.ok) return { ok: false, expired: /expir/i.test(checked.error), error: checked.error };
  const inv = checked.invocation;
  // Signed by the key this connection proved, never passed on to another.
  if (inv.issuer !== opts.guest) return { ok: false, expired: false, error: 'the request is not this guest’s' };
  const args = inv.args as { share?: unknown; path?: unknown };
  if (args.share !== opts.share) return { ok: false, expired: false, error: 'the request is for another share' };
  if (args.path !== opts.path) return { ok: false, expired: false, error: 'the request names another path' };
  // Whoever made the link must hold the right to share, whatever device serves it: a chain
  // through a Viewer reads, but it was never a link the workspace allows.
  const leaf = inv.proofs.find((p) => p.audience === opts.guest);
  if (!leaf || !maySharePer(inv.proofs, leaf.issuer as Did, opts.rootDid)) {
    return { ok: false, expired: false, error: 'whoever made this link can’t share' };
  }
  // And can share this path: its own chain's policies, evaluated against it (#186).
  const maker = leaf.issuer as Did;
  if (maker !== opts.rootDid) {
    const upTo = inv.proofs.findIndex((p) => p.audience === maker);
    if (upTo < 0 || !(await chainShares(inv.proofs.slice(0, upTo + 1), maker, opts.rootDid, opts.path))) {
      return { ok: false, expired: false, error: 'whoever made this link can’t share that path' };
    }
  }
  const ends = inv.proofs.map((p) => p.expiration).filter((e): e is number => e !== null);
  return { ok: true, expiresAt: ends.length === 0 ? null : Math.min(...ends) * 1000 };
}
