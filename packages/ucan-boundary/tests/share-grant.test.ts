import { test } from 'node:test';
import assert from 'node:assert/strict';

import { checkShareGrant, generatePrincipal, issueDelegation, issueShareGrant, shareResource, toBytes } from '../src/index.ts';

test('a share grant checks out for its guest, share and access', async () => {
  const sharer = await generatePrincipal();
  const guest = await generatePrincipal();
  for (const access of ['view', 'edit'] as const) {
    const bytes = await issueShareGrant({ sharer, guest: guest.did(), id: 's1', access, expiresAt: Date.now() + 60_000 });
    const r = await checkShareGrant(bytes, { sharer: sharer.did(), guest: guest.did(), id: 's1' });
    assert.equal(r.ok, true);
    assert.equal(r.ok && r.access, access);
  }
});

test('a share grant is refused for another guest, share or sharer', async () => {
  const sharer = await generatePrincipal();
  const guest = await generatePrincipal();
  const other = await generatePrincipal();
  const bytes = await issueShareGrant({ sharer, guest: guest.did(), id: 's1', access: 'edit' });
  assert.equal((await checkShareGrant(bytes, { sharer: sharer.did(), guest: other.did(), id: 's1' })).ok, false);
  assert.equal((await checkShareGrant(bytes, { sharer: sharer.did(), guest: guest.did(), id: 's2' })).ok, false);
  assert.equal((await checkShareGrant(bytes, { sharer: other.did(), guest: guest.did(), id: 's1' })).ok, false);
  assert.equal((await checkShareGrant(new Uint8Array([1, 2, 3]), { sharer: sharer.did(), guest: guest.did(), id: 's1' })).ok, false);
});

test('an expired share grant says so', async () => {
  const sharer = await generatePrincipal();
  const guest = await generatePrincipal();
  const bytes = await issueShareGrant({ sharer, guest: guest.did(), id: 's1', access: 'view', expiresAt: Date.now() + 5_000 });
  const r = await checkShareGrant(bytes, { sharer: sharer.did(), guest: guest.did(), id: 's1', now: Date.now() + 10_000 });
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.expired, true);
});

test('a share grant passed on by its guest is refused', async () => {
  const sharer = await generatePrincipal();
  const guest = await generatePrincipal();
  const other = await generatePrincipal();
  const { fromBytes } = await import('../src/index.ts');
  const grant = await fromBytes(await issueShareGrant({ sharer, guest: guest.did(), id: 's1', access: 'edit' }));
  const passed = await issueDelegation({
    issuer: guest,
    audience: other.did(),
    capabilities: [{ can: 'share/edit', with: shareResource('s1') }],
    proofs: [grant],
  });
  const r = await checkShareGrant(await toBytes(passed), { sharer: sharer.did(), guest: other.did(), id: 's1' });
  assert.equal(r.ok, false);
});
