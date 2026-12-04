// The welcome: the manifest and attestation a member sends an admitted peer.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { keyPairFromSeed } from '@workspace.sh/p2p-runtime';
import {
  MAX_WELCOME_BYTES,
  createBundle,
  decodeWelcome,
  encodeWelcome,
  principalFromSeed,
} from '../src/index.ts';

const LOGS = { data: 'aa'.repeat(32), keyDelivery: 'bb'.repeat(32), blobs: 'cc'.repeat(32) };

async function welcomeFor(byte: number) {
  const seed = new Uint8Array(32).fill(byte);
  const root = await principalFromSeed(seed);
  const bundle = await createBundle({ root, rootSecretKey: keyPairFromSeed(seed).secretKey, recipients: [], logs: LOGS });
  return { root, welcome: { manifest: bundle.manifest, attestation: bundle.attestation } };
}

test('a welcome round-trips, checked against the root its link named', async () => {
  const { root, welcome } = await welcomeFor(1);
  const bytes = encodeWelcome(welcome);
  assert.ok(bytes.length < 4096, `a welcome is small (${bytes.length} bytes)`);
  const got = decodeWelcome(bytes, root.did());
  assert.deepEqual(got.manifest, welcome.manifest);
  assert.equal(got.manifest.logs?.data, LOGS.data);
});

test("a welcome for another workspace is refused, even a genuine one", async () => {
  const { welcome } = await welcomeFor(1);
  const { root: other } = await welcomeFor(2);
  assert.throws(() => decodeWelcome(encodeWelcome(welcome), other.did()), /another workspace/);
});

test('a welcome whose manifest points at other logs is refused', async () => {
  const { root, welcome } = await welcomeFor(1);
  const tampered = { ...welcome, manifest: { ...welcome.manifest, logs: { ...LOGS, data: 'dd'.repeat(32) } } };
  assert.throws(() => decodeWelcome(encodeWelcome(tampered), root.did()), /does not match manifest/);
});

test('malformed and oversized welcomes are refused rather than misread', async () => {
  const { root } = await welcomeFor(1);
  const bytes = (s: string) => new Uint8Array(Buffer.from(s));
  assert.throws(() => decodeWelcome(bytes('not json'), root.did()), /not JSON/);
  assert.throws(() => decodeWelcome(bytes('{"kind":"other"}'), root.did()), /not a welcome/);
  assert.throws(() => decodeWelcome(bytes('{"kind":"workspace/welcome@1","manifest":{}}'), root.did()), /malformed|another workspace/);
  assert.throws(() => decodeWelcome(new Uint8Array(MAX_WELCOME_BYTES + 1), root.did()), /larger than any manifest/);
});
