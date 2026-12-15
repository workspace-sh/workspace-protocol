// A live share's grant and requests as UCAN 1.0 (workspace-protocol#141 row 14):
// the chain runs workspace root → member → guest, every request is an
// invocation for {share, path}, and the serving member refuses anything else.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { containerDecode, containerEncode, delegate, invocationContainer, invoke, principalFromSeed, readDelegation, replayStore } from '@workspace.sh/ucan-boundary';

import { checkGuestRequest, guestRequest, issueGuestGrant, readGuestGrant, SHARE_EDIT } from '../src/share/grant.ts';

const seed = (n: number) => new Uint8Array(32).fill(n);

async function setup(access: 'view' | 'edit') {
  const root = await principalFromSeed(seed(1));
  const member = await principalFromSeed(seed(2));
  const guestSeed = seed(3);
  const guest = (await principalFromSeed(guestSeed)).did();
  const membership = await delegate({ issuer: root, audience: member.did(), subject: root.did(), cmd: '/workspace/files' });
  const grant = await issueGuestGrant({
    member,
    membership: containerEncode([membership.bytes], 'bytes'),
    rootDid: root.did(),
    guest,
    share: 's1',
    access,
    expiresAt: Date.now() + 3_600_000,
  });
  return { root, member, guest, guestSeed, grant };
}

test('a guest reads within its share, and nothing else passes', async () => {
  const { root, guest, guestSeed, grant } = await setup('view');
  assert.deepEqual(await readGuestGrant(grant, guestSeed), { rootDid: root.did(), access: 'view' });
  const store = replayStore();
  const check = (inv: Uint8Array, over: Partial<{ share: string; op: string; path: string; guest: string }> = {}) =>
    checkGuestRequest(inv, {
      rootDid: root.did(),
      guest: (over.guest ?? guest) as typeof guest,
      share: over.share ?? 's1',
      op: over.op ?? 'read',
      path: over.path ?? 'notes/plan.md',
      replayStore: store,
    });
  const request = () => guestRequest({ grant, guestSeed, share: 's1', op: 'read', path: 'notes/plan.md' });

  const inv = await request();
  const ok = await check(inv);
  assert.equal(ok.ok, true);
  assert.ok(ok.ok && ok.expiresAt !== null && ok.expiresAt > Date.now());

  assert.equal((await check(inv)).ok, false, 'a copied request is refused');
  assert.equal((await check(await request(), { path: 'notes/other.md' })).ok, false, 'another path');
  assert.equal((await check(await request(), { share: 's2' })).ok, false, 'another share');
  const other = (await principalFromSeed(seed(9))).did();
  assert.equal((await check(await request(), { guest: other })).ok, false, 'not this connection’s guest');
  // A request for another share can't even be made: the grant's policy names this one.
  await assert.rejects(guestRequest({ grant, guestSeed, share: 's2', op: 'read', path: 'x' }), /invalid arguments/);
});

test('a view link cannot write; an edit link can, and a revoked guest grant stops it', async () => {
  const view = await setup('view');
  await assert.rejects(guestRequest({ grant: view.grant, guestSeed: view.guestSeed, share: 's1', op: 'write', path: 'a.md' }), /can only view/);

  const edit = await setup('edit');
  assert.equal((await readGuestGrant(edit.grant, edit.guestSeed)).access, 'edit');
  const inv = await guestRequest({ grant: edit.grant, guestSeed: edit.guestSeed, share: 's1', op: 'write', path: 'a.md' });
  const base = { rootDid: edit.root.did(), guest: edit.guest, share: 's1', op: 'write', path: 'a.md' };
  assert.equal((await checkGuestRequest(inv, { ...base, replayStore: replayStore() })).ok, true);

  // Unshared: the guest's edit delegation is revoked, and its requests are refused.
  const delegations = await Promise.all(containerDecode(edit.grant).map(readDelegation));
  const editCid = delegations.find((d) => d.cmd === SHARE_EDIT)!.cid;
  const again = await guestRequest({ grant: edit.grant, guestSeed: edit.guestSeed, share: 's1', op: 'write', path: 'a.md' });
  const refused = await checkGuestRequest(again, { ...base, replayStore: replayStore(), isRevoked: (cid) => cid === editCid });
  assert.equal(refused.ok, false);
});

test('a guest’s key passes nothing on, not even to itself', async () => {
  const { root, guest, guestSeed, grant } = await setup('view');
  const key = await principalFromSeed(guestSeed);
  const held = await Promise.all(containerDecode(grant).map(readDelegation));
  const proofs = [held.find((d) => d.issuer === root.did())!, held.find((d) => d.audience === guest)!];
  const args = { share: 's1', path: 'a.md' };
  const ask = async (hops: typeof proofs) =>
    checkGuestRequest(invocationContainer(await invoke({ issuer: key, subject: root.did(), cmd: '/workspace/files/read', args, proofs: [...proofs, ...hops], ttl: 60 })), {
      rootDid: root.did(),
      guest,
      share: 's1',
      op: 'read',
      path: 'a.md',
      replayStore: replayStore(),
    });
  assert.equal((await ask([])).ok, true);
  const hop = await delegate({ issuer: key, audience: guest, subject: root.did(), cmd: '/workspace/files/read', policy: [['like', '.path', '*a*']], expiration: null });
  const refused = await ask([hop]);
  assert.ok(!refused.ok);
  assert.match(refused.error, /does not accept/);
});

// Only a role that shares makes links (docs/permissions/roles-and-sharing.md § Grants):
// a Viewer's chain reads, but no link may run through it, made here or anywhere.
for (const [who, cmds, may] of [
  ['a Viewer', ['/workspace/files/read'], false],
  ['a member holding only managing', ['/workspace/manage', '/workspace/files/read'], false],
  ['a Collaborator', ['/workspace/files'], true],
  ['a member holding managing and files', ['/workspace/manage', '/workspace/files'], true],
  ['an Admin', ['/workspace'], true],
] as const) {
  test(`${who} ${may ? 'makes a' : 'makes no'} link, and a link through it ${may ? 'is answered' : 'is refused'}`, async () => {
    const root = await principalFromSeed(seed(1));
    const member = await principalFromSeed(seed(2));
    const guestSeed = seed(3);
    const guest = (await principalFromSeed(guestSeed)).did();
    const held = await Promise.all(cmds.map((cmd) => delegate({ issuer: root, audience: member.did(), subject: root.did(), cmd })));
    const membership = containerEncode(held.map((d) => d.bytes), 'bytes');
    const make = () =>
      issueGuestGrant({ member, membership, rootDid: root.did(), guest, share: 's1', access: 'view', expiresAt: Date.now() + 3_600_000 });
    if (may) await make();
    else await assert.rejects(make(), /can’t make links/);

    // Built by hand, as a modified client would: the serving member still refuses it.
    const policy = [['==', '.share', 's1']];
    const toGuest = await delegate({ issuer: member, audience: guest, subject: root.did(), cmd: '/workspace/files/read', policy });
    const grant = containerEncode([...held, toGuest].map((d) => d.bytes), 'bytes');
    const inv = await guestRequest({ grant, guestSeed, share: 's1', op: 'read', path: 'notes/plan.md' });
    const checked = await checkGuestRequest(inv, { rootDid: root.did(), guest, share: 's1', op: 'read', path: 'notes/plan.md', replayStore: replayStore() });
    assert.equal(checked.ok, may, checked.ok ? 'answered' : checked.error);
  });
}
