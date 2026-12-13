// A serving member's proof of who it is (docs/network/live-share.md, "Who
// answers").
//
// Whoever knows a link's meeting key can wait under it at the relay: the
// relay's operator, and everybody the link was sent to. So the member serving
// it shows its own chain from the workspace's root, and the guest checks it
// against the root named in the link's grant and the key the Noise handshake
// proved. The guest checks it as a member checks any chain
// (ucan-boundary's checkChain), except for revocation, which it has no way to
// know of.

import { chainContainer, chainFor, checkChain, readChains, type Did } from '@workspace.sh/ucan-boundary';

/** The largest proof a guest reads. */
const MAX_PROOF_BYTES = 64 * 1024;

/**
 * What a member shows: the chain in its membership that grants `cmd`, as a
 * container. Nothing, when this device is the root: the key is the proof. Null
 * when its membership doesn't grant it.
 */
export async function memberProof(opts: { did: Did; rootDid: Did; membership?: Uint8Array; cmd: string }): Promise<Uint8Array | null> {
  if (opts.did === opts.rootDid) return new Uint8Array(0);
  if (opts.membership === undefined || opts.membership.length === 0) return null;
  const chain = chainFor(await readChains(opts.membership), opts.cmd);
  return chain === undefined ? null : chainContainer(chain);
}

/**
 * Whether the device on the other end (`peer`, as the handshake proved it) is
 * a member of `rootDid`'s workspace that may do `cmd`. The chain is checked
 * with no arguments, so one that passes through any link's grant is refused:
 * each of those has a policy on `.share`, which isn't there to satisfy it.
 */
export async function checkMember(
  proof: Uint8Array,
  opts: { peer: Did; rootDid: Did; cmd: string; now?: number },
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (opts.peer === opts.rootDid) return { ok: true };
  if (proof.length > MAX_PROOF_BYTES) return { ok: false, error: 'the proof is too large' };
  try {
    const chains = await readChains(proof);
    if (chains.length !== 1) return { ok: false, error: 'the proof is not one chain' };
    return await checkChain(chains[0]!, {
      holder: opts.peer,
      subject: opts.rootDid,
      cmd: opts.cmd,
      now: Math.floor((opts.now ?? Date.now()) / 1000),
    });
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}
