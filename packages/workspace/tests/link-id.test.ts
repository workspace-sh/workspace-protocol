// A workspace's id in links (src/link-id.ts; workspace-protocol#59): its root
// key in z-base-32, 52 characters, read back to the same did:key id.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { didFromSeed } from '@workspace.sh/p2p-runtime';

import { LINK_ID_LENGTH, idOfLinkId, linkIdOf } from '../src/link-id.ts';
import { rootDidFromLink } from '../src/index.ts';

test('a workspace id goes into a link as 52 z-base-32 characters and comes back the same', () => {
  for (let i = 0; i < 200; i++) {
    const id = didFromSeed(new Uint8Array(randomBytes(32))).slice('did:key:'.length);
    const written = linkIdOf(id);
    assert.equal(written.length, LINK_ID_LENGTH);
    assert.match(written, /^[ybndrfg8ejkmcpqxot1uwisza345h769]+$/);
    assert.equal(idOfLinkId(written), id);
  }
});

test('a link names its workspace either way, and nothing else reads as one', () => {
  const id = didFromSeed(new Uint8Array(32).fill(5)).slice('did:key:'.length);
  assert.equal(rootDidFromLink(`workspace://v1/${linkIdOf(id)}?name=Acme#invite=abc`), `did:key:${id}`);
  assert.equal(rootDidFromLink(`workspace://v1/${id}`), `did:key:${id}`, 'as links were written before');
  assert.equal(idOfLinkId('y'.repeat(51) + 'b'), null, 'padding bits that are not zero');
  assert.equal(idOfLinkId('0'.repeat(52)), null, 'outside the alphabet');
  assert.equal(idOfLinkId('hello'), null);
  assert.throws(() => rootDidFromLink('workspace://v1/notanid'), /not a workspace link/);
  assert.throws(() => linkIdOf('zNotAnEd25519Key'), /not a workspace id/);
});
