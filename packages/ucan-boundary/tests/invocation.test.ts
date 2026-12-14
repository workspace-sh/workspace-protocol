// UCAN 1.0 through the boundary: delegations, invocations checked with their
// proofs from a container, policies on arguments, revocation and replay.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { encode as encodeEnvelope, sign as signEnvelope } from 'iso-ucan/envelope';
import { CID } from 'multiformats/cid';

import {
  checkInvocation,
  checkRevocation,
  containerDecode,
  containerEncode,
  delegate,
  generatePrincipal,
  invocationContainer,
  invoke,
  readChains,
  readDelegation,
  replayStore,
  revoke,
  type Did,
  type Principal,
} from '../src/index.ts';

const now = () => Math.floor(Date.now() / 1000);

/** A workspace root, a member it admits, and a guest the member shares with. */
async function people(): Promise<{ root: Principal; member: Principal; guest: Principal; other: Principal }> {
  const [root, member, guest, other] = await Promise.all([generatePrincipal(), generatePrincipal(), generatePrincipal(), generatePrincipal()]);
  return { root: root!, member: member!, guest: guest!, other: other! };
}

async function membership(root: Principal, member: Principal, exp: number | null = null) {
  return delegate({ issuer: root, audience: member.did(), subject: root.did(), cmd: '/workspace', expiration: exp });
}

async function connect(member: Principal, root: Principal, acceptor: Did, proofs: Awaited<ReturnType<typeof membership>>[], ttl = 30) {
  return invoke({ issuer: member, audience: acceptor, subject: root.did(), cmd: '/workspace/connect', proofs, ttl });
}

test('a member connects: its invocation, proven by its membership, is accepted by another member', async () => {
  const { root, member, other } = await people();
  const proof = await membership(root, member);
  const inv = await connect(member, root, other.did(), [proof]);
  const result = await checkInvocation(invocationContainer(inv), { audience: other.did(), subject: root.did(), cmd: '/workspace/connect', maxTtl: 60 });
  assert.equal(result.ok, true, result.ok ? '' : result.error);
  assert.ok(result.ok);
  assert.equal(result.invocation.issuer, member.did());
  assert.deepEqual(result.holders, [root.did(), member.did()]);
});

test('the root connects on its own authority, with no proofs', async () => {
  const { root, member } = await people();
  const inv = await invoke({ issuer: root, audience: member.did(), subject: root.did(), cmd: '/workspace/connect', ttl: 30 });
  const result = await checkInvocation(invocationContainer(inv), { audience: member.did(), subject: root.did(), cmd: '/workspace/connect' });
  assert.equal(result.ok, true, result.ok ? '' : result.error);
});

test('refused: an invocation for another executor', async () => {
  const { root, member, other, guest } = await people();
  const inv = await connect(member, root, other.did(), [await membership(root, member)]);
  const result = await checkInvocation(invocationContainer(inv), { audience: guest.did(), subject: root.did(), cmd: '/workspace/connect' });
  assert.equal(result.ok, false);
});

test('refused: an invocation about another workspace', async () => {
  const { root, member, other } = await people();
  const inv = await connect(member, root, other.did(), [await membership(root, member)]);
  const result = await checkInvocation(invocationContainer(inv), { audience: other.did(), subject: other.did(), cmd: '/workspace/connect' });
  assert.equal(result.ok, false);
});

test('refused: a chain not rooted in the subject (a stranger delegates what it does not hold)', async () => {
  const { root, member, other } = await people();
  const forged = await delegate({ issuer: other, audience: member.did(), subject: root.did(), cmd: '/workspace' });
  // invoke() checks the proofs as it's made: a forged chain can't even be signed into an invocation.
  await assert.rejects(() => connect(member, root, other.did(), [forged]));
});

test('refused: a tampered invocation (its signature no longer covers it)', async () => {
  const { root, member, other } = await people();
  const inv = await connect(member, root, other.did(), [await membership(root, member)]);
  const bytes = new Uint8Array(inv.bytes);
  bytes[bytes.length - 3] = bytes[bytes.length - 3]! ^ 0xff;
  const tampered = containerEncode([bytes, ...inv.proofs.map((p) => p.bytes)], 'bytes');
  const result = await checkInvocation(tampered, { audience: other.did(), subject: root.did(), cmd: '/workspace/connect' });
  assert.equal(result.ok, false);
});

test('refused: an expired membership, an expired invocation, one living too long', async () => {
  const { root, member, other } = await people();
  const t = now();
  const short = await membership(root, member, t + 10);
  const inv = await connect(member, root, other.did(), [short]);
  const later = await checkInvocation(invocationContainer(inv), { audience: other.did(), subject: root.did(), cmd: '/workspace/connect', now: t + 3600 });
  assert.equal(later.ok, false);

  const long = await invoke({ issuer: member, audience: other.did(), subject: root.did(), cmd: '/workspace/connect', proofs: [await membership(root, member)], ttl: 3600 });
  const capped = await checkInvocation(invocationContainer(long), { audience: other.did(), subject: root.did(), cmd: '/workspace/connect', maxTtl: 60 });
  assert.equal(capped.ok, false);
});

test('refused: a membership not yet valid', async () => {
  const { root, member, other } = await people();
  const t = now();
  const future = await delegate({ issuer: root, audience: member.did(), subject: root.did(), cmd: '/workspace', notBefore: t + 3600 });
  const inv = await invoke({ issuer: member, audience: other.did(), subject: root.did(), cmd: '/workspace/connect', proofs: [future], expiration: t + 7230, now: t + 7200 });
  const result = await checkInvocation(invocationContainer(inv), { audience: other.did(), subject: root.did(), cmd: '/workspace/connect', now: t });
  assert.equal(result.ok, false);
});

test('refused: the same invocation twice (replay)', async () => {
  const { root, member, other } = await people();
  const inv = await connect(member, root, other.did(), [await membership(root, member)]);
  const store = replayStore();
  const opts = { audience: other.did(), subject: root.did(), cmd: '/workspace/connect', replayStore: store };
  assert.equal((await checkInvocation(invocationContainer(inv), opts)).ok, true);
  assert.equal((await checkInvocation(invocationContainer(inv), opts)).ok, false);
});

test('refused: a revoked membership', async () => {
  const { root, member, other } = await people();
  const proof = await membership(root, member);
  const inv = await connect(member, root, other.did(), [proof]);
  const revoked = new Set([proof.cid]);
  const result = await checkInvocation(invocationContainer(inv), { audience: other.did(), subject: root.did(), cmd: '/workspace/connect', isRevoked: (cid) => revoked.has(cid) });
  assert.equal(result.ok, false);
});

test('refused: another command than the one served, and a command the chain does not cover', async () => {
  const { root, member, other } = await people();
  const read = await delegate({ issuer: root, audience: member.did(), subject: root.did(), cmd: '/workspace/read' });
  await assert.rejects(() => invoke({ issuer: member, audience: other.did(), subject: root.did(), cmd: '/workspace/write', proofs: [read], args: { path: 'a.md' } }));
  const inv = await invoke({ issuer: member, audience: other.did(), subject: root.did(), cmd: '/workspace/read', proofs: [read], args: { path: 'a.md' } });
  const result = await checkInvocation(invocationContainer(inv), { audience: other.did(), subject: root.did(), cmd: '/workspace/write' });
  assert.equal(result.ok, false);
});

test('a share: workspace → member → guest, narrowed by path policy; a path outside it is refused', async () => {
  const { root, member, guest, other } = await people();
  const mine = await membership(root, member);
  const grant = await delegate({
    issuer: member,
    audience: guest.did(),
    subject: root.did(),
    cmd: '/workspace/read',
    policy: [['or', [['==', '.path', 'Notes/Plan.md'], ['like', '.path', 'Notes/Plan.assets/*']]]],
  });
  const read = (path: string) => invoke({ issuer: guest, audience: other.did(), subject: root.did(), cmd: '/workspace/read', proofs: [mine, grant], args: { path } });
  const opts = { audience: other.did(), subject: root.did(), cmd: '/workspace/read' };

  const ok = await checkInvocation(invocationContainer(await read('Notes/Plan.md')), opts);
  assert.equal(ok.ok, true, ok.ok ? '' : ok.error);
  assert.ok(ok.ok);
  assert.deepEqual(ok.holders, [root.did(), member.did(), guest.did()]);
  assert.equal((await checkInvocation(invocationContainer(await read('Notes/Plan.assets/a.png')), opts)).ok, true);
  await assert.rejects(() => read('Notes/Other.md'));
  // A write on a read grant can't be made.
  await assert.rejects(() => invoke({ issuer: guest, audience: other.did(), subject: root.did(), cmd: '/workspace/write', proofs: [mine, grant], args: { path: 'Notes/Plan.md' } }));
});

test('a powerline delegation (no subject) is honoured for the subject its issuer holds', async () => {
  const { root, member, guest, other } = await people();
  const mine = await membership(root, member);
  const powerline = await delegate({ issuer: member, audience: guest.did(), subject: null, cmd: '/workspace/read' });
  const inv = await invoke({ issuer: guest, audience: other.did(), subject: root.did(), cmd: '/workspace/read', proofs: [mine, powerline], args: { path: 'x.md' } });
  const result = await checkInvocation(invocationContainer(inv), { audience: other.did(), subject: root.did(), cmd: '/workspace/read' });
  assert.equal(result.ok, true, result.ok ? '' : result.error);
});

test('revocation: an issuer in the chain revokes, with its path witness', async () => {
  const { root, member, guest } = await people();
  const mine = await membership(root, member);
  const grant = await delegate({ issuer: member, audience: guest.did(), subject: root.did(), cmd: '/workspace/read' });

  const byMember = await checkRevocation(await revoke({ issuer: member, path: [grant] }));
  assert.deepEqual(byMember, { ok: true, revoked: grant.cid, revoker: member.did(), audience: guest.did(), subject: root.did(), meta: {} });
  const said = await checkRevocation(await revoke({ issuer: member, path: [grant], meta: { at: 1765000000 } }));
  assert.ok(said.ok);
  assert.deepEqual(said.meta, { at: 1765000000 });

  // The root revokes the guest's grant through the member's membership.
  const byRoot = await checkRevocation(await revoke({ issuer: root, path: [mine, grant] }));
  assert.equal(byRoot.ok, true, byRoot.ok ? '' : byRoot.error);

  // The root revokes a membership it issued.
  const member0 = await checkRevocation(await revoke({ issuer: root, path: [mine] }));
  assert.equal(member0.ok, true);
});

test('revocation: refused from someone not in the chain, or with a broken path', async () => {
  const { root, member, guest, other } = await people();
  const mine = await membership(root, member);
  const grant = await delegate({ issuer: member, audience: guest.did(), subject: root.did(), cmd: '/workspace/read' });
  await assert.rejects(() => revoke({ issuer: other, path: [grant] }));
  // A container whose path skips a link: the root claims the grant directly.
  const forged = await revoke({ issuer: root, path: [mine, grant] });
  const tokens = containerDecode(forged).filter((t) => !Buffer.from(t).equals(Buffer.from(mine.bytes)));
  const result = await checkRevocation(containerEncode(tokens, 'bytes'));
  assert.equal(result.ok, false);
});

test('containers: bytes and text round-trip, sorted and without duplicates', async () => {
  const { root, member } = await people();
  const a = await membership(root, member);
  const b = await membership(root, member);
  const bytes = containerEncode([b.bytes, a.bytes, a.bytes], 'bytes');
  assert.equal(bytes[0], 0x40);
  assert.equal(containerDecode(bytes).length, 2);
  const text = containerEncode([a.bytes, b.bytes], 'text');
  assert.equal(text[0], 'C');
  const back = containerDecode(text);
  assert.equal(back.length, 2);
  const cids = (await Promise.all(back.map(readDelegation))).map((d) => d.cid).sort();
  assert.deepEqual(cids, [a.cid, b.cid].sort());
  assert.throws(() => containerDecode(new Uint8Array([0x4d, 1, 2])));
});

test('a held chain: read back in order from a container, and checked for its holder', async () => {
  const { root, member, guest } = await people();
  const mine = await membership(root, member);
  const passed = await delegate({ issuer: member, audience: guest.did(), subject: root.did(), cmd: '/workspace' });
  const { chainContainer, readChain, checkChain } = await import('../src/index.ts');
  const chain = await readChain(chainContainer([passed, mine]));
  assert.deepEqual(chain.map((d) => d.cid), [mine.cid, passed.cid]);
  assert.deepEqual(await checkChain(chain, { holder: guest.did(), subject: root.did(), cmd: '/workspace/connect' }), { ok: true });
  assert.equal((await checkChain(chain, { holder: member.did(), subject: root.did(), cmd: '/workspace/connect' })).ok, false);
  assert.equal((await checkChain(chain, { holder: guest.did(), subject: guest.did(), cmd: '/workspace/connect' })).ok, false);
  assert.equal((await checkChain(chain, { holder: guest.did(), subject: root.did(), cmd: '/workspace/connect', isRevoked: (cid) => cid === mine.cid })).ok, false);
  await assert.rejects(() => readChain(chainContainer([passed])));
});

test('a membership of several commands: one chain each, and the one that grants a command found', async () => {
  const { root, member, guest } = await people();
  const { chainContainer, readChains, chainFor } = await import('../src/index.ts');
  const read = await delegate({ issuer: root, audience: member.did(), subject: root.did(), cmd: '/workspace/read' });
  const edit = await delegate({ issuer: root, audience: member.did(), subject: root.did(), cmd: '/workspace/edit' });
  const passedRead = await delegate({ issuer: member, audience: guest.did(), subject: root.did(), cmd: '/workspace/read' });
  const passedEdit = await delegate({ issuer: member, audience: guest.did(), subject: root.did(), cmd: '/workspace/edit' });
  const chains = await readChains(chainContainer([read, edit, passedRead, passedEdit]));
  assert.equal(chains.length, 2);
  assert.deepEqual(chainFor(chains, '/workspace/read/connect')!.map((d) => d.cid), [read.cid, passedRead.cid]);
  assert.deepEqual(chainFor(chains, '/workspace/edit/join')!.map((d) => d.cid), [edit.cid, passedEdit.cid]);
  assert.equal(chainFor(chains, '/workspace/members/add'), undefined);
  // An admin's one delegation covers everything.
  const admin = await readChains(chainContainer([await delegate({ issuer: root, audience: member.did(), subject: root.did(), cmd: '/workspace' })]));
  assert.ok(chainFor(admin, '/workspace/members/add'));
});

test('accept: a delegation the caller could never take is refused before anything is checked', async () => {
  const { root, member, other } = await people();
  const proof = await membership(root, member);
  const inv = await connect(member, root, other.did(), [proof]);
  const check = (accept: (c: { audience: unknown; cmd: unknown }) => boolean, container = invocationContainer(inv)) =>
    checkInvocation(container, { audience: other.did(), subject: root.did(), cmd: '/workspace/connect', accept });
  const asked: unknown[] = [];
  assert.equal((await check((c) => asked.push([c.audience, c.cmd]) > 0)).ok, true);
  assert.deepEqual(asked, [[member.did(), '/workspace']]);
  // It only refuses: letting a chain that doesn't check through changes nothing.
  assert.equal((await check(() => true, invocationContainer(await connect(other, other, other.did(), [])))).ok, false);

  // One extra delegation among good ones is enough to refuse the container.
  const extra = await delegate({ issuer: other, audience: member.did(), subject: other.did(), cmd: '/x' });
  const refused = await check((c) => c.cmd !== '/x', containerEncode([inv.bytes, proof.bytes, extra.bytes], 'bytes'));
  assert.deepEqual(refused, { ok: false, error: 'a delegation this caller does not accept' });
  await assert.rejects(readChains(containerEncode([proof.bytes], 'bytes'), { accept: () => false }), /does not accept/);
  assert.equal((await readChains(containerEncode([proof.bytes], 'bytes'), { accept: () => true })).length, 1);
});

/**
 * An invocation as a stranger could write it: signed, its proofs not checked
 * first as `invoke` does.
 */
async function unchecked(issuer: Principal, payload: { aud: Did; sub: Did; cmd: string; args?: Record<string, unknown>; prf: Awaited<ReturnType<typeof delegate>>[] }): Promise<Uint8Array> {
  const { signature, signaturePayload } = await signEnvelope({
    spec: 'inv',
    signer: issuer._signer,
    payload: {
      iss: issuer.did(),
      sub: payload.sub,
      aud: payload.aud,
      cmd: payload.cmd,
      args: payload.args ?? {},
      nonce: crypto.getRandomValues(new Uint8Array(12)),
      exp: now() + 30,
      prf: payload.prf.map((d) => CID.parse(d.cid)),
    },
  } as never);
  return containerEncode([encodeEnvelope({ signature, signaturePayload }), ...payload.prf.map((d) => d.bytes)], 'bytes');
}

// Evaluating a policy can be made slow, so who may have one evaluated matters.
// The policy here is one no arguments satisfy: the error says whether it was.
const NEVER = [['==', '.never', 1]];
const EVALUATED = /invalid arguments/;

test('a stranger’s policy is never evaluated: their chain is refused for where it starts', async () => {
  const { root, other, guest } = await people();
  const own = await delegate({ issuer: other, audience: other.did(), subject: other.did(), cmd: '/workspace', policy: NEVER, expiration: null });
  for (const sub of [root.did(), other.did()]) {
    const result = await checkInvocation(await unchecked(other, { aud: guest.did(), sub, cmd: '/workspace/connect', prf: [own] }), {
      audience: guest.did(),
      subject: root.did(),
      cmd: '/workspace/connect',
    });
    assert.ok(!result.ok);
    assert.doesNotMatch(result.error, EVALUATED);
    assert.match(result.error, sub === root.did() ? /was not issued by/ : /is about/);
  }
});

test('a policy added below someone’s real delegation is not evaluated for a command that delegation doesn’t cover', async () => {
  const { root, guest, other } = await people();
  const read = await delegate({ issuer: root, audience: guest.did(), subject: root.did(), cmd: '/workspace/files/read/form', expiration: null });
  const hop = await delegate({ issuer: guest, audience: guest.did(), subject: root.did(), cmd: '/workspace', policy: NEVER, expiration: null });
  const result = await checkInvocation(await unchecked(guest, { aud: other.did(), sub: root.did(), cmd: '/workspace/files/read/connect', prf: [read, hop] }), {
    audience: other.did(),
    subject: root.did(),
    cmd: '/workspace/files/read/connect',
  });
  assert.ok(!result.ok);
  assert.match(result.error, /does not cover/);
});

test('noArgs: a delegation narrowed by an argument can’t be used for a command that takes none', async () => {
  const { root, guest, other } = await people();
  const link = await delegate({ issuer: root, audience: guest.did(), subject: root.did(), cmd: '/workspace/files/read', policy: [['==', '.share', 's1']], expiration: null });
  const cmd = '/workspace/files/read/connect';
  const opts = { audience: other.did(), subject: root.did(), cmd, noArgs: true };
  const named = await checkInvocation(await unchecked(guest, { aud: other.did(), sub: root.did(), cmd, args: { share: 's1' }, prf: [link] }), opts);
  assert.ok(!named.ok);
  assert.match(named.error, /takes no arguments/);
  const bare = await checkInvocation(await unchecked(guest, { aud: other.did(), sub: root.did(), cmd, prf: [link] }), opts);
  assert.ok(!bare.ok);
  assert.match(bare.error, EVALUATED);
});
