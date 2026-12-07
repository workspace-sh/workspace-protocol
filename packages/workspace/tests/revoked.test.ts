// Keeping up with who has been revoked.
//
// The interesting case is not a log that grows — it is a log with a HOLE. A
// scan stops at the contiguous prefix, because reading past it waits on a peer
// and a gate that hangs is worse than one briefly out of date. So a revocation
// sitting above a missing block is invisible, and the `append` subscription
// cannot rescue it: `append` fires when the LENGTH grows, and a gap filling in
// does not change the length (workspace-sh/workspace#545).
//
// These pin that the hole closes, since the behaviour that closes it is
// otherwise indistinguishable from the bug.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import b4a from 'b4a';
import { didFromSeed, type Log, type LogKey } from '@workspace.sh/p2p-runtime';
import { createEnvelope, createRevocations, publishRevocation } from '@workspace.sh/portable-bootstrap';
import { principalFromSeed } from '@workspace.sh/ucan-boundary';

import { RevokedMembers } from '../src/revoked.ts';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const hypercoreCrypto = require('hypercore-crypto') as any;

const ROOT = hypercoreCrypto.keyPair(Buffer.from(new Uint8Array(32).fill(1))) as {
  publicKey: Buffer;
  secretKey: Buffer;
};
const ROOT_DID = didFromSeed(new Uint8Array(32).fill(1));
const MEMBER = didFromSeed(new Uint8Array(32).fill(2));
const OTHER = didFromSeed(new Uint8Array(32).fill(3));

/** A log whose readable prefix the test controls, as a replica's would be. */
function holeyLog() {
  const blocks: Uint8Array[] = [];
  let readable: number | null = null;
  const listeners: Array<() => void> = [];
  const log: Log = {
    key: 'mem' as LogKey,
    writable: true,
    get length() {
      return blocks.length;
    },
    get contiguousLength() {
      return readable ?? blocks.length;
    },
    async append(block: Uint8Array) {
      blocks.push(block);
      for (const cb of listeners) cb();
      return blocks.length;
    },
    async get(index: number) {
      if (index >= (readable ?? blocks.length)) throw new Error('would wait for a peer forever');
      return blocks[index]!;
    },
    on(_event: 'append', cb: () => void) {
      listeners.push(cb);
      return () => {};
    },
    async close() {},
  };
  return {
    log,
    /** Hold the readable prefix at `n`, as a missing block would. */
    hold: (n: number) => {
      readable = n;
    },
    /** The gap fills: more is readable, and the length has not changed. */
    fill: () => {
      readable = null;
    },
  };
}

/** `revoker` (the root unless said) revokes a membership it gives `subject`. */
async function revokeBy(seed: Uint8Array, subject: typeof MEMBER, at: number) {
  const revoker = await principalFromSeed(seed);
  const capability = { can: 'workspace', with: 'workspace://v1/test' };
  const { ucan } = await createEnvelope({ did: subject, resource: capability.with, key: new Uint8Array(32), capability }, revoker);
  const [revocation] = await createRevocations({ revoker, memberships: [ucan], rootDid: revoker.did(), at });
  return revocation!;
}
const revoke = (subject: typeof MEMBER, at: number) => revokeBy(new Uint8Array(32).fill(1), subject, at);

test('a revocation is read when the log already holds it', async () => {
  const { log } = holeyLog();
  await publishRevocation(log, await revoke(MEMBER, 10));

  const revoked = new RevokedMembers();
  await revoked.follow(log, ROOT_DID);

  assert.equal(revoked.has(MEMBER), true);
  assert.equal(revoked.has(OTHER), false);
});

test('a revocation appended later arrives without being asked for', async () => {
  const { log } = holeyLog();
  const revoked = new RevokedMembers();
  await revoked.follow(log, ROOT_DID);
  assert.equal(revoked.has(MEMBER), false);

  await publishRevocation(log, await revoke(MEMBER, 10));
  // The append subscription fires synchronously; the read it starts does not.
  await revoked.refresh();
  assert.equal(revoked.has(MEMBER), true);
});

test('a revocation hidden behind a gap is not seen, and IS seen once the gap fills', async () => {
  const { log, hold, fill } = holeyLog();
  await publishRevocation(log, await revoke(OTHER, 10));
  await publishRevocation(log, await revoke(MEMBER, 20));
  // Block 1 has not arrived, so the revocation in it cannot be read. This is
  // the fail-open: the device goes on admitting someone the root removed.
  hold(1);

  const revoked = new RevokedMembers();
  await revoked.follow(log, ROOT_DID);
  assert.equal(revoked.has(OTHER), true, 'the readable prefix was not read');
  assert.equal(revoked.has(MEMBER), false, 'a block that cannot be read cannot be believed');

  // The gap fills. No append happens — the length never changed — so nothing
  // tells the subscription anything, and only asking finds it.
  fill();
  assert.equal(revoked.has(MEMBER), false, 'nothing should have noticed yet');

  await revoked.catchUp();
  assert.equal(revoked.has(MEMBER), true, 'the gap filled and the revocation stayed invisible');
});

test('catching up costs nothing when there is nothing new', async () => {
  const { log } = holeyLog();
  await publishRevocation(log, await revoke(MEMBER, 10));

  let reads = 0;
  const counting: Log = {
    ...log,
    async get(index: number) {
      reads++;
      return log.get(index);
    },
  };
  const revoked = new RevokedMembers();
  await revoked.follow(counting, ROOT_DID);
  const afterFollow = reads;

  await revoked.catchUp();
  await revoked.catchUp();
  await revoked.catchUp();
  assert.equal(reads, afterFollow, 'catching up re-read a log that had not moved');
});

test('a read that fails leaves what was already known intact', async () => {
  const { log, hold } = holeyLog();
  await publishRevocation(log, await revoke(MEMBER, 10));
  const revoked = new RevokedMembers();
  await revoked.follow(log, ROOT_DID);
  assert.equal(revoked.has(MEMBER), true);

  // A log that has started refusing to be read at all.
  const broken: Log = {
    ...log,
    get length() {
      return 5;
    },
    get contiguousLength() {
      return 5;
    },
    async get() {
      throw new Error('gone');
    },
  };
  const stillRevoked = new RevokedMembers();
  await stillRevoked.follow(log, ROOT_DID);
  await stillRevoked.follow(broken, ROOT_DID);
  // Whatever it had read before is still refused; a failed read is not an
  // un-revocation.
  assert.equal(stillRevoked.has(MEMBER), true);
});

test('closing is not un-revoking', async () => {
  const { log } = holeyLog();
  await publishRevocation(log, await revoke(MEMBER, 10));
  const revoked = new RevokedMembers();
  await revoked.follow(log, ROOT_DID);

  revoked.stop();
  assert.equal(revoked.has(MEMBER), true);
  // And catching up on a stopped follower is a no-op rather than a throw.
  await revoked.catchUp();
  assert.equal(revoked.has(MEMBER), true);
});

test('an admin knows who it revoked before the log has been read back', async () => {
  const { log } = holeyLog();
  const revoked = new RevokedMembers();
  await revoked.follow(log, ROOT_DID);

  const revocation = await revoke(MEMBER, 10);
  revoked.add(revocation);
  assert.equal(revoked.has(MEMBER), true, 'an admin that revokes and is connected to at once must refuse');
  assert.deepEqual(revoked.list().map((r) => r.subject), [MEMBER]);
});

test('the earliest revocation of a device is the one kept', async () => {
  const { log } = holeyLog();
  await publishRevocation(log, await revoke(MEMBER, 10));
  await publishRevocation(log, await revoke(MEMBER, 99));

  const revoked = new RevokedMembers();
  await revoked.follow(log, ROOT_DID);
  assert.deepEqual(revoked.list().map((r) => r.at), [10], 'a later block must not restate when it happened');
});

test('a block signed by someone else revokes nobody', async () => {
  const { log } = holeyLog();
  // Someone else's workspace revoking their own membership for MEMBER: valid there, nothing here.
  await publishRevocation(log, await revokeBy(new Uint8Array(32).fill(9), MEMBER, 10));
  await publishRevocation(log, await revoke(OTHER, 20));

  const revoked = new RevokedMembers();
  await revoked.follow(log, ROOT_DID);
  assert.equal(revoked.has(MEMBER), false, 'a forged revocation removed a member');
  assert.equal(revoked.has(OTHER), true, 'one bad block stopped a real revocation being read');
});

test('a log carrying something else entirely is not mistaken for revocations', async () => {
  const { log } = holeyLog();
  await log.append(b4a.from('not a record at all'));
  await log.append(b4a.from(JSON.stringify({ kind: 'workspace/key-delivery@1', envelope: {} })));
  await publishRevocation(log, await revoke(MEMBER, 10));

  const revoked = new RevokedMembers();
  await revoked.follow(log, ROOT_DID);
  assert.equal(revoked.has(MEMBER), true);
  assert.equal(revoked.list().length, 1);
});
