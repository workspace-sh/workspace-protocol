// Tests for the filesystem pack/unpack layer.
//
// Exercises writeBundleFolder → readBundleFolder round-trip and verifies the
// on-disk layout matches docs/format/workspace-format.md (manifest.json,
// attestation.json, envelopes/* all under `.workspace/`).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { principalFromSeed } from '@workspace.sh/ucan-boundary';
import {
  createBundle,
  consumeBundle,
  writeBundleFolder,
  readBundleFolder,
  updateBundleFolder,
  FORMAT_VERSION,
  type CapabilityDescriptor,
} from '../src/index.ts';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const hypercoreCrypto = require('hypercore-crypto') as any;

function seededKey(byte: number): { publicKey: Buffer; secretKey: Buffer } {
  const seed = new Uint8Array(32);
  seed.fill(byte);
  return hypercoreCrypto.keyPair(Buffer.from(seed)) as {
    publicKey: Buffer;
    secretKey: Buffer;
  };
}

const RESOURCE = 'workspace://wid-folder-test/data';
const CAN: CapabilityDescriptor = { can: 'workspace/read', with: RESOURCE };

async function withTempWorkspace(
  name: string,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), 'ws-folder-test-'));
  const workspaceDir = join(base, `${name}.workspace`);
  try {
    await fn(workspaceDir);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Round-trip: write to disk, read back, identical bundle
// ---------------------------------------------------------------------------

test('round-trip: writeBundleFolder → readBundleFolder produces an equivalent bundle', async () => {
  const rootKp = seededKey(31);
  const aliceKp = seededKey(32);
  const root = await principalFromSeed(rootKp.secretKey.subarray(0, 32));
  const alice = await principalFromSeed(aliceKp.secretKey.subarray(0, 32));

  const k0 = new Uint8Array(32);
  crypto.getRandomValues(k0);

  const original = await createBundle({
    createdAt: 1717200000,
    root,
    rootSecretKey: rootKp.secretKey,
    recipients: [{ did: alice.did(), resource: RESOURCE, key: k0 }],
  });

  await withTempWorkspace('acme', async (dir) => {
    await writeBundleFolder(original, dir);
    const restored = await readBundleFolder(dir);

    // Manifest round-trips byte-for-byte.
    assert.deepEqual(restored.manifest, original.manifest);

    // Attestation: payload identical; bytes identical when re-encoded.
    assert.deepEqual(restored.attestation.payload, original.attestation.payload);
    assert.equal(restored.attestation.rootDid, original.attestation.rootDid);
    assert.deepEqual(
      Array.from(restored.attestation.signature),
      Array.from(original.attestation.signature),
    );
    assert.deepEqual(
      Array.from(restored.attestation.payloadBytes),
      Array.from(original.attestation.payloadBytes),
    );

    // Envelopes preserved.
    assert.equal(restored.envelopes.length, 1);
    const e = restored.envelopes[0]!;
    assert.equal(e.recipient, alice.did());
    assert.equal(e.resource, RESOURCE);
    assert.deepEqual(
      Array.from(e.wrappedKey),
      Array.from(original.envelopes[0]!.wrappedKey),
    );
  });
});

// ---------------------------------------------------------------------------
// End-to-end: write, read, consume from disk → keys unwrap
// ---------------------------------------------------------------------------

test('end-to-end from disk: a consumer can unwrap their key after reading from a folder', async () => {
  const rootKp = seededKey(40);
  const aliceKp = seededKey(41);
  const bobKp = seededKey(42);
  const root = await principalFromSeed(rootKp.secretKey.subarray(0, 32));
  const alice = await principalFromSeed(aliceKp.secretKey.subarray(0, 32));
  const bob = await principalFromSeed(bobKp.secretKey.subarray(0, 32));

  const k0 = new Uint8Array(32);
  crypto.getRandomValues(k0);

  const bundle = await createBundle({
    createdAt: 1717200000,
    root,
    rootSecretKey: rootKp.secretKey,
    recipients: [
      { did: alice.did(), resource: RESOURCE, key: k0 },
      { did: bob.did(), resource: RESOURCE, key: k0 },
    ],
  });

  await withTempWorkspace('shared', async (dir) => {
    await writeBundleFolder(bundle, dir);

    // A second app instance comes along, reads from disk, joins as Alice.
    const restored = await readBundleFolder(dir);
    const view = await consumeBundle(restored, alice.did(), aliceKp.secretKey);

    assert.ok(view.mine);
    assert.equal(view.workspaceId, bundle.manifest.workspaceId);
    assert.deepEqual(Array.from(view.mine.key), Array.from(k0));
  });
});

// ---------------------------------------------------------------------------
// On-disk layout: matches docs/format/workspace-format.md
// ---------------------------------------------------------------------------

test('on-disk layout: .workspace/ holds manifest, attestation, and envelopes/ subdir', async () => {
  const rootKp = seededKey(50);
  const aliceKp = seededKey(51);
  const root = await principalFromSeed(rootKp.secretKey.subarray(0, 32));
  const alice = await principalFromSeed(aliceKp.secretKey.subarray(0, 32));

  const key = new Uint8Array(32);
  crypto.getRandomValues(key);

  const bundle = await createBundle({
    createdAt: 1717200000,
    root,
    rootSecretKey: rootKp.secretKey,
    recipients: [{ did: alice.did(), resource: RESOURCE, key }],
  });

  await withTempWorkspace('layout', async (dir) => {
    await writeBundleFolder(bundle, dir);

    const meta = join(dir, '.workspace');
    const metaStat = await stat(meta);
    assert.ok(metaStat.isDirectory(), '.workspace/ should be a directory');

    const manifestStat = await stat(join(meta, 'manifest.json'));
    assert.ok(manifestStat.isFile(), '.workspace/manifest.json should exist');

    const attestationStat = await stat(join(meta, 'attestation.json'));
    assert.ok(attestationStat.isFile(), '.workspace/attestation.json should exist');

    const envelopesDir = join(meta, 'envelopes');
    const envelopesStat = await stat(envelopesDir);
    assert.ok(envelopesStat.isDirectory(), '.workspace/envelopes/ should be a directory');

    // Envelope filename: DID with colons replaced by underscores.
    const envelopeFiles = await readdir(envelopesDir);
    assert.equal(envelopeFiles.length, 1);
    const expectedName = alice.did().replace(/:/g, '_') + '.json';
    assert.equal(envelopeFiles[0], expectedName);

    // Manifest content is valid JSON with the expected fields.
    const manifestText = await readFile(join(meta, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(manifestText) as Record<string, unknown>;
    assert.equal(manifest.workspaceId, bundle.manifest.workspaceId);
    assert.equal(manifest.formatVersion, FORMAT_VERSION);
    assert.equal(manifest.topicId, bundle.manifest.topicId);
    assert.equal(manifest.rootDid, root.did());
  });
});

// ---------------------------------------------------------------------------
// Light bundle: zero recipients (everyone joins via live key delivery log)
// ---------------------------------------------------------------------------

test('light bundle: no recipients writes an empty envelopes/ and reads back cleanly', async () => {
  const rootKp = seededKey(60);
  const root = await principalFromSeed(rootKp.secretKey.subarray(0, 32));

  const bundle = await createBundle({
    createdAt: 1717200000,
    root,
    rootSecretKey: rootKp.secretKey,
    recipients: [],
  });

  await withTempWorkspace('light', async (dir) => {
    await writeBundleFolder(bundle, dir);
    const restored = await readBundleFolder(dir);
    assert.equal(restored.envelopes.length, 0);
    assert.equal(restored.manifest.workspaceId, bundle.manifest.workspaceId);
  });
});

// ---------------------------------------------------------------------------
// Read, and changed, while it's written
// ---------------------------------------------------------------------------

async function bundleFor(recipients: number[]) {
  const rootKp = seededKey(71);
  const root = await principalFromSeed(rootKp.secretKey.subarray(0, 32));
  const { createEnvelope } = await import('../src/index.ts');
  const envelopeFor = async (byte: number) =>
    createEnvelope({ did: (await principalFromSeed(seededKey(byte).secretKey.subarray(0, 32))).did() as never, resource: RESOURCE, key: new Uint8Array(32), role: 'editor' }, root);
  const bundle = await createBundle({ root, rootSecretKey: rootKp.secretKey, recipients: [] });
  for (const byte of recipients) bundle.envelopes.push(await envelopeFor(byte));
  return { bundle, envelopeFor };
}

test('read while it is written by another process, a bundle is always whole', async () => {
  await withTempWorkspace('busy', async (dir) => {
    const { bundle } = await bundleFor([72, 73]);
    await writeBundleFolder(bundle, dir);
    // Its envelopes and its attestation as they are, and with a space more, over and over.
    const source = `import { writeWhole } from ${JSON.stringify(import.meta.resolve('@workspace.sh/p2p-runtime/whole-file'))}; import { readdirSync, readFileSync } from 'node:fs';
      const meta = process.env.DIR + '/.workspace/'; const files = ['manifest.json', 'attestation.json', ...readdirSync(meta + 'envelopes').map((n) => 'envelopes/' + n)];
      for (let n = 0; n < 60; n++) for (const f of files) await writeWhole(meta + f, readFileSync(meta + f, 'utf8').trimEnd() + ' '.repeat(n % 2) + '\\n');`;
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', source], { env: { ...process.env, DIR: dir }, stdio: 'inherit' });
    const ended = new Promise((resolve) => child.on('close', resolve));
    let done = false;
    void ended.then(() => (done = true));
    let reads = 0;
    while (!done) {
      assert.equal((await readBundleFolder(dir)).envelopes.length, 2);
      reads++;
    }
    assert.equal(await ended, 0);
    assert.ok(reads > 10, `${reads}`);
  });
});

test('two changes made together both stand, and what a writer left unfinished is cleared', async () => {
  await withTempWorkspace('together', async (dir) => {
    const { bundle, envelopeFor } = await bundleFor([72]);
    await writeBundleFolder(bundle, dir);
    await writeFile(join(dir, '.workspace', 'envelopes', '.tmp-left'), '{');
    await Promise.all([73, 74, 75].map(async (byte) => updateBundleFolder(dir, ((e) => (b) => void b.envelopes.push(e))(await envelopeFor(byte)))));
    assert.equal((await readBundleFolder(dir)).envelopes.length, 4);
    const names = await readdir(join(dir, '.workspace', 'envelopes'));
    assert.equal(names.length, 4, names.join());
    // Changed by nothing, nothing is written.
    const manifest = join(dir, '.workspace', 'manifest.json');
    const was = await stat(manifest);
    await updateBundleFolder(dir, () => {});
    assert.equal((await stat(manifest)).ino, was.ino);
  });
});
