// Grant records: the envelope a device finds from a workspace:// link alone.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { didFromSeed, keyPairFromSeed, publicKeyFromDid, seal, sha256, type Did } from '@workspace.sh/p2p-runtime';
import b4a from 'b4a';
import {
  MAX_GRANTS,
  consumeEnvelope,
  createEnvelope,
  decodeGrant,
  decodeGrantIndex,
  encodeGrant,
  encodeGrantIndex,
  findGrant,
  grantTag,
  principalFromSeed,
  workspaceIdForRoot,
  type GrantEntry,
} from '../src/index.ts';

const seed = (byte: number) => new Uint8Array(32).fill(byte);

async function workspace() {
  const root = await principalFromSeed(seed(1));
  const resource = `workspace://v1/${workspaceIdForRoot(root.did())}`;
  return { root, resource };
}

test('a grant record round-trips to an envelope its recipient can open', async () => {
  const { root, resource } = await workspace();
  const device = seed(2);
  const key = new Uint8Array(32).fill(9);
  const envelope = await createEnvelope(
    { did: didFromSeed(device), resource, key },
    root,
  );

  const bytes = encodeGrant(envelope, root.did());
  assert.ok(bytes.length < 600, `an editor's grant fits one DHT record with room to spare (${bytes.length} bytes)`);
  const restored = decodeGrant(bytes, didFromSeed(device), resource, root.did());
  const opened = await consumeEnvelope(restored, didFromSeed(device), keyPairFromSeed(device).secretKey, root.did());
  assert.deepEqual([...opened.key], [...key]);
});

test('a grant is useless to any device but its recipient', async () => {
  const { root, resource } = await workspace();
  const envelope = await createEnvelope(
    { did: didFromSeed(seed(2)), resource, key: new Uint8Array(32) },
    root,
  );
  const other = seed(3);
  // Not even readable now: the record is encrypted to the pair of keys that
  // name it. The envelope inside would still be refused on its audience, which
  // is the second lock rather than the first.
  assert.throws(
    () => decodeGrant(encodeGrant(envelope, root.did()), didFromSeed(other), resource, root.did()),
    /this device can read/,
  );
  await assert.rejects(
    () => consumeEnvelope(envelope, didFromSeed(other), keyPairFromSeed(other).secretKey, root.did()),
    /audience mismatch/,
  );
});

test('a workspace id alone does not say who is in it', async () => {
  // The whole point of #533: a grant used to carry its recipient's id in the
  // clear, so anyone with the workspace's id could read the index, fetch every
  // grant, and list the devices.
  const { root, resource } = await workspace();
  const device = didFromSeed(seed(2));
  const envelope = await createEnvelope(
    { did: device, resource, key: new Uint8Array(32).fill(4) },
    root,
  );
  const bytes = encodeGrant(envelope, root.did());

  // Nothing of the device is in the record, and nothing derived from the
  // workspace alone opens it.
  assert.equal(b4a.toString(b4a.from(bytes), 'utf8').includes(device), false, 'the record names its recipient');
  assert.equal(b4a.toString(b4a.from(bytes), 'utf8').includes('did:key:'), false, 'the record carries a DID');
  for (const guess of [seed(3), seed(4), seed(5)]) {
    assert.throws(() => decodeGrant(bytes, didFromSeed(guess), resource, root.did()), /this device can read/);
  }
  // And the device it was made for still reads it.
  assert.ok(decodeGrant(bytes, device, resource, root.did()));
});

test('a tag depends on both the workspace and the device', async () => {
  const { root } = await workspace();
  const otherRoot = await principalFromSeed(seed(4));
  const device = didFromSeed(seed(2));
  assert.equal(grantTag(root.did(), device).length, 16);
  assert.deepEqual([...grantTag(root.did(), device)], [...grantTag(root.did(), device)]);
  assert.notDeepEqual([...grantTag(root.did(), device)], [...grantTag(root.did(), didFromSeed(seed(3)))]);
  assert.notDeepEqual([...grantTag(root.did(), device)], [...grantTag(otherRoot.did(), device)]);
});

test('an index finds each device its own grant, and none for a device without one', async () => {
  const { root } = await workspace();
  const devices = [5, 6, 7].map((b) => didFromSeed(seed(b)));
  const entries: GrantEntry[] = devices.map((d, i) => ({ tag: grantTag(root.did(), d), hash: new Uint8Array(32).fill(i + 1) }));

  const index = decodeGrantIndex(encodeGrantIndex(entries));
  devices.forEach((d, i) => assert.deepEqual([...findGrant(index, root.did(), d)!], [...new Uint8Array(32).fill(i + 1)]));
  assert.equal(findGrant(index, root.did(), didFromSeed(seed(8))), null);
});

test('an index of MAX_GRANTS entries fits one DHT record, and one more is refused', async () => {
  const { root } = await workspace();
  const entries = Array.from({ length: MAX_GRANTS + 1 }, (_, i) => ({
    tag: grantTag(root.did(), didFromSeed(seed(10 + i))),
    hash: new Uint8Array(32),
  }));
  assert.ok(encodeGrantIndex(entries.slice(0, MAX_GRANTS)).length < 1000);
  assert.throws(() => encodeGrantIndex(entries), /at most 20/);
});

test('malformed records are refused rather than misread', async () => {
  const { root, resource } = await workspace();
  const device = didFromSeed(seed(2));
  // The key a record is encrypted under, derived here rather than imported, so
  // this pins the construction as well as the behaviour.
  const key = (rootDid: Did, deviceDid: Did) =>
    sha256(b4a.concat([b4a.from('workspace grant key\0'), publicKeyFromDid(rootDid), publicKeyFromDid(deviceDid)]));
  const sealed = (plain: Uint8Array) => seal(plain, key(root.did(), device));

  assert.throws(() => decodeGrant(new Uint8Array([1, 2, 3]), device, resource, root.did()), /this device can read/);
  assert.throws(
    () => decodeGrant(sealed(new Uint8Array([2, 0, 0, 0, 0])), device, resource, root.did()),
    /not a grant record this version reads/,
  );
  assert.throws(() => decodeGrant(sealed(new Uint8Array([1, 0, 9, 1])), device, resource, root.did()), /truncated/);
  assert.throws(
    () => decodeGrant(sealed(new Uint8Array([1, 0, 0, 0, 0, 7])), device, resource, root.did()),
    /trailing bytes/,
  );
  assert.throws(() => decodeGrantIndex(new Uint8Array([1, 2, 0])), /does not match its count/);
  assert.throws(() => decodeGrantIndex(new Uint8Array([9, 0])), /not a grant index/);
});

test('a command limited to a folder is not one the grant gives on the whole workspace', async () => {
  const { root, resource } = await workspace();
  const device = seed(2);
  const { containerEncode, delegate } = await import('@workspace.sh/ucan-boundary');
  const leaves = [
    await delegate({ issuer: root, audience: didFromSeed(device), subject: root.did(), cmd: '/workspace/manage', policy: [['like', '.path', 'Projects/*']] }),
    await delegate({ issuer: root, audience: didFromSeed(device), subject: root.did(), cmd: '/workspace/files/read/connect' }),
  ];
  const envelope = { recipient: didFromSeed(device), resource, ucan: containerEncode(leaves.map((d) => d.bytes), 'bytes'), wrappedKey: (await createEnvelope({ did: didFromSeed(device), resource, key: new Uint8Array(32) }, root)).wrappedKey };
  const opened = await consumeEnvelope(envelope, didFromSeed(device), keyPairFromSeed(device).secretKey, root.did());
  assert.deepEqual(opened.commands, ['/workspace/files/read/connect']);
  assert.equal(opened.chains.length, 2, 'both chains are still held, for what each invocation names');
});
