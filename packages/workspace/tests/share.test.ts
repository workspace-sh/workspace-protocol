import { test } from 'node:test';
import assert from 'node:assert/strict';

import { KNOWN_RELAYS, ShareScope, cleanPath, decodeShareLink, encodeShareLink, formMeetOf, shareUrl } from '../src/share/index.ts';

// What a short link carries (workspace-protocol#197): the relay, the link's own key, the guest's seed and the share's id.
const link = {
  relay: 'wss://relay.example',
  hostKey: new Uint8Array(32).fill(1),
  guestSeed: new Uint8Array(32).fill(2),
  id: 'ab'.repeat(16),
};

test('a share link reads back as it was written, from any of its forms, and leaves out what comes over the connection', () => {
  const value = encodeShareLink(link);
  assert.match(value, /^[ybndrfg8ejkmcpqxot1uwisza345h769]+$/);
  for (const form of [value, `share=${value}`, `#share=${value}&doc=notes/a.md`, shareUrl('https://web.example/', { ...link, meet: formMeetOf(link.hostKey) })]) {
    const back = decodeShareLink(form);
    assert.deepEqual(
      { relay: back.relay, hostKey: [...back.hostKey], guestSeed: [...back.guestSeed], id: back.id, meet: [...back.meet] },
      { relay: link.relay, hostKey: [...link.hostKey], guestSeed: [...link.guestSeed], id: link.id, meet: [...formMeetOf(link.hostKey)] },
    );
    assert.equal(back.grant, undefined);
    assert.equal(back.paths, undefined);
  }
});

test('a share link on a relay every app knows is 133 characters', () => {
  const value = encodeShareLink({ ...link, relay: KNOWN_RELAYS[0]! });
  assert.equal(value.length, 133);
  assert.equal(decodeShareLink(value).relay, KNOWN_RELAYS[0]);
});

test('anything that is not a share link is refused', () => {
  const value = encodeShareLink(link);
  for (const bad of ['', 'share=!!', '#share=e30', value.slice(0, -1), `${value}y`, value.toUpperCase()]) {
    assert.throws(() => decodeShareLink(bad), bad);
  }
  assert.throws(() => encodeShareLink({ ...link, id: 'abc' }), /32 hex/);
  assert.throws(() => decodeShareLink(encodeShareLink({ ...link, relay: 'http://x' })));
});

test('a path cannot climb out, or into the workspace folder', () => {
  assert.equal(cleanPath('/notes/a.md/'), 'notes/a.md');
  assert.equal(cleanPath(''), '');
  for (const bad of ['../x', 'a/../b', 'a//b', 'a/./b', 'a\\b', '.workspace/keys', 'x/.Workspace', 'a\0b']) {
    assert.throws(() => cleanPath(bad), bad);
  }
});

test('a scope covers its paths and what is under them, and leads to them', () => {
  const scope = new ShareScope(['notes', 'docs/plan.md']);
  assert.equal(scope.covers('notes'), true);
  assert.equal(scope.covers('notes/a.md'), true);
  assert.equal(scope.covers('notesX'), false);
  assert.equal(scope.covers('docs'), false);
  assert.equal(scope.covers('docs/other.md'), false);
  assert.deepEqual(scope.leadsTo('').sort((a, b) => a.name.localeCompare(b.name)), [
    { name: 'docs', beyond: true },
    { name: 'notes', beyond: false },
  ]);
  assert.deepEqual(scope.leadsTo('docs'), [{ name: 'plan.md', beyond: false }]);
  assert.deepEqual(scope.leadsTo('elsewhere'), []);
  assert.throws(() => new ShareScope(['']), /whole workspace/, 'a whole workspace is never shared by link');
  assert.throws(() => new ShareScope(['notes', '/']), /whole workspace/);
});

test('a scope follows what it covers when that moves, and nothing else', () => {
  const scope = new ShareScope(['notes', 'docs/plan.md']);
  assert.deepEqual(scope.moved('docs/plan.md', 'docs/Plan.textbundle')?.paths, ['notes', 'docs/Plan.textbundle']);
  assert.deepEqual(scope.moved('notes', 'archive/notes')?.paths, ['archive/notes', 'docs/plan.md']);
  // Something inside a covered folder moving within it changes nothing.
  assert.equal(scope.moved('notes/a.md', 'notes/b.md'), null);
  assert.equal(scope.moved('docs/other.md', 'docs/plan.md'), null);
  assert.equal(scope.moved('notesX', 'elsewhere'), null);
  assert.throws(() => scope.moved('notes', '../out'));
});

test("the browser's ed25519 scalar multiplication matches libsodium's", async () => {
  const sodium = (await import('sodium-universal')).default;
  const { scalarmultEd25519Noclamp } = await import('../src/share/sodium-browser.ts');
  for (let i = 0; i < 20; i++) {
    const pk = new Uint8Array(32);
    const sk = new Uint8Array(64);
    sodium.crypto_sign_keypair(pk, sk);
    const scalar = new Uint8Array(32);
    sodium.randombytes_buf(scalar);
    scalar[0]! &= 248;
    scalar[31]! &= 127;
    scalar[31]! |= 64;
    const native = new Uint8Array(32);
    sodium.crypto_scalarmult_ed25519_noclamp(native, scalar, pk);
    const ours = new Uint8Array(32);
    scalarmultEd25519Noclamp(ours, scalar, pk);
    assert.deepEqual(ours, native);
  }
  // A point of small order is refused, as libsodium refuses it.
  const small = new Uint8Array(32);
  small[0] = 1;
  assert.throws(() => scalarmultEd25519Noclamp(new Uint8Array(32), new Uint8Array(32).fill(9), small));
});
