// checkChain with `policies: false` (src/index.ts): a grant limited by a
// policy (a path) is held and handed on whole, its policy checked only when
// it is used.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { checkChain, delegate, principalFromSeed } from '../src/index.ts';

const seed = (n: number) => new Uint8Array(32).fill(n);

test('a path-limited grant is held without a path, and used only within it', async () => {
  const root = await principalFromSeed(seed(1));
  const bob = await principalFromSeed(seed(2));
  const carol = await principalFromSeed(seed(3));
  const policy = [['like', '.path', 'Projects/*']];
  const grant = await delegate({ issuer: root, audience: bob.did(), subject: root.did(), cmd: '/workspace/files', policy });
  const held = { holder: bob.did(), subject: root.did(), now: 0 } as const;

  // As held: no arguments to check it against.
  assert.equal((await checkChain([grant], { ...held, cmd: '/workspace/files' })).ok, false, 'a policy with no path fails');
  assert.equal((await checkChain([grant], { ...held, cmd: '/workspace/files', policies: false })).ok, true);
  // As used: the policy decides.
  assert.equal((await checkChain([grant], { ...held, cmd: '/workspace/files/edit', args: { path: 'Projects/a.md' } })).ok, true);
  assert.equal((await checkChain([grant], { ...held, cmd: '/workspace/files/edit', args: { path: 'Notes/a.md' } })).ok, false);

  // Everything else is still checked.
  assert.equal((await checkChain([grant], { ...held, holder: carol.did(), cmd: '/workspace/files', policies: false })).ok, false, 'another holder');
  assert.equal((await checkChain([grant], { ...held, cmd: '/workspace/manage', policies: false })).ok, false, 'a command it does not grant');
  const onward = await delegate({ issuer: carol, audience: bob.did(), subject: root.did(), cmd: '/workspace/files' });
  assert.equal((await checkChain([grant, onward], { ...held, cmd: '/workspace/files', policies: false })).ok, false, 'a broken link');
  // Passed on whole to another device (a powerline link, no subject of its own), as a member links its devices.
  const passed = await delegate({ issuer: bob, audience: carol.did(), subject: null, cmd: '/workspace/files' });
  assert.equal((await checkChain([grant, passed], { ...held, holder: carol.did(), cmd: '/workspace/files', policies: false })).ok, true);
  const wider = await delegate({ issuer: bob, audience: carol.did(), subject: root.did(), cmd: '/workspace' });
  assert.equal((await checkChain([grant, wider], { ...held, holder: carol.did(), cmd: '/workspace', policies: false })).ok, false, 'a wider command below a narrower one');
});
