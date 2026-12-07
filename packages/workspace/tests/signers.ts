// Who signs base records in tests: the workspace root on its own authority, a
// member with the delegations the root gave it, a device a member linked.

import { didFromSeed } from '@workspace.sh/p2p-runtime';
import { createEnvelope, delegateEnvelope, principalFromSeed, type MemberRole } from '@workspace.sh/portable-bootstrap';

import type { Signer } from '../src/base.ts';

const K = new Uint8Array(32).fill(9);
export const ROOT = new Uint8Array(32).fill(1);
export const ROOT_DID = didFromSeed(ROOT);

export const asRoot = async (): Promise<Signer> => ({ principal: await principalFromSeed(ROOT), membership: null });

export async function member(seed: Uint8Array, role: MemberRole = 'editor'): Promise<Signer> {
  const { ucan } = await createEnvelope({ did: didFromSeed(seed), resource: 'workspace://v1/test', key: K, role }, await principalFromSeed(ROOT));
  return { principal: await principalFromSeed(seed), membership: ucan };
}

export async function linked(seed: Uint8Array, by: Signer): Promise<Signer> {
  const { ucan } = await delegateEnvelope({ did: didFromSeed(seed), resource: 'workspace://v1/test', key: K }, by.principal, by.membership!);
  return { principal: await principalFromSeed(seed), membership: ucan };
}
