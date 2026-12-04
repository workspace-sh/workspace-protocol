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
  createRevocation,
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

test('a revocation the root signed is the one that holds', () => {
  const revocation = createRevocation({
    subject: MEMBER,
    rootDid: ROOT_DID,
    rootSecretKey: ROOT.secretKey,
    at: 1_700_000_000,
  });

  assert.equal(revocation.subject, MEMBER);
  assert.equal(revocation.at, 1_700_000_000);
  assert.equal(revocationHolds(revocation, ROOT_DID), true);
});

test('nothing about a revocation can be edited after it is signed', () => {
  const revocation = createRevocation({
    subject: MEMBER,
    rootDid: ROOT_DID,
    rootSecretKey: ROOT.secretKey,
    at: 1_700_000_000,
  });

  // Pointing it at a different person.
  assert.equal(revocationHolds({ ...revocation, subject: OTHER }, ROOT_DID), false);
  // Back-dating or post-dating it.
  assert.equal(revocationHolds({ ...revocation, at: 1_600_000_000 }, ROOT_DID), false);
  // And it belongs to THIS workspace: a genuine revocation from another one,
  // for the same device, means nothing here.
  assert.equal(revocationHolds(revocation, didFromSeed(new Uint8Array(32).fill(7))), false);
});

test('someone who is not the root cannot revoke a member', () => {
  const forged = createRevocation({
    subject: MEMBER,
    rootDid: ROOT_DID,
    rootSecretKey: IMPOSTOR.secretKey,
    at: 1_700_000_000,
  });
  assert.equal(revocationHolds(forged, ROOT_DID), false);
});

test('a root cannot revoke itself, because nothing could check it', () => {
  assert.throws(
    () => createRevocation({ subject: ROOT_DID, rootDid: ROOT_DID, rootSecretKey: ROOT.secretKey }),
    /cannot revoke itself/,
  );
});

test('a revocation time is whole seconds since epoch', () => {
  const bad = { subject: MEMBER, rootDid: ROOT_DID, rootSecretKey: ROOT.secretKey };
  assert.throws(() => createRevocation({ ...bad, at: -1 }), /whole seconds/);
  assert.throws(() => createRevocation({ ...bad, at: 1.5 }), /whole seconds/);
  assert.throws(() => createRevocation({ ...bad, at: Number.MAX_SAFE_INTEGER + 2 }), /whole seconds/);
});

test('revocations round-trip through the log', async () => {
  const log = memoryLog();
  await publishRevocation(log, createRevocation({ subject: MEMBER, rootDid: ROOT_DID, rootSecretKey: ROOT.secretKey, at: 10 }));
  await publishRevocation(log, createRevocation({ subject: OTHER, rootDid: ROOT_DID, rootSecretKey: ROOT.secretKey, at: 20 }));

  const { revocations, cursor } = await scanRevocations(log, { rootDid: ROOT_DID });
  assert.deepEqual(revocations.map((r) => r.subject), [MEMBER, OTHER]);
  assert.deepEqual(revocations.map((r) => r.at), [10, 20]);
  assert.equal(cursor, 2);
});

test('a scan resumes rather than re-reading history', async () => {
  const log = memoryLog();
  await publishRevocation(log, createRevocation({ subject: MEMBER, rootDid: ROOT_DID, rootSecretKey: ROOT.secretKey, at: 10 }));
  const first = await scanRevocations(log, { rootDid: ROOT_DID });

  await publishRevocation(log, createRevocation({ subject: OTHER, rootDid: ROOT_DID, rootSecretKey: ROOT.secretKey, at: 20 }));
  const second = await scanRevocations(log, { rootDid: ROOT_DID, fromCursor: first.cursor });

  assert.deepEqual(second.revocations.map((r) => r.subject), [OTHER]);
  assert.equal(second.cursor, 2);
});

test('the log carries both kinds, and each scan sees only its own', async () => {
  const log = memoryLog();
  const root = await principalFromSeed(ROOT.secretKey.subarray(0, 32));
  const resource = 'workspace://v1/whatever';
  const capability: CapabilityDescriptor = { can: 'workspace/read', with: resource };

  await publishDelivery(
    log,
    await createEnvelope({ did: MEMBER, resource, key: new Uint8Array(32).fill(4), capability }, root),
  );
  await publishRevocation(log, createRevocation({ subject: MEMBER, rootDid: ROOT_DID, rootSecretKey: ROOT.secretKey, at: 10 }));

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
  const forged = createRevocation({ subject: MEMBER, rootDid: ROOT_DID, rootSecretKey: IMPOSTOR.secretKey, at: 10 });
  await publishRevocation(log, forged);
  await publishRevocation(log, createRevocation({ subject: OTHER, rootDid: ROOT_DID, rootSecretKey: ROOT.secretKey, at: 20 }));

  const errors: Array<[number, string]> = [];
  const { revocations } = await scanRevocations(log, {
    rootDid: ROOT_DID,
    onError: (index, error) => errors.push([index, error.message]),
  });

  // The forged one is refused; the genuine one after it still arrives — one
  // bad block must not stop a gate hearing about a real revocation.
  assert.deepEqual(revocations.map((r) => r.subject), [OTHER]);
  assert.equal(errors.length, 1);
  assert.match(errors[0]![1], /not signed by this workspace root/);
  assert.equal(errors[0]![0], 0);
});

test('a malformed block is reported rather than read half-way', async () => {
  const log = memoryLog();
  await log.append(b4a.from('not json at all'));
  await log.append(b4a.from(JSON.stringify({ kind: 'workspace/revocation@1', subject: 'did:key:z6Mk' })));
  await log.append(b4a.from(JSON.stringify({ kind: 'workspace/revocation@1', subject: 42, at: 1, signature: 'ab' })));

  const errors: number[] = [];
  const { revocations } = await scanRevocations(log, { rootDid: ROOT_DID, onError: (index) => errors.push(index) });
  assert.equal(revocations.length, 0);
  // Block 0 is not a record at all, so it makes no claim to be a revocation
  // and is skipped in silence — the delivery scanner would otherwise report
  // the same block, from a second place, about the same problem. Blocks 1 and
  // 2 DO claim to be revocations, and are not.
  assert.deepEqual(errors, [1, 2]);
});

test('only the readable prefix is scanned, so a gate never waits on a peer', async () => {
  const log = memoryLog();
  await publishRevocation(log, createRevocation({ subject: MEMBER, rootDid: ROOT_DID, rootSecretKey: ROOT.secretKey, at: 10 }));
  await publishRevocation(log, createRevocation({ subject: OTHER, rootDid: ROOT_DID, rootSecretKey: ROOT.secretKey, at: 20 }));

  // A log with a hole: `length` counts the second block, but it cannot be read
  // without a peer supplying it, and a gate that blocks is worse than one that
  // has not yet heard.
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
  await assert.rejects(
    () => publishRevocation(readOnly, createRevocation({ subject: MEMBER, rootDid: ROOT_DID, rootSecretKey: ROOT.secretKey })),
    /not writable/,
  );
});
