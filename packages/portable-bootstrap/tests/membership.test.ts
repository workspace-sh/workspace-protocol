// Tests for topic-layer membership auth (#10) — src/membership.ts.
//
// verifyMembership is the security core of the connect-time gate: a connecting
// peer presents a `/workspace/files/read/connect` UCAN invocation, proven by its
// membership chain. These tests hammer the rejection paths, because that's
// where the security lives: a valid member must be accepted, and every flavour
// of invalid peer — replayed, copied off another connection, revoked, expired,
// wrong root, forged, garbage — must be rejected.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { delegate, chainContainer, invocationContainer, invoke, principalFromSeed, readChain, replayStore } from '@workspace.sh/ucan-boundary';
import {
  CONNECT,
  CONNECT_TTL,
  createEnvelope,
  presentMembership,
  verifyMembership,
  workspaceIdForRoot,
  type CapabilityDescriptor,
} from '../src/index.ts';

/**
 * For a workspace with nothing revoked.
 *
 * `isRevoked` is required rather than optional, so that forgetting it cannot
 * type-check on the one path where absence would admit a revoked peer
 * (workspace-sh/workspace#548). Naming it here keeps that a statement at every
 * call site rather than a stray `() => false`.
 */
const nobodyRevoked = () => false;

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const hypercoreCrypto = require('hypercore-crypto') as any;

function seededKey(byte: number): { publicKey: Buffer; secretKey: Buffer } {
  const seed = new Uint8Array(32);
  seed.fill(byte);
  return hypercoreCrypto.keyPair(Buffer.from(seed)) as { publicKey: Buffer; secretKey: Buffer };
}

const dummyKey = new Uint8Array(32); // membership cares about the UCAN, not the wrapped key

async function person(byte: number) {
  const kp = seededKey(byte);
  return { kp, principal: await principalFromSeed(kp.secretKey.subarray(0, 32)) };
}

// A workspace root, the accepting peer, and a helper to issue a membership (a chain in a container).
async function fixture() {
  const root = await person(1);
  const acceptor = await person(9);
  const resource = `workspace://v1/${workspaceIdForRoot(root.principal.did())}`;
  const capability: CapabilityDescriptor = { can: 'workspace', with: resource };
  async function membershipFor(did: ReturnType<typeof root.principal.did>, opts: { expiration?: number; issuer?: typeof root.principal } = {}) {
    const env = await createEnvelope(
      { did, resource, key: dummyKey, role: 'viewer', ...(opts.expiration !== undefined ? { expiration: opts.expiration } : {}) },
      opts.issuer ?? root.principal,
    );
    return env.ucan;
  }
  const gate = (remotePublicKey: Uint8Array, proof: Uint8Array, extra: Partial<Parameters<typeof verifyMembership>[0]> = {}) =>
    verifyMembership({
      proof,
      remotePublicKey,
      rootDid: root.principal.did(),
      self: acceptor.principal.did(),
      replayStore: replayStore(),
      isRevoked: nobodyRevoked,
      ...extra,
    });
  return { root, acceptor, membershipFor, gate };
}

test('valid member: accepted, verdict carries the verified DID and the chain', async () => {
  const { root, acceptor, membershipFor, gate } = await fixture();
  const member = await person(2);
  const proof = await presentMembership({
    self: member.principal,
    membership: await membershipFor(member.principal.did()),
    rootDid: root.principal.did(),
    remotePublicKey: acceptor.kp.publicKey,
  });
  const verdict = await gate(member.kp.publicKey, proof);
  assert.equal(verdict.ok, true, verdict.reason);
  assert.equal(verdict.did, member.principal.did());
  assert.deepEqual(verdict.holders, [root.principal.did(), member.principal.did()]);
});

test('the root connects on its own authority', async () => {
  const { root, acceptor, membershipFor, gate } = await fixture();
  const proof = await presentMembership({
    self: root.principal,
    membership: await membershipFor(root.principal.did()),
    rootDid: root.principal.did(),
    remotePublicKey: acceptor.kp.publicKey,
  });
  assert.equal((await gate(root.kp.publicKey, proof)).ok, true);
});

test('copied: member A’s invocation presented on a connection authenticated as B is rejected', async () => {
  const { root, acceptor, membershipFor, gate } = await fixture();
  const a = await person(2);
  const b = await person(3);
  const proof = await presentMembership({ self: a.principal, membership: await membershipFor(a.principal.did()), rootDid: root.principal.did(), remotePublicKey: acceptor.kp.publicKey });
  const verdict = await gate(b.kp.publicKey, proof);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason!, /signed by/);
});

test('replayed: the same invocation accepted once, refused the second time', async () => {
  const { root, acceptor, membershipFor, gate } = await fixture();
  const member = await person(2);
  const proof = await presentMembership({ self: member.principal, membership: await membershipFor(member.principal.did()), rootDid: root.principal.did(), remotePublicKey: acceptor.kp.publicKey });
  const store = replayStore();
  assert.equal((await gate(member.kp.publicKey, proof, { replayStore: store })).ok, true);
  assert.equal((await gate(member.kp.publicKey, proof, { replayStore: store })).ok, false);
});

test('another peer’s: an invocation naming another executor is rejected', async () => {
  const { root, membershipFor, gate } = await fixture();
  const member = await person(2);
  const elsewhere = await person(4);
  const proof = await presentMembership({ self: member.principal, membership: await membershipFor(member.principal.did()), rootDid: root.principal.did(), remotePublicKey: elsewhere.kp.publicKey });
  assert.equal((await gate(member.kp.publicKey, proof)).ok, false);
});

test('revoked: a member whose membership is revoked is rejected; another revocation does not touch it', async () => {
  const { root, acceptor, membershipFor, gate } = await fixture();
  const member = await person(2);
  const membership = await membershipFor(member.principal.did());
  const [held] = await readChain(membership);
  const proof = () => presentMembership({ self: member.principal, membership, rootDid: root.principal.did(), remotePublicKey: acceptor.kp.publicKey });
  assert.equal((await gate(member.kp.publicKey, await proof(), { isRevoked: (cid) => cid === held!.cid })).ok, false);
  assert.equal((await gate(member.kp.publicKey, await proof(), { isRevoked: (cid) => cid === 'bafy-not-this-one' })).ok, true);
});

test('revoked through: a device a revoked member vouched for is rejected too', async () => {
  const { root, acceptor, membershipFor, gate } = await fixture();
  const member = await person(2);
  const device = await person(3);
  const chain = await readChain(await membershipFor(member.principal.did()));
  const passed = await delegate({ issuer: member.principal, audience: device.principal.did(), subject: root.principal.did(), cmd: '/workspace/files/read' });
  const present = () => presentMembership({ self: device.principal, membership: chainContainer([...chain, passed]), rootDid: root.principal.did(), remotePublicKey: acceptor.kp.publicKey });
  assert.equal((await gate(device.kp.publicKey, await present())).ok, true);
  assert.equal((await gate(device.kp.publicKey, await present(), { isRevoked: (cid) => cid === chain[0]!.cid })).ok, false);
});

test('expired: a membership past its expiration is rejected', async () => {
  const { root, acceptor, membershipFor, gate } = await fixture();
  const member = await person(2);
  const t = Math.floor(Date.now() / 1000);
  const membership = await membershipFor(member.principal.did(), { expiration: t + 10 });
  const proof = await presentMembership({ self: member.principal, membership, rootDid: root.principal.did(), remotePublicKey: acceptor.kp.publicKey, now: t });
  assert.equal((await gate(member.kp.publicKey, proof, { now: t + 30 })).ok, false);
});

test('stale: an invocation older than its short life is rejected', async () => {
  const { root, acceptor, membershipFor, gate } = await fixture();
  const member = await person(2);
  const t = Math.floor(Date.now() / 1000);
  const proof = await presentMembership({ self: member.principal, membership: await membershipFor(member.principal.did()), rootDid: root.principal.did(), remotePublicKey: acceptor.kp.publicKey, now: t });
  assert.equal((await gate(member.kp.publicKey, proof, { now: t + CONNECT_TTL + 1 })).ok, false);
});

test('wrong root: a membership from someone else is rejected', async () => {
  const { root, acceptor, membershipFor, gate } = await fixture();
  const member = await person(2);
  const stranger = await person(5);
  const membership = await membershipFor(member.principal.did(), { issuer: stranger.principal });
  // The chain is rooted at the stranger: no invocation about this workspace can be made with it.
  await assert.rejects(() => presentMembership({ self: member.principal, membership, rootDid: root.principal.did(), remotePublicKey: acceptor.kp.publicKey }));
  // Nor is one about the stranger's workspace accepted here.
  const theirs = await presentMembership({ self: member.principal, membership, rootDid: stranger.principal.did(), remotePublicKey: acceptor.kp.publicKey });
  assert.equal((await gate(member.kp.publicKey, theirs)).ok, false);
});

test('garbage proof: undecodable bytes are rejected, not thrown', async () => {
  const { gate } = await fixture();
  const member = await person(2);
  const verdict = await gate(member.kp.publicKey, new Uint8Array([0x40, 1, 2, 3]));
  assert.equal(verdict.ok, false);
});

test('bad remote key: a wrong-length public key is rejected, not thrown', async () => {
  const { gate } = await fixture();
  const verdict = await gate(new Uint8Array(5), new Uint8Array([0x40]));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason!, /bad remote key/);
});

test('a live share’s link is not a membership: its key can’t connect, whatever it names', async () => {
  const { root, acceptor, gate } = await fixture();
  const link = await person(6);
  const grant = await delegate({
    issuer: root.principal,
    audience: link.principal.did(),
    subject: root.principal.did(),
    cmd: '/workspace/files/read',
    policy: [['==', '.share', 's1']],
    expiration: null,
  });
  const inv = await invoke({
    issuer: link.principal,
    audience: acceptor.principal.did(),
    subject: root.principal.did(),
    cmd: CONNECT,
    args: { share: 's1' },
    proofs: [grant],
    ttl: CONNECT_TTL,
  });
  const verdict = await gate(link.kp.publicKey, invocationContainer(inv));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason!, /takes no arguments/);
});
