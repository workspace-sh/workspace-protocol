// Who signs base records in tests: the workspace root on its own authority, a
// member with the delegations the root gave it, a device a member linked.

import { didFromSeed } from '@workspace.sh/p2p-runtime';
import { createEnvelope, delegateEnvelope, principalFromSeed, type MemberRole } from '@workspace.sh/portable-bootstrap';

import type { Signer } from '../src/base.ts';
import { keyId, Keyring, openBlock, ROOT_SCOPE, sealBlock, type KeyRef } from '../src/keys.ts';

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

/** A content key for tests, and a keyring holding it (#186). */
export const TEST_CONTENT_KEY = new Uint8Array(32).fill(61);
export const TEST_KEY_REF: KeyRef = { scope: ROOT_SCOPE, epoch: 0, id: keyId(TEST_CONTENT_KEY) };
export const testRing = (): Keyring => {
  const ring = new Keyring();
  ring.add(TEST_KEY_REF, TEST_CONTENT_KEY);
  return ring;
};

/** A document entry as a writer's device appends it: sealed, naming the paths it touches (none: the workspace as a whole). */
export const sealedEntry = (text: string, paths: string[] = []): Uint8Array =>
  sealBlock(new TextEncoder().encode(text), TEST_KEY_REF, TEST_CONTENT_KEY, paths);

/** A sealed entry's text, opened with the test key. */
export const openedText = (block: Uint8Array): string | null => {
  const entry = openBlock(block, testRing());
  return entry === null ? null : new TextDecoder().decode(entry);
};
