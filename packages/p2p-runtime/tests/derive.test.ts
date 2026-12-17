// A seed for one workspace (src/derive.ts; workspace-protocol#208).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hkdfSync } from 'node:crypto';

import { didFromSeed } from '../src/did.ts';
import { workspaceSeed } from '../src/derive.ts';

const seed = new Uint8Array(32).fill(7);
const A = didFromSeed(new Uint8Array(32).fill(1));
const B = didFromSeed(new Uint8Array(32).fill(2));

test('the same seed and workspace give the same key, and it is HKDF-SHA256 as stated', () => {
  const once = workspaceSeed(seed, A, 'device');
  assert.deepEqual(workspaceSeed(seed, A, 'device'), once);
  const expected = new Uint8Array(hkdfSync('sha256', seed, new Uint8Array(0), `workspace-sh/device/v1\n${A}`, 32));
  assert.deepEqual(once, expected);
});

test('each workspace, each purpose and each seed gives a key unlike the others and unlike the seed’s own', () => {
  const dids = [
    didFromSeed(seed),
    didFromSeed(workspaceSeed(seed, A, 'device')),
    didFromSeed(workspaceSeed(seed, B, 'device')),
    didFromSeed(workspaceSeed(seed, A, 'person')),
    didFromSeed(workspaceSeed(new Uint8Array(32).fill(8), A, 'device')),
  ];
  assert.equal(new Set(dids).size, dids.length);
});

test('a seed that isn’t 32 bytes, or a workspace not named by a did:key, is refused', () => {
  assert.throws(() => workspaceSeed(new Uint8Array(16), A, 'device'), /32 bytes/);
  assert.throws(() => workspaceSeed(seed, 'workspace://v1/abc', 'device'), /did:key/);
});
