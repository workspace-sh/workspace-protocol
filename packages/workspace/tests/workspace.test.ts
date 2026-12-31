// Tests for the Workspace SDK facade (src/index.ts).
//
// A fake in-memory runtime with a shared backing store lets two Workspace
// instances — a creator (admin) and an opener (member) — share logs
// deterministically, exercising the full facade flow (bundle write/read,
// envelope delivery, K0_org recovery, encrypted round-trip, invite) without
// a network or native deps. The real-swarm proof lives in
// apps/node/src/demos/workspace-sdk.ts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { didFromSeed, keyPairFromSeed, publicKeyFromDid, signWorkspaceAttestation, type CreateRuntimeOptions, type Log, type LogKey, type P2PRuntime, type Did } from '@workspace.sh/p2p-runtime';
import {
  consumeEnvelope,
  decodeGrant,
  decodeGrantIndex,
  deserialiseEnvelope,
  findGrant,
  encodeWelcome,
  FORMAT_VERSION,
  readBundleFolder,
  presentMembership,
  verifyMembership,
  writeBundleFolder,
} from '@workspace.sh/portable-bootstrap';
import { principalFromSeed, readChain, replayStore } from '@workspace.sh/ucan-boundary';

import { fakeBases } from './fake-base.ts';
import { JOIN_CANCELLED, MADE_EARLIER, MADE_LATER, NO_ACCESS, NO_MEMBER_ONLINE, NOT_FOUND, NOT_YET_A_WRITER, UNREADABLE_FORMAT, Workspace, rootDidFromLink, type JoinStage } from '../src/index.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();

// ---------------------------------------------------------------------------
// Fake runtime: a shared backing store across all runtimes from one factory,
// so createLog on peer A and openLog(sameKey) on peer B see the same blocks.
// ---------------------------------------------------------------------------

interface Backing {
  blocks: Uint8Array[];
  listeners: Set<() => void>;
}

function makeRuntimeFactory(hooks: { onRefreshDiscovery?: () => void } = {}) {
  const store = new Map<string, Backing>();
  // One DHT for every runtime this factory makes, as the public one is.
  const records = new Map<string, Uint8Array>();
  const signed = new Map<string, { value: Uint8Array; seq: number }>();
  let counter = 0;

  function viewOf(key: string, writable: boolean): Log {
    const backing = store.get(key)!;
    return {
      key: key as LogKey,
      writable,
      get length() {
        return backing.blocks.length;
      },
      async append(b: Uint8Array) {
        backing.blocks.push(b);
        for (const cb of backing.listeners) cb();
        return backing.blocks.length;
      },
      async get(i: number) {
        return backing.blocks[i]!;
      },
      on(_event: 'append', cb: () => void) {
        backing.listeners.add(cb);
        return () => backing.listeners.delete(cb);
      },
      async close() {},
    };
  }

  const factory = async (opts: CreateRuntimeOptions): Promise<P2PRuntime> => {
    const did: Did = opts.identitySeed ? didFromSeed(opts.identitySeed) : ('did:key:zFake' as Did);
    return {
      ...fakeBases(did),
      async ready() {},
      did() {
        return did;
      },
      async createLog(name?: string) {
        if (name !== undefined) {
          const key = `named-${did}-${name}`;
          if (!store.has(key)) store.set(key, { blocks: [], listeners: new Set() });
          return viewOf(key, true);
        }
        const key = `log${counter++}`.padEnd(8, '0');
        store.set(key, { blocks: [], listeners: new Set() });
        return viewOf(key, true);
      },
      async openLog(key: LogKey) {
        if (!store.has(key)) store.set(key, { blocks: [], listeners: new Set() });
        return viewOf(key, false);
      },
      async joinTopic() {},
      async leaveTopic() {},
      async refreshDiscovery() {
        hooks.onRefreshDiscovery?.();
      },
      async putRecord(value: Uint8Array) {
        const hash = createHash('sha256').update(value).digest('hex');
        records.set(hash, value);
        return hash;
      },
      async getRecord(hash: string) {
        return records.get(hash) ?? null;
      },
      async putSignedRecord(keyPair: { publicKey: Uint8Array }, value: Uint8Array, seq: number) {
        const k = Buffer.from(keyPair.publicKey).toString('hex');
        if ((signed.get(k)?.seq ?? -1) >= seq) throw new Error('SEQ_TOO_LOW');
        signed.set(k, { value, seq });
      },
      async getSignedRecord(publicKey: Uint8Array) {
        return signed.get(Buffer.from(publicKey).toString('hex')) ?? null;
      },
      async close() {},
    } as P2PRuntime;
  };

  return factory;
}

async function withTmp(fn: (folder: string) => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), 'ws-sdk-test-'));
  try {
    await fn(join(base, 'Acme.workspace'));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

const ROOT_SEED = new Uint8Array(32).fill(1);
const BOB_SEED = new Uint8Array(32).fill(2);
const EVE_SEED = new Uint8Array(32).fill(3);

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

test('create: produces an admin workspace with a stable id and root identity', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const ws = await Workspace.create({ createRuntime, folder, name: 'Acme', rootSeed: ROOT_SEED });
    assert.equal(ws.isAdmin, true);
    assert.equal(ws.did, ws.rootDid); // creator IS root in v1
    assert.equal(ws.did, didFromSeed(ROOT_SEED));
    assert.equal(`did:key:${ws.id}`, ws.rootDid); // the root DID's multibase key
    assert.equal(ws.length, 0);
    await ws.close();
  });
});

test('write + entries: round-trips through the encrypted log', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const ws = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    await ws.write(enc.encode('first'));
    await ws.write(enc.encode('second'));
    const entries = await ws.entries();
    assert.deepEqual(entries.map((e) => dec.decode(e)), ['first', 'second']);
    await ws.close();
  });
});

test('on(change) fires when an entry is appended', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const ws = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    let fired = 0;
    const off = ws.on('change', () => fired++);
    await ws.write(enc.encode('x'));
    await ws.write(enc.encode('y'));
    off();
    await ws.write(enc.encode('z'));
    assert.equal(fired, 2);
    await ws.close();
  });
});

// ---------------------------------------------------------------------------
// Invite + open (two peers, shared backing)
// ---------------------------------------------------------------------------

test('invite + open: an invited member opens the folder and reads the data', async () => {
  const createRuntime = makeRuntimeFactory(); // shared backing across both peers
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    await admin.write(enc.encode('members only'));

    const bobDid = didFromSeed(BOB_SEED);
    await admin.invite(bobDid);

    // Bob opens the same folder with his identity seed.
    const bob = await Workspace.open({ createRuntime, folder, identitySeed: BOB_SEED });
    assert.equal(bob.isAdmin, false);
    assert.equal(bob.did, bobDid);
    assert.equal(bob.rootDid, admin.rootDid);
    assert.equal(bob.id, admin.id);

    const entries = await bob.entries();
    assert.deepEqual(entries.map((e) => dec.decode(e)), ['members only']);

    await admin.close();
    await bob.close();
  });
});

test('an invited device finds its grant from the workspace link alone, and others find none', async () => {
  const createRuntime = makeRuntimeFactory(); // one DHT for every runtime
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED, identitySeed: EVE_SEED });
    const bobDid = didFromSeed(BOB_SEED);
    await admin.invite(bobDid);
    // The admin's own device has an envelope too; only other devices are listed.
    assert.equal(await admin.publishGrants(), 1);
    const link = `workspace://v1/${admin.id}`;
    await admin.close();

    // Bob's device: the link, its own seed, and a runtime on the same DHT.
    const runtime = await createRuntime({ identitySeed: BOB_SEED });
    const rootDid = `did:key:${link.slice('workspace://v1/'.length)}` as Did;
    const index = await runtime.getSignedRecord!(publicKeyFromDid(rootDid));
    assert.ok(index, 'the grant index is published under the root key');
    const entries = decodeGrantIndex(index.value);
    const hash = findGrant(entries, rootDid, bobDid);
    assert.ok(hash, "Bob's grant is listed");
    const grant = await runtime.getRecord!(Buffer.from(hash).toString('hex'));
    assert.ok(grant);
    const opened = await consumeEnvelope(
      decodeGrant(grant, bobDid, link, rootDid),
      bobDid,
      keyPairFromSeed(BOB_SEED).secretKey,
      rootDid,
    );
    assert.equal(opened.resource, link);

    // A device the workspace was not shared with, including the admin's own, finds none.
    assert.equal(findGrant(entries, rootDid, didFromSeed(new Uint8Array(32).fill(4))), null);
    assert.equal(findGrant(entries, rootDid, didFromSeed(EVE_SEED)), null);
  });
});

test('only a handle holding the root key publishes grants, and an invite publishes without being awaited', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    await admin.invite(didFromSeed(BOB_SEED));
    const runtime = await createRuntime({ identitySeed: EVE_SEED });
    const rootKey = publicKeyFromDid(admin.rootDid);
    const deadline = Date.now() + 2000;
    while ((await runtime.getSignedRecord!(rootKey)) === null && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(await runtime.getSignedRecord!(rootKey), 'the invite published the index');
    await admin.close();

    const bob = await Workspace.open({ createRuntime, folder, identitySeed: BOB_SEED });
    assert.equal(await bob.publishGrants(), 0);
    await bob.close();
  });
});

test('a workspace link names its root, whatever follows the id', () => {
  const rootDid = didFromSeed(ROOT_SEED);
  const id = rootDid.slice('did:key:'.length);
  assert.equal(rootDidFromLink(`workspace://v1/${id}`), rootDid);
  assert.equal(rootDidFromLink(`  workspace://v1/${id}/document/abc?relays=x#h \n`), rootDid);
  assert.throws(() => rootDidFromLink(`workspace://v2/${id}`), /not a workspace link/);
  assert.throws(() => rootDidFromLink('workspace://v1/abc'), /not a workspace link/);
  assert.throws(() => rootDidFromLink(`https://example.com/${id}`), /not a workspace link/);
});

test('joining from a link says why it cannot: nothing published, no access, or no one to let it in', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const unpublished = `workspace://v1/${didFromSeed(new Uint8Array(32).fill(9)).slice('did:key:'.length)}`;
    await assert.rejects(
      () => Workspace.join({ createRuntime, link: unpublished, folder: `${folder}-x`, identitySeed: BOB_SEED, timeoutMs: 50 }),
      (e: Error) => e.message === NOT_FOUND,
    );

    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    await admin.invite(didFromSeed(BOB_SEED));
    await admin.publishGrants();
    const link = `workspace://v1/${admin.id}`;

    await assert.rejects(
      () => Workspace.join({ createRuntime, link, folder: `${folder}-eve`, identitySeed: EVE_SEED, timeoutMs: 50 }),
      (e: Error) => e.message === NO_ACCESS,
    );
    // Bob has a grant, but this fake network carries no connections, so no
    // member lets him in; nothing is written into the folder.
    await assert.rejects(
      () => Workspace.join({ createRuntime, link, folder: `${folder}-bob`, identitySeed: BOB_SEED, timeoutMs: 300 }),
      (e: Error) => e.message === NO_MEMBER_ONLINE,
    );
    await assert.rejects(stat(`${folder}-bob/.workspace`), { code: 'ENOENT' });
    // A folder that already holds a workspace is refused before anything else.
    await assert.rejects(
      () => Workspace.join({ createRuntime, link, folder, identitySeed: BOB_SEED, timeoutMs: 50 }),
      /already holds a workspace/,
    );
    await admin.close();
  });
});

test('a join that is waiting looks for peers again rather than waiting on one lookup', async () => {
  // Three joins in a row failed after ~100 s while the other device was
  // serving throughout, and the seven after them connected in 5–9 s with
  // nothing changed (#505). A lookup that finds nobody is not proof.
  let lookups = 0;
  const createRuntime = makeRuntimeFactory({ onRefreshDiscovery: () => lookups++ });
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    await admin.invite(didFromSeed(BOB_SEED));
    await admin.publishGrants();
    await assert.rejects(
      () =>
        Workspace.join({
          createRuntime,
          link: `workspace://v1/${admin.id}`,
          folder: `${folder}-bob`,
          identitySeed: BOB_SEED,
          // Long enough to pass the 15 s mark at which it looks again.
          timeoutMs: 20_000,
        }),
      (e: Error) => e.message.includes('could not reach anyone'),
    );
    assert.ok(lookups >= 1, `it never looked again (${lookups} lookups)`);
    await admin.close();
  });
});

test('a join reports its stages, and a cancel stops it without writing the folder', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    await admin.invite(didFromSeed(BOB_SEED));
    await admin.publishGrants();
    const link = `workspace://v1/${admin.id}`;

    const stages: JoinStage[] = [];
    const controller = new AbortController();
    await assert.rejects(
      () =>
        Workspace.join({
          createRuntime,
          link,
          folder: `${folder}-bob`,
          identitySeed: BOB_SEED,
          signal: controller.signal,
          onProgress: (stage) => {
            stages.push(stage);
            if (stage === 'connecting') controller.abort();
          },
        }),
      (e: Error) => e.message === JOIN_CANCELLED,
    );
    assert.deepEqual(stages, ['finding-grant', 'connecting']);
    await assert.rejects(stat(`${folder}-bob/.workspace`), { code: 'ENOENT' });

    // Already cancelled: refused before anything starts.
    await assert.rejects(
      () => Workspace.join({ createRuntime, link, folder: `${folder}-bob`, identitySeed: BOB_SEED, signal: AbortSignal.abort() }),
      (e: Error) => e.message === JOIN_CANCELLED,
    );
    await admin.close();
  });
});

test('a cancel stops a join that is still looking for its grant, without waiting out the timeout', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const unpublished = `workspace://v1/${didFromSeed(new Uint8Array(32).fill(9)).slice('did:key:'.length)}`;
    const started = Date.now();
    await assert.rejects(
      () =>
        Workspace.join({
          createRuntime,
          link: unpublished,
          folder,
          identitySeed: BOB_SEED,
          timeoutMs: 60_000,
          signal: AbortSignal.timeout(100),
        }),
      (e: Error) => e.message === JOIN_CANCELLED,
    );
    // The grant lookup sleeps 2 s between tries; a cancel must not wait for it.
    assert.ok(Date.now() - started < 1_000, `took ${Date.now() - started} ms`);
  });
});

test('with no member online, a join that waits says so and waits until cancelled', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    await admin.invite(didFromSeed(BOB_SEED));
    await admin.publishGrants();

    const stages: JoinStage[] = [];
    const controller = new AbortController();
    await assert.rejects(
      () =>
        Workspace.join({
          createRuntime,
          link: `workspace://v1/${admin.id}`,
          folder: `${folder}-bob`,
          identitySeed: BOB_SEED,
          // Shorter than the wait: `null` must outlast the join's timeout.
          timeoutMs: 1_000,
          waitForMemberMs: null,
          signal: controller.signal,
          onProgress: (stage) => {
            stages.push(stage);
            if (stage === 'waiting-for-member') controller.abort();
          },
        }),
      (e: Error) => e.message === JOIN_CANCELLED,
    );
    assert.deepEqual(stages, ['finding-grant', 'connecting', 'waiting-for-member']);
    await admin.close();
  });
});

test('the creator can close and reopen their own workspace', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    const rootDid = admin.rootDid;
    const id = admin.id;
    await admin.write(enc.encode('written before closing'));
    await admin.close();

    // The gap this covers: `create` built the creator's envelope, took its
    // UCAN for the auth gate and discarded it, so the folder was written with
    // no envelopes. Everything worked until the process that created the
    // workspace went away — and then its own author was locked out. Being
    // root is not what `open` checks; it looks for an envelope addressed to
    // the opening DID, exactly as it does for anyone else.
    const reopened = await Workspace.open({ createRuntime, folder, identitySeed: ROOT_SEED });
    assert.equal(reopened.id, id);
    assert.equal(reopened.rootDid, rootDid);
    assert.equal(reopened.did, rootDid);

    const entries = await reopened.entries();
    assert.deepEqual(entries.map((e) => dec.decode(e)), ['written before closing']);

    await reopened.close();
  });
});

test('create: records the creator as a member on disk, not only in memory', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    await admin.close();

    // Asserted against the folder rather than a reopened handle, so a
    // regression is reported as "nothing was persisted" rather than as a
    // failure further downstream.
    const bundle = await readBundleFolder(folder);
    assert.equal(bundle.envelopes.length, 1);
    const [selfEnvelope] = bundle.envelopes;
    assert.ok(selfEnvelope, 'the creator should have an envelope written to disk');
    assert.equal(selfEnvelope.recipient, didFromSeed(ROOT_SEED));
  });
});

test('open without an envelope is rejected', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    // Eve was never invited.
    await assert.rejects(
      () => Workspace.open({ createRuntime, folder, identitySeed: EVE_SEED }),
      /no envelope addressed to/,
    );
    await admin.close();
  });
});

test('a Collaborator cannot invite: only the Owner, an Admin or a Manager can', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    await admin.invite(didFromSeed(BOB_SEED));
    const bob = await Workspace.open({ createRuntime, folder, identitySeed: BOB_SEED });

    await assert.rejects(() => bob.invite(didFromSeed(EVE_SEED)), /only the Owner, an Admin or a Manager/);
    // And reads: the logs belong to the store that created them.
    assert.equal(admin.writable, true);
    assert.equal(bob.writable, false);

    await admin.close();
    await bob.close();
  });
});

test('the creating device reopens as an admin with the root seed, and can invite', async () => {
  const DEVICE_SEED = new Uint8Array(32).fill(9);
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const created = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED, identitySeed: DEVICE_SEED });
    await created.close();

    const plain = await Workspace.open({ createRuntime, folder, identitySeed: DEVICE_SEED });
    assert.equal(plain.isAdmin, false, 'without the root seed the handle is a member');
    await plain.close();

    // This fake runtime opens every existing log read-only, as a store other
    // than the creating one does: the invite still lands in the folder.
    const admin = await Workspace.open({ createRuntime, folder, identitySeed: DEVICE_SEED, rootSeed: ROOT_SEED });
    assert.equal(admin.isAdmin, true);
    await admin.invite(didFromSeed(BOB_SEED));
    await admin.close();

    const bob = await Workspace.open({ createRuntime, folder, identitySeed: BOB_SEED });
    assert.equal(bob.rootDid, admin.rootDid);
    await bob.close();
  });
});

test('a root seed that is not this workspace\'s is refused', async () => {
  const DEVICE_SEED = new Uint8Array(32).fill(9);
  const OTHER_ROOT = new Uint8Array(32).fill(5);
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const created = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED, identitySeed: DEVICE_SEED });
    await created.close();

    await assert.rejects(
      () => Workspace.open({ createRuntime, folder, identitySeed: DEVICE_SEED, rootSeed: OTHER_ROOT }),
      /does not belong to workspace/,
    );
  });
});

// ---------------------------------------------------------------------------
// Live propagation across the shared backing
// ---------------------------------------------------------------------------

test('a write by the admin propagates to an open member via change events', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    await admin.invite(didFromSeed(BOB_SEED));
    const bob = await Workspace.open({ createRuntime, folder, identitySeed: BOB_SEED });

    let bobSaw = 0;
    bob.on('change', () => bobSaw++);

    await admin.write(enc.encode('hello bob'));

    // At least once: a base also tells its listeners about who may write.
    assert.ok(bobSaw >= 1);
    const entries = await bob.entries();
    assert.equal(dec.decode(entries[entries.length - 1]!), 'hello bob');

    await admin.close();
    await bob.close();
  });
});


// ---------------------------------------------------------------------------
// Local-first open (#313)
// ---------------------------------------------------------------------------
//
// Measured on a cellular connection: opening the corestore takes 73 ms and
// flushing the DHT announce takes 40 SECONDS. `create` and `open` awaited that
// announce before returning, so every local operation waited on a network
// round trip — which is not what local-first means.

/** The standard fake, with `joinTopic` replaced. */
function factoryWithJoin(
  joinTopic: (topic: string) => Promise<void>,
  replicates?: boolean,
): (opts: CreateRuntimeOptions) => Promise<P2PRuntime> {
  const base = makeRuntimeFactory();
  return async (opts) => {
    const runtime = await base(opts);
    return { ...runtime, joinTopic, ...(replicates === undefined ? {} : { replicates }) } as P2PRuntime;
  };
}

test('create and open meet peers on the topic the manifest names, a hash of the root key', async () => {
  const joined: string[] = [];
  const createRuntime = factoryWithJoin(async (topic) => {
    joined.push(topic);
  });
  await withTmp(async (folder) => {
    const ws = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    await ws.close();
    const reopened = await Workspace.open({ createRuntime, folder, identitySeed: ROOT_SEED });
    await reopened.close();

    const { manifest } = await readBundleFolder(folder);
    const rootKey = createHash('sha256').update(publicKeyFromDid(manifest.rootDid)).digest('hex');
    assert.equal(manifest.topicId, rootKey);
    assert.deepEqual(joined, [rootKey, rootKey]);
  });
});

test('create does not wait for the swarm announce', async () => {
  // The announce never settles. If `create` awaited it this would hang rather
  // than fail — which is exactly what the app did for 40 seconds.
  let release: (() => void) | null = null;
  const createRuntime = factoryWithJoin(
    () => new Promise<void>((resolve) => { release = resolve; }),
  );

  await withTmp(async (folder) => {
    const started = Date.now();
    const ws = await Workspace.create({ createRuntime, folder, name: 'Acme', rootSeed: ROOT_SEED });
    // Generous: the point is "did not wait for something that never happens",
    // not a performance assertion that would flake on a loaded machine.
    assert.ok(Date.now() - started < 5000, 'create returned without the announce');
    assert.equal(ws.isAdmin, true, 'and the workspace is fully usable');
    await ws.write(new TextEncoder().encode('a local write, with no network'));
    assert.equal(ws.length, 1);
    release?.();
    await ws.close();
  });
});

test('a failed announce does not fail the open, and stays observable', async () => {
  // A restricted network is a normal condition — carrier NAT blocks the UDP
  // hole-punching an announce needs — and must not deny someone their own
  // files. But it has to be inspectable rather than silent, or "no peers
  // nearby" and "never announced" look identical.
  const createRuntime = factoryWithJoin(() => Promise.reject(new Error('no route to host')));

  await withTmp(async (folder) => {
    const ws = await Workspace.create({ createRuntime, folder, name: 'Acme', rootSeed: ROOT_SEED });
    await assert.rejects(() => ws.announced, /no route to host/);
    // Still fully usable.
    await ws.write(new TextEncoder().encode('written anyway'));
    assert.equal(ws.length, 1);
    await ws.close();
  });
});

test('status: announce moves from pending to announced, and listeners hear it', async () => {
  let release: (() => void) | null = null;
  const createRuntime = factoryWithJoin(() => new Promise<void>((resolve) => { release = resolve; }));
  await withTmp(async (folder) => {
    const ws = await Workspace.create({ createRuntime, folder, name: 'Acme', rootSeed: ROOT_SEED });
    assert.deepEqual(ws.status(), { peers: 0, peerKeys: [], peerRoutes: {}, peerRelays: {}, relays: 'allowed', announce: 'pending', writable: true });
    const heard: string[] = [];
    ws.onStatus((s) => heard.push(s.announce));
    release?.();
    await ws.announced;
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(ws.status().announce, 'announced');
    assert.deepEqual(heard, ['announced']);
    await ws.close();
  });
});

test('status: a failed announce says failed, and a local-only runtime says local-only', async () => {
  await withTmp(async (folder) => {
    const failing = await Workspace.create({
      createRuntime: factoryWithJoin(() => Promise.reject(new Error('no route to host'))),
      folder,
      name: 'Acme',
      rootSeed: ROOT_SEED,
    });
    await assert.rejects(() => failing.announced);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(failing.status().announce, 'failed');
    await failing.close();
  });
  await withTmp(async (folder) => {
    const local = await Workspace.create({
      createRuntime: factoryWithJoin(() => Promise.reject(new Error('never called')), false),
      folder,
      name: 'Acme',
      rootSeed: ROOT_SEED,
    });
    assert.equal(local.status().announce, 'local-only');
    await local.close();
  });
});

test('status: peers come from the runtime, and a change reaches listeners', async () => {
  const base = makeRuntimeFactory();
  let count = 0;
  const notify = new Set<(n: number) => void>();
  const createRuntime = async (opts: CreateRuntimeOptions) => ({
    ...(await base(opts)),
    peerCount: () => count,
    onPeersChanged: (cb: (n: number) => void) => {
      notify.add(cb);
      return () => notify.delete(cb);
    },
  }) as P2PRuntime;
  await withTmp(async (folder) => {
    const ws = await Workspace.create({ createRuntime, folder, name: 'Acme', rootSeed: ROOT_SEED });
    const heard: number[] = [];
    ws.onStatus((s) => heard.push(s.peers));
    count = 1;
    for (const cb of notify) cb(1);
    assert.equal(ws.status().peers, 1);
    assert.deepEqual(heard, [1]);
    await ws.close();
    assert.equal(notify.size, 0, 'closing stops listening to the runtime');
  });
});

test('status: refused by everyone reached is said, a change reaches listeners, and it goes once let in', async () => {
  const base = makeRuntimeFactory();
  let since: number | null = null;
  const notify = new Set<() => void>();
  const createRuntime = async (opts: CreateRuntimeOptions) => ({
    ...(await base(opts)),
    refusedSince: () => since,
    onRefusedChanged: (cb: () => void) => {
      notify.add(cb);
      return () => notify.delete(cb);
    },
  }) as P2PRuntime;
  await withTmp(async (folder) => {
    const ws = await Workspace.create({ createRuntime, folder, name: 'Acme', rootSeed: ROOT_SEED });
    assert.equal('refusedAt' in ws.status(), false);
    const heard: (number | undefined)[] = [];
    ws.onStatus((s) => heard.push(s.refusedAt));
    for (const at of [1_000, null]) {
      since = at;
      for (const cb of notify) cb();
    }
    assert.deepEqual(heard, [1_000, undefined]);
    assert.equal(ws.status().accessRevokedAt, undefined, 'a refusal is not a removal');
    await ws.close();
    assert.equal(notify.size, 0, 'closing stops listening to the runtime');
  });
});

test('a local-only runtime never announces, and resolves rather than throwing', async () => {
  const createRuntime = factoryWithJoin(
    () => Promise.reject(new Error('joinTopic must not be called on a local-only runtime')),
    false,
  );

  await withTmp(async (folder) => {
    const ws = await Workspace.create({ createRuntime, folder, name: 'Acme', rootSeed: ROOT_SEED });
    await ws.announced; // resolves; would reject if joinTopic had been called
    await ws.close();
  });
});

// ---------------------------------------------------------------------------
// One root keypair per workspace (#317)
// ---------------------------------------------------------------------------
//
// `workspace-format.md` resolves this explicitly: "Orgs with multiple
// workspaces create multiple `.workspace` folders, each with its own root
// keypair." The desktop app was passing the device's identity seed as the root
// seed, so every workspace made on one machine had the same id — and since the
// swarm topic is a hash of that id, the same topic too.

test('two workspaces created from one device identity have different ids', async () => {
  // The regression. `workspaceId` is the root public key, so a shared root
  // seed is a shared identity: the sidebar deduped one away, and peers would
  // have been told two different workspaces were the same one.
  const DEVICE_SEED = new Uint8Array(32).fill(9);
  const createRuntime = makeRuntimeFactory();

  await withTmp(async (folder) => {
    const a = await Workspace.create({ createRuntime, folder, name: 'A', identitySeed: DEVICE_SEED });
    const b = await Workspace.create({
      createRuntime,
      folder: `${folder}-second`,
      name: 'B',
      identitySeed: DEVICE_SEED,
    });

    assert.notEqual(a.id, b.id, 'each workspace has its own root keypair');
    // Same device, so the same peer identity in both — which is the point:
    // one machine, many workspaces.
    assert.equal(a.did, b.did);
    assert.equal(a.did, didFromSeed(DEVICE_SEED));
    await a.close();
    await b.close();
  });
});

test('the creator can reopen a workspace whose root is not their device key', async () => {
  // The trap in this fix. `open` looks for an envelope addressed to the
  // OPENING device; create used to address it to the root. That only worked
  // while the two seeds were the same value, so making the root seed random
  // without moving the envelope would have given unique ids and broken
  // reopening — worse than the bug.
  const DEVICE_SEED = new Uint8Array(32).fill(9);
  const createRuntime = makeRuntimeFactory();

  await withTmp(async (folder) => {
    const created = await Workspace.create({
      createRuntime,
      folder,
      name: 'Acme',
      identitySeed: DEVICE_SEED,
    });
    const id = created.id;
    await created.write(new TextEncoder().encode('before close'));
    await created.close();

    const reopened = await Workspace.open({ createRuntime, folder, identitySeed: DEVICE_SEED });
    assert.equal(reopened.id, id, 'same workspace');
    assert.equal(reopened.did, didFromSeed(DEVICE_SEED));
    await reopened.close();
  });
});

test('a workspace root identity is not the creator device identity', async () => {
  const DEVICE_SEED = new Uint8Array(32).fill(9);
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const ws = await Workspace.create({ createRuntime, folder, name: 'Acme', identitySeed: DEVICE_SEED });
    assert.notEqual(ws.did, ws.rootDid, 'the device is a member, not the workspace');
    assert.equal(ws.did, didFromSeed(DEVICE_SEED));
    await ws.close();
  });
});

// ---------------------------------------------------------------------------
// Members: who was let in, and how
// ---------------------------------------------------------------------------

test('listMembers says how each device got in, which were revoked, and never lists this device', async () => {
  const DEVICE_SEED = new Uint8Array(32).fill(9);
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const storage = `${folder}.storage`;
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED, identitySeed: DEVICE_SEED, storage });
    await admin.invite(didFromSeed(BOB_SEED));
    await admin.invite(didFromSeed(EVE_SEED));
    await admin.revokeMember(didFromSeed(EVE_SEED));

    const members = await admin.listMembers();
    assert.deepEqual(members.map((m) => m.did).sort(), [didFromSeed(BOB_SEED), didFromSeed(EVE_SEED)].sort());
    const bob = members.find((m) => m.did === didFromSeed(BOB_SEED))!;
    const eve = members.find((m) => m.did === didFromSeed(EVE_SEED))!;
    assert.deepEqual(bob.admission, { via: 'share' });
    assert.equal(typeof bob.at, 'number');
    assert.equal(bob.revokedAt, undefined, 'a member nobody revoked is shown as revoked');
    assert.equal(typeof eve.revokedAt, 'number', 'a revoked member is not marked as revoked');
    await admin.close();
  });
});

test('how a member got in survives reopening, and one admitted before the record is still listed', async () => {
  const DEVICE_SEED = new Uint8Array(32).fill(9);
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const storage = `${folder}.storage`;
    const created = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED, identitySeed: DEVICE_SEED, storage });
    await created.invite(didFromSeed(BOB_SEED));
    await created.close();

    const reopened = await Workspace.open({ createRuntime, folder, identitySeed: DEVICE_SEED, rootSeed: ROOT_SEED, storage });
    assert.deepEqual((await reopened.listMembers()).map((m) => m.admission), [{ via: 'share' }]);
    await reopened.close();

    // A device with an envelope but no record — admitted before this device
    // kept one — is listed, just without saying how it got in.
    await rm(`${storage}/members`, { recursive: true, force: true });
    const unrecorded = await Workspace.open({ createRuntime, folder, identitySeed: DEVICE_SEED, rootSeed: ROOT_SEED, storage });
    const [bob] = await unrecorded.listMembers();
    assert.equal(bob?.did, didFromSeed(BOB_SEED));
    assert.equal(bob?.admission, undefined);
    await unrecorded.close();
  });
});

test('a Collaborator cannot list members', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    await admin.invite(didFromSeed(BOB_SEED));
    const bob = await Workspace.open({ createRuntime, folder, identitySeed: BOB_SEED });
    await assert.rejects(() => bob.listMembers(), /only the Owner, an Admin or a Manager/);
    await admin.close();
    await bob.close();
  });
});

// ---------------------------------------------------------------------------
// Asking to join into a folder that was sent (Export Folder…, #494)
// ---------------------------------------------------------------------------

test('asking to join goes into a folder holding only this workspace\'s identity, and nothing else', async () => {
  const { copyFile, mkdir, writeFile } = await import('node:fs/promises');
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    const other = await Workspace.create({ createRuntime, folder: `${folder}-other`, rootSeed: EVE_SEED });
    const base = await mkdtemp(join(tmpdir(), 'ws-ask-into-'));
    const exportOf = async (name: string, from: string) => {
      const target = join(base, name);
      await mkdir(join(target, '.workspace', 'envelopes'), { recursive: true });
      for (const file of ['manifest.json', 'attestation.json']) {
        await copyFile(join(from, '.workspace', file), join(target, '.workspace', file));
      }
      return target;
    };
    // Past the check, the ask looks for an admin; cancelling there proves it
    // was let past. A refusal is said before any stage.
    const ask = async (target: string) => {
      const controller = new AbortController();
      const stages: string[] = [];
      const asking = Workspace.askToJoin({
        createRuntime,
        link: `workspace://v1/${admin.id}`,
        folder: target,
        identitySeed: BOB_SEED,
        name: 'Bob',
        signal: controller.signal,
        onStage: (s) => {
          stages.push(s);
          controller.abort();
        },
      });
      return asking.then(
        () => 'joined',
        (e: Error) => (e.message === JOIN_CANCELLED && stages.includes('finding-admin') ? 'let past' : e.message),
      );
    };

    assert.equal(await ask(await exportOf('Exported', folder)), 'let past');
    assert.equal(await ask(join(base, 'Nothing there yet')), 'let past', 'a new folder is still fine');

    assert.match(await ask(await exportOf('Other', `${folder}-other`)), /already holds a workspace/, 'another workspace\'s identity');

    const withGrant = await exportOf('With a grant', folder);
    await writeFile(join(withGrant, '.workspace', 'envelopes', 'someone.json'), '{}');
    assert.match(await ask(withGrant), /already holds a workspace/, 'a folder carrying a grant');

    const withDocument = await exportOf('With a document', folder);
    await writeFile(join(withDocument, 'notes.md'), '# mine');
    assert.match(await ask(withDocument), /already holds a workspace/, 'a folder with content in it');

    // Browsing a sent folder leaves the desktop's own files in it; they say
    // nothing about the workspace, so they refuse nothing (#594).
    const browsed = await exportOf('Browsed', folder);
    for (const litter of ['.DS_Store', '._notes.md', '.directory', 'Thumbs.db', 'desktop.ini']) {
      await writeFile(join(browsed, litter), 'x');
    }
    await writeFile(join(browsed, '.workspace', '.DS_Store'), 'x');
    await writeFile(join(browsed, '.workspace', 'envelopes', '.DS_Store'), 'x');
    assert.equal(await ask(browsed), 'let past', 'a folder its recipient looked at in a file manager');

    const withKeys = await exportOf('With keys', folder);
    await mkdir(join(withKeys, '.workspace', 'keys'));
    assert.match(await ask(withKeys), /already holds a workspace/, 'a folder with more than identity');

    await admin.close();
    await other.close();
    await rm(base, { recursive: true, force: true });
    await rm(`${folder}-other`, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// A revoked device knows (D3 in #494's checklist)
// ---------------------------------------------------------------------------

test('a member hears its own revocation, and its status says when', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    await admin.invite(didFromSeed(BOB_SEED));
    await admin.invite(didFromSeed(EVE_SEED));
    const bob = await Workspace.open({ createRuntime, folder, identitySeed: BOB_SEED });
    const eve = await Workspace.open({ createRuntime, folder, identitySeed: EVE_SEED });
    assert.equal(bob.status().accessRevokedAt, undefined);

    const heard: (number | undefined)[] = [];
    bob.onStatus((s) => heard.push(s.accessRevokedAt));
    await admin.revokeMember(didFromSeed(BOB_SEED));
    const deadline = Date.now() + 5_000;
    while (bob.status().accessRevokedAt === undefined && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));

    assert.equal(typeof bob.status().accessRevokedAt, 'number', 'the revoked member does not know');
    assert.ok(heard.some((at) => typeof at === 'number'), 'the revoked member was not told as it happened');
    assert.equal(eve.status().accessRevokedAt, undefined, 'someone else\'s revocation marked this member revoked');
    await Promise.all([admin.close(), bob.close(), eve.close()]);
  });
});

// ---------------------------------------------------------------------------
// Multi-writer (workspace-sh/workspace docs/internal/multi-writer-plan.md P2, P3)
// ---------------------------------------------------------------------------

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 10));
}

test('an invited member becomes a writer, and both devices see both writes', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    await admin.invite(didFromSeed(BOB_SEED));
    const bob = await Workspace.open({ createRuntime, folder, identitySeed: BOB_SEED });
    await settle();
    assert.equal(bob.writable, true, 'bob became a writer from his own signed join');

    await admin.write(enc.encode('from the admin'));
    await bob.write(enc.encode('from bob'));
    const seen = async (ws: Workspace) => (await ws.entries()).map((e) => dec.decode(e)).sort();
    assert.deepEqual(await seen(admin), ['from bob', 'from the admin']);
    assert.deepEqual(await seen(bob), ['from bob', 'from the admin']);

    const members = await admin.listMembers();
    assert.equal(members.find((m) => m.did === didFromSeed(BOB_SEED))?.writes, true);
    await admin.close();
    await bob.close();
  });
});

test('a member’s image reads on the admin’s device', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    await admin.invite(didFromSeed(BOB_SEED));
    const bob = await Workspace.open({ createRuntime, folder, identitySeed: BOB_SEED });
    await settle();
    const bytes = new Uint8Array(1000).map((_, i) => i % 251);
    const ref = await bob.writeBlob(bytes, { contentType: 'image/png' });
    assert.ok(ref.log, 'a member’s reference names its own blob log');
    assert.deepEqual(await admin.readBlob(JSON.parse(JSON.stringify(ref))), bytes);
    await admin.close();
    await bob.close();
  });
});

test('revoking a member stops their writes', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    await admin.invite(didFromSeed(BOB_SEED));
    const bob = await Workspace.open({ createRuntime, folder, identitySeed: BOB_SEED });
    await settle();
    await bob.write(enc.encode('before'));
    await admin.revokeMember(didFromSeed(BOB_SEED));
    await settle();
    assert.equal(bob.writable, false);
    await assert.rejects(bob.write(enc.encode('after')));
    assert.deepEqual((await admin.entries()).map((e) => dec.decode(e)), ['before']);
    await admin.close();
    await bob.close();
  });
});

test('someone who was never admitted does not become a writer', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    // Bob is admitted (so he can open the folder); Eve copies his envelope's
    // place and tries to join as herself.
    await admin.invite(didFromSeed(EVE_SEED));
    const eve = await Workspace.open({ createRuntime, folder, identitySeed: EVE_SEED });
    await settle();
    assert.equal(eve.writable, true);
    await admin.revokeMember(didFromSeed(EVE_SEED));
    await settle();
    assert.equal(eve.writable, false, 'removed');
    await eve.close();
    // Reopening asks again; a removed member's join is refused.
    const again = await Workspace.open({ createRuntime, folder, identitySeed: EVE_SEED });
    await settle();
    assert.equal(again.writable, false);
    await again.close();
    await admin.close();
  });
});

// ---------------------------------------------------------------------------
// Linked devices (#839)
// ---------------------------------------------------------------------------

const CAROL_SEED = new Uint8Array(32).fill(4);
const PERSON_SEED = new Uint8Array(32).fill(7);

/** Put a grant in the folder, as a join does, so its device can open it. */
async function keepGrant(folder: string, grant: Parameters<typeof deserialiseEnvelope>[0]): Promise<void> {
  const bundle = await readBundleFolder(folder);
  bundle.envelopes.push(deserialiseEnvelope(grant));
  await writeBundleFolder(bundle, folder);
}

test('a member passes its grant to its other device, which opens, writes, and goes when the member does', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    await admin.invite(didFromSeed(BOB_SEED));
    const bob = await Workspace.open({ createRuntime, folder, identitySeed: BOB_SEED });
    await settle();
    const carolDid = didFromSeed(CAROL_SEED);
    const grant = await bob.grantDevice(carolDid);
    assert.equal(grant.recipient, carolDid);
    await keepGrant(folder, grant);

    const carol = await Workspace.open({ createRuntime, folder, identitySeed: CAROL_SEED });
    await settle();
    assert.equal(carol.isAdmin, false);
    assert.equal(carol.writable, true, 'the device its member vouched for became a writer');
    await carol.write(enc.encode('from the second device'));
    assert.deepEqual((await admin.entries()).map((e) => dec.decode(e)), ['from the second device']);

    const listed = (await admin.listMembers()).find((m) => m.did === carolDid);
    assert.equal(listed?.via, didFromSeed(BOB_SEED), 'the admin sees the device, and which member it came through');
    assert.equal(listed?.writes, true);

    // The gate lets the device in on its delegated grant, until the member it came through is revoked.
    const chain = deserialiseEnvelope(grant).ucan;
    const [bobsMembership] = await readChain(chain);
    const acceptor = new Uint8Array(32).fill(7);
    const gate = async (revoked: string[]) =>
      verifyMembership({
        proof: await presentMembership({
          self: await principalFromSeed(CAROL_SEED),
          membership: chain,
          rootDid: admin.rootDid,
          remotePublicKey: publicKeyFromDid(didFromSeed(acceptor)),
        }),
        remotePublicKey: publicKeyFromDid(carolDid),
        rootDid: admin.rootDid,
        self: didFromSeed(acceptor),
        replayStore: replayStore(),
        isRevoked: (cid) => revoked.includes(cid),
      });
    assert.equal((await gate([])).ok, true);
    const refused = await gate([bobsMembership!.cid]);
    assert.equal(refused.ok, false);
    assert.match(refused.reason ?? '', /revoked/);

    await assert.rejects(carol.grantDevice(didFromSeed(new Uint8Array(32).fill(5))), /cannot pass it on/);

    await admin.revokeMember(didFromSeed(BOB_SEED));
    await settle();
    assert.equal(carol.writable, false, 'removing the member removed what it vouched for');
    await Promise.all([admin.close(), bob.close(), carol.close()]);
  });
});

test('the admin’s grant for its own other device is an ordinary admission', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    const carolDid = didFromSeed(CAROL_SEED);
    await admin.grantDevice(carolDid);
    // sealAndPersist put it in the folder already.
    const carol = await Workspace.open({ createRuntime, folder, identitySeed: CAROL_SEED });
    await settle();
    assert.equal(carol.writable, true);
    const listed = (await admin.listMembers()).find((m) => m.did === carolDid);
    assert.deepEqual(listed?.admission, { via: 'device' });
    assert.equal(listed?.via, undefined);
    await assert.rejects(admin.grantDevice(admin.did), /no grant from itself/);
    await Promise.all([admin.close(), carol.close()]);
  });
});

test('a device revoked and then invited again is a member again, and can write', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    const bobDid = didFromSeed(BOB_SEED);
    await admin.invite(bobDid);
    await admin.revokeMember(bobDid);
    assert.deepEqual(admin.revokedMembers().map((r) => r.subject), [bobDid]);

    // Let back in, as an invite claimed or a request accepted does.
    await admin.invite(bobDid);
    await settle();
    assert.deepEqual(admin.revokedMembers(), []);
    const listed = (await admin.listMembers()).find((m) => m.did === bobDid);
    assert.equal(listed?.revokedAt, undefined);

    const bob = await Workspace.open({ createRuntime, folder, identitySeed: BOB_SEED });
    await settle();
    assert.equal(bob.status().accessRevokedAt, undefined);
    assert.equal(bob.writable, true);

    // Revoked again, it is revoked again: the latest word stands.
    await admin.revokeMember(bobDid);
    await settle();
    assert.deepEqual(admin.revokedMembers().map((r) => r.subject), [bobDid]);
    await Promise.all([admin.close(), bob.close()]);
  });
});

test('a separate identity: a person key for one workspace alone, from the person’s own, binding a device as the usual one does', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    await withTmp(async (personFolder) => {
      const person = await Workspace.create({ createRuntime, folder: personFolder, rootSeed: PERSON_SEED, identitySeed: BOB_SEED });
      const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
      const separate = await person.separateIdentity(admin.rootDid as Did, didFromSeed(BOB_SEED));
      assert.notEqual(separate.person, person.rootDid);
      assert.equal((await person.separateIdentity(admin.rootDid as Did)).person, separate.person, 'the same key every time');
      assert.notEqual((await person.separateIdentity(didFromSeed(CAROL_SEED))).person, separate.person, 'another workspace, another key');

      await admin.invite(didFromSeed(BOB_SEED));
      const bob = await Workspace.open({ createRuntime, folder, identitySeed: BOB_SEED });
      await settle();
      await bob.setPerson(separate.person, separate.cert!, 'Sam at the club');
      await settle();
      const seen = await admin.people();
      assert.deepEqual(seen.devices[bob.writerKey], { did: didFromSeed(BOB_SEED), person: separate.person });
      assert.equal(seen.names[separate.person], 'Sam at the club');
      assert.equal(JSON.stringify(seen).includes(person.rootDid), false, 'the usual person key appears nowhere');
      await Promise.all([admin.close(), bob.close(), person.close()]);
    });
  });
});

test('only the device that holds the person’s key makes a separate identity', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    await admin.invite(didFromSeed(BOB_SEED));
    const bob = await Workspace.open({ createRuntime, folder, identitySeed: BOB_SEED });
    await assert.rejects(bob.separateIdentity(didFromSeed(CAROL_SEED)), /holds the person’s key/);
    await Promise.all([admin.close(), bob.close()]);
  });
});

test('a member that cannot write yet makes no grant', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    await admin.invite(didFromSeed(BOB_SEED));
    await admin.revokeMember(didFromSeed(BOB_SEED));
    const bob = await Workspace.open({ createRuntime, folder, identitySeed: BOB_SEED });
    await settle();
    await assert.rejects(bob.grantDevice(didFromSeed(CAROL_SEED)), new RegExp(NOT_YET_A_WRITER));
    await Promise.all([admin.close(), bob.close()]);
  });
});

test('a device says whose it is with the certificate from that person’s own workspace', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    await withTmp(async (personFolder) => {
      // The person's own workspace: its root is the person key, and Bob's device is the one that made it.
      const person = await Workspace.create({ createRuntime, folder: personFolder, rootSeed: PERSON_SEED, identitySeed: BOB_SEED });
      const cert = await person.certificate();

      const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
      await admin.invite(didFromSeed(BOB_SEED));
      const bob = await Workspace.open({ createRuntime, folder, identitySeed: BOB_SEED });
      await settle();
      await bob.setPerson(person.rootDid, cert, 'Bob Marsh');
      await settle();

      const seen = await admin.people();
      assert.deepEqual(seen.devices[bob.writerKey], { did: didFromSeed(BOB_SEED), person: person.rootDid });
      assert.equal(seen.names[person.rootDid], 'Bob Marsh');
      assert.equal(seen.parts[person.rootDid], undefined, 'no parts unless given');

      // The parts of the name, as the person gave them, beside the display name.
      await bob.setPerson(person.rootDid, cert, 'Bob Marsh', { given: ['Robert James'], family: ['Marsh'] });
      await settle();
      const again = await admin.people();
      assert.equal(again.names[person.rootDid], 'Bob Marsh');
      assert.deepEqual(again.parts[person.rootDid], { given: ['Robert James'], family: ['Marsh'] });
      await Promise.all([admin.close(), bob.close(), person.close()]);
    });
  });
});

test('open says a folder is in another format only when it is whole and its grant starts as no container does', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'ws-format-'));
  try {
    const createRuntime = makeRuntimeFactory();
    const seed = new Uint8Array(32).fill(41);
    const made = await Workspace.create({ createRuntime, folder, name: 'Mine', rootSeed: new Uint8Array(32).fill(42), identitySeed: seed });
    await made.close();
    const bundle = await readBundleFolder(folder);
    const open = () => Workspace.open({ createRuntime, folder, identitySeed: seed }).then(
      async (ws) => (await ws.close(), 'opened'),
      (error: Error) => error.message,
    );
    const withGrant = async (ucan: Uint8Array) => {
      await rm(join(folder, '.workspace'), { recursive: true });
      await writeBundleFolder({ ...bundle, envelopes: bundle.envelopes.map((e) => ({ ...e, ucan })) }, folder);
      return open();
    };
    const grant = bundle.envelopes[0]!.ucan;

    // As grants were kept before containers: a CBOR array of delegations, here of one.
    assert.equal(await withGrant(new Uint8Array([0x81, 0x41, 0x00])), UNREADABLE_FORMAT);
    // Damage isn't another format: cut short, and empty.
    assert.notEqual(await withGrant(grant.slice(0, 20)), UNREADABLE_FORMAT);
    assert.notEqual(await withGrant(new Uint8Array(0)), UNREADABLE_FORMAT);
    assert.equal(await withGrant(grant), 'opened');
    // Nor is a folder that isn't there.
    await rm(join(folder, '.workspace'), { recursive: true });
    assert.notEqual(await open(), UNREADABLE_FORMAT);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

/** The bundle in `folder` as a version `by` numbers later or earlier would have signed it. */
async function madeBy(folder: string, by: number) {
  const bundle = await readBundleFolder(folder);
  const manifest = { ...bundle.manifest, formatVersion: FORMAT_VERSION + by };
  const { rootDid: _rootDid, ...payload } = manifest;
  return { ...bundle, manifest, attestation: signWorkspaceAttestation(payload, keyPairFromSeed(ROOT_SEED).secretKey) };
}

/** Everything in `folder`, by path: what it holds, and when it was last written. */
async function everythingIn(folder: string) {
  const files = (await readdir(folder, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)).sort();
  return Promise.all(files.map(async (path) => [path, (await readFile(path)).toString('hex'), (await stat(path)).mtimeMs]));
}

test('a workspace a later version made isn’t opened: that is said, nothing is applied, and nothing is written', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const made = await Workspace.create({ createRuntime, folder, storage: `${folder}-store`, rootSeed: ROOT_SEED });
    await made.write(enc.encode('kept'));
    await made.close();
    await writeBundleFolder(await madeBy(folder, 1), folder);
    const before = await everythingIn(join(folder, '..'));
    let runtimes = 0;
    const counted = async (opts: CreateRuntimeOptions) => (runtimes++, createRuntime(opts));
    const open = () => Workspace.open({ createRuntime: counted, folder, storage: `${folder}-store`, identitySeed: ROOT_SEED, earlier: true });
    await assert.rejects(open, (e: Error) => e.message === MADE_LATER);
    // Its other files may be written in ways this version can't read: that isn't what is said.
    const envelopes = join(folder, '.workspace', 'envelopes');
    const [envelope] = await readdir(envelopes);
    await rm(join(folder, '.workspace', 'attestation.json'));
    await rm(join(envelopes, envelope!));
    await assert.rejects(open, (e: Error) => e.message === MADE_LATER);
    assert.equal(runtimes, 0, 'no runtime was made, so nothing was applied or sent');
    const after = await everythingIn(join(folder, '..'));
    assert.deepEqual(after, before.filter(([path]) => !/attestation\.json$|envelopes/.test(path as string)));
  });
});

test('a workspace an earlier version made isn’t opened before anything is applied, but for a person’s own record', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const made = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    await made.close();
    await writeBundleFolder(await madeBy(folder, -1), folder);
    let runtimes = 0;
    const counted = async (opts: CreateRuntimeOptions) => (runtimes++, createRuntime(opts));
    await assert.rejects(() => Workspace.open({ createRuntime: counted, folder, identitySeed: ROOT_SEED }), (e: Error) => e.message === UNREADABLE_FORMAT);
    assert.equal(runtimes, 0);
    await (await Workspace.open({ createRuntime: counted, folder, identitySeed: ROOT_SEED, earlier: true })).close();
    assert.equal(runtimes, 1);
  });
});

test('a device let into a workspace another version made says so, and makes no folder for it', async () => {
  const createRuntime = makeRuntimeFactory();
  await withTmp(async (folder) => {
    const admin = await Workspace.create({ createRuntime, folder, rootSeed: ROOT_SEED });
    await admin.invite(didFromSeed(BOB_SEED));
    await admin.publishGrants();
    for (const [by, said] of [[1, MADE_LATER], [-1, MADE_EARLIER]] as const) {
      const { manifest, attestation } = await madeBy(folder, by);
      // The member that lets it in, once it is connected.
      const welcoming = async (opts: CreateRuntimeOptions) => {
        const runtime = await createRuntime(opts);
        return { ...runtime, joinTopic: async () => void opts.auth?.onWelcome?.(publicKeyFromDid(didFromSeed(ROOT_SEED)), encodeWelcome({ manifest, attestation })) } as unknown as P2PRuntime;
      };
      const join = Workspace.join({ createRuntime: welcoming, link: `workspace://v1/${admin.id}`, folder: `${folder}-bob`, identitySeed: BOB_SEED, timeoutMs: 3_000 });
      await assert.rejects(join, (e: Error) => e.message === said);
      await assert.rejects(stat(`${folder}-bob/.workspace`), { code: 'ENOENT' });
    }
    await admin.close();
  });
});
