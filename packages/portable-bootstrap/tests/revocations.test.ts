// Revocation blocks — src/revocations.ts.
//
// A revocation is the one record in this log that takes something away, so
// these are mostly about who is allowed to write one and what happens to a
// block claiming to be one that isn't. An in-memory Log stands in for the
// replicated one; what replication does to a log is proven in
// @workspace.sh/p2p-runtime's own tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import b4a from 'b4a';
import { didFromSeed, type Did, type Log, type LogKey } from '@workspace.sh/p2p-runtime';

import {
  createRevocations,
  delegateEnvelope,
  publishDelivery,
  publishRevocation,
  revocationHolds,
  scanRevocations,
  createEnvelope,
  type CapabilityDescriptor,
} from '../src/index.ts';
import { principalFromSeed } from '@workspace.sh/ucan-boundary';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const hypercoreCrypto = require('hypercore-crypto') as any;

function seededKey(byte: number): { publicKey: Buffer; secretKey: Buffer } {
  const seed = new Uint8Array(32).fill(byte);
  return hypercoreCrypto.keyPair(Buffer.from(seed)) as { publicKey: Buffer; secretKey: Buffer };
}

function memoryLog(writable = true): Log & { blocks: Uint8Array[] } {
  const blocks: Uint8Array[] = [];
  return {
    blocks,
    key: 'mem' as LogKey,
    writable,
    get length() {
      return blocks.length;
    },
    async append(block: Uint8Array) {
      blocks.push(block);
      return blocks.length;
    },
    async get(index: number) {
      return blocks[index]!;
    },
    on() {
      return () => {};
    },
    async close() {},
  };
}

const ROOT = seededKey(1);
const ROOT_DID = didFromSeed(new Uint8Array(32).fill(1));
const MEMBER: Did = didFromSeed(new Uint8Array(32).fill(2));
const OTHER: Did = didFromSeed(new Uint8Array(32).fill(3));
const IMPOSTOR = seededKey(9);

const resource = 'workspace://v1/whatever';
const capability: CapabilityDescriptor = { can: 'workspace', with: resource };
const rootPrincipal = () => principalFromSeed(ROOT.secretKey.subarray(0, 32));

/** The root's membership for `did`, as the chain it holds. */
async function membershipOf(did: Did, issuer?: Awaited<ReturnType<typeof rootPrincipal>>): Promise<Uint8Array> {
  const env = await createEnvelope({ did, resource, key: new Uint8Array(32).fill(4), role: 'viewer' }, issuer ?? (await rootPrincipal()));
  return env.ucan;
}

/** The root revokes `did`'s membership. */
async function revoked(did: Did, at: number) {
  const [revocation] = await createRevocations({ revoker: await rootPrincipal(), memberships: [await membershipOf(did)], rootDid: ROOT_DID, at });
  return revocation!;
}

test('a revocation the root signed holds, and names the delegation, its holder and its time', async () => {
  const r = await revoked(MEMBER, 10);
  const held = await revocationHolds(r.container, ROOT_DID);
  assert.ok(held);
  assert.equal(held.cid, r.cid);
  assert.equal(held.subject, MEMBER);
  assert.equal(held.revoker, ROOT_DID);
  assert.equal(held.at, 10);
});

test('nothing about a revocation can be edited after it is signed', async () => {
  const r = await revoked(MEMBER, 10);
  const edited = new Uint8Array(r.container);
  edited[edited.length - 5] = edited[edited.length - 5]! ^ 0xff;
  assert.equal(await revocationHolds(edited, ROOT_DID), null);
});

test('someone who issued nothing on the chain cannot revoke it', async () => {
  const impostor = await principalFromSeed(IMPOSTOR.secretKey.subarray(0, 32));
  const membership = await membershipOf(MEMBER);
  await assert.rejects(() => createRevocations({ revoker: impostor, memberships: [membership], rootDid: ROOT_DID }), /issued nothing/);
});

test('a revocation about another workspace does not hold in this one', async () => {
  const impostor = await principalFromSeed(IMPOSTOR.secretKey.subarray(0, 32));
  const theirs = await membershipOf(MEMBER, impostor);
  const [r] = await createRevocations({ revoker: impostor, memberships: [theirs], rootDid: impostor.did() });
  assert.equal(await revocationHolds(r!.container, ROOT_DID), null);
});

test('a member revokes a device it vouched for; the root can too', async () => {
  const memberKp = seededKey(2);
  const member = await principalFromSeed(memberKp.secretKey.subarray(0, 32));
  const vouched = await delegateEnvelope({ did: OTHER, resource, key: new Uint8Array(32) }, member, await membershipOf(member.did()));
  const [byMember] = await createRevocations({ revoker: member, memberships: [vouched.ucan], rootDid: ROOT_DID });
  assert.equal((await revocationHolds(byMember!.container, ROOT_DID))?.subject, OTHER);
  const [byRoot] = await createRevocations({ revoker: await rootPrincipal(), memberships: [vouched.ucan], rootDid: ROOT_DID });
  assert.equal((await revocationHolds(byRoot!.container, ROOT_DID))?.cid, byMember!.cid);
});

test('a root cannot revoke itself, because nothing could check it', async () => {
  await assert.rejects(() => revoked(ROOT_DID, 1), /cannot revoke itself/);
});

test('a revocation time is whole seconds since epoch', async () => {
  await assert.rejects(() => revoked(MEMBER, 1.5), /whole seconds/);
});

test('revocations round-trip through the log', async () => {
  const log = memoryLog();
  await publishRevocation(log, await revoked(MEMBER, 10));
  await publishRevocation(log, await revoked(OTHER, 20));

  const { revocations, cursor } = await scanRevocations(log, { rootDid: ROOT_DID });
  assert.deepEqual(revocations.map((r) => r.subject), [MEMBER, OTHER]);
  assert.deepEqual(revocations.map((r) => r.at), [10, 20]);
  assert.equal(cursor, 2);
});

test('a scan resumes rather than re-reading history', async () => {
  const log = memoryLog();
  await publishRevocation(log, await revoked(MEMBER, 10));
  const first = await scanRevocations(log, { rootDid: ROOT_DID });

  await publishRevocation(log, await revoked(OTHER, 20));
  const second = await scanRevocations(log, { rootDid: ROOT_DID, fromCursor: first.cursor });

  assert.deepEqual(second.revocations.map((r) => r.subject), [OTHER]);
  assert.equal(second.cursor, 2);
});

test('the log carries both kinds, and each scan sees only its own', async () => {
  const log = memoryLog();
  await publishDelivery(log, await createEnvelope({ did: MEMBER, resource, key: new Uint8Array(32).fill(4) }, await rootPrincipal()));
  await publishRevocation(log, await revoked(MEMBER, 10));

  // A delivery block is not a revocation, and is skipped without complaint.
  const errors: Array<[number, string]> = [];
  const { revocations } = await scanRevocations(log, {
    rootDid: ROOT_DID,
    onError: (index, error) => errors.push([index, error.message]),
  });
  assert.deepEqual(revocations.map((r) => r.subject), [MEMBER]);
  assert.equal(errors.length, 0, 'a delivery block was reported as a bad revocation');
});

test('a block claiming to be a revocation and failing is reported, not swallowed', async () => {
  const log = memoryLog();
  const impostor = await principalFromSeed(IMPOSTOR.secretKey.subarray(0, 32));
  const [forged] = await createRevocations({ revoker: impostor, memberships: [await membershipOf(MEMBER, impostor)], rootDid: impostor.did() });
  await publishRevocation(log, forged!);
  await publishRevocation(log, await revoked(OTHER, 20));

  const errors: Array<[number, string]> = [];
  const { revocations } = await scanRevocations(log, {
    rootDid: ROOT_DID,
    onError: (index, error) => errors.push([index, error.message]),
  });

  // The forged one is refused; the genuine one after it still arrives — one
  // bad block must not stop a gate hearing about a real revocation.
  assert.deepEqual(revocations.map((r) => r.subject), [OTHER]);
  assert.equal(errors.length, 1);
  assert.match(errors[0]![1], /not a valid revocation in this workspace/);
  assert.equal(errors[0]![0], 0);
});

test('a malformed block is reported rather than read half-way', async () => {
  const log = memoryLog();
  await log.append(b4a.from('not json at all'));
  await log.append(b4a.from(JSON.stringify({ kind: 'workspace/revocation@2' })));
  await log.append(b4a.from(JSON.stringify({ kind: 'workspace/revocation@2', revocation: 'QUJD' })));

  const errors: number[] = [];
  const { revocations } = await scanRevocations(log, { rootDid: ROOT_DID, onError: (index) => errors.push(index) });
  assert.equal(revocations.length, 0);
  // Block 0 makes no claim to be a revocation and is skipped in silence; 1 and 2 do, and are not.
  assert.deepEqual(errors, [1, 2]);
});

test('only the readable prefix is scanned, so a gate never waits on a peer', async () => {
  const log = memoryLog();
  await publishRevocation(log, await revoked(MEMBER, 10));
  await publishRevocation(log, await revoked(OTHER, 20));

  const withHole: Log = {
    ...log,
    get length() {
      return 2;
    },
    contiguousLength: 1,
    async get(index: number) {
      if (index >= 1) throw new Error('would wait forever');
      return log.blocks[index]!;
    },
  };

  const { revocations, cursor } = await scanRevocations(withHole, { rootDid: ROOT_DID });
  assert.deepEqual(revocations.map((r) => r.subject), [MEMBER]);
  assert.equal(cursor, 1, 'the cursor must not skip past a block that was never read');
});

test('a revocation cannot be published to a log this peer does not own', async () => {
  const readOnly = memoryLog(false);
  await assert.rejects(() => revoked(MEMBER, 1).then((r) => publishRevocation(readOnly, r)), /not writable/);
});

test('revoking a manager revokes every command it holds', async () => {
  const { ucan } = await createEnvelope({ did: MEMBER, resource, key: new Uint8Array(32), role: 'manager' }, await rootPrincipal());
  const revocations = await createRevocations({ revoker: await rootPrincipal(), memberships: [ucan], rootDid: ROOT_DID, at: 5 });
  assert.equal(revocations.length, 2);
  assert.equal(new Set(revocations.map((r) => r.cid)).size, 2);
  assert.ok(revocations.every((r) => r.subject === MEMBER));
});
