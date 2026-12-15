// Managing from any Admin's or Manager's device (docs/permissions/roles-and-sharing.md
// § Changing access): grants delivered in the base, removal enforced at every
// member's gate from the log, and grants that stop holding (whoever made them
// was removed or revoked) delivered again by an Admin's or the Owner's device
// on sight.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import b4a from 'b4a';
import {
  didFromSeed,
  keyPairFromSeed,
  publicKeyFromDid,
  type ConnectionAuth,
  type CreateRuntimeOptions,
  type Did,
  type Log,
  type LogKey,
  type P2PRuntime,
} from '@workspace.sh/p2p-runtime';
import {
  consumeBundle,
  createEnvelope,
  presentMembership,
  principalFromSeed,
  publishDelivery,
  readBundleFolder,
} from '@workspace.sh/portable-bootstrap';
import { readChains } from '@workspace.sh/ucan-boundary';

import {
  admitMember,
  askToWrite,
  deliverGrant,
  membership,
  removalHolds,
  removeMember,
  setRole,
  systemRecords,
  vouchForDevice,
  workspaceApply,
  type Signer,
} from '../src/base.ts';
import { Workspace } from '../src/index.ts';
import { cutOff, fakeBases, reconnect } from './fake-base.ts';
import { ROOT, ROOT_DID, asRoot, linked, member } from './signers.ts';

const K = new Uint8Array(32).fill(9);
const seed = (n: number) => new Uint8Array(32).fill(n);
const did = (s: Uint8Array): Did => didFromSeed(s);

// ---------------------------------------------------------------------------
// In the log
// ---------------------------------------------------------------------------

const ADA = seed(50);
const MAX = seed(51);
const BOB = seed(52);
const EVE = seed(53);
const CAROL = seed(54);

/** The root's base, a second device's copy, Ada (Admin) and Max (Manager), and Bob (Collaborator) and Eve (Viewer). */
async function inTheLog() {
  let key = '';
  const owner = await fakeBases('owner-d').createBase({ encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
  key = owner.key;
  const other = await fakeBases('other-d').openBase(key, { encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
  const root = await asRoot();
  await admitMember(owner, root, ROOT_DID, did(ADA), 'admin');
  await admitMember(owner, root, ROOT_DID, did(MAX), 'manager');
  await admitMember(owner, root, ROOT_DID, did(BOB));
  await admitMember(owner, root, ROOT_DID, did(EVE), 'viewer');
  await other.update();
  return { owner, other, ada: await member(ADA, 'admin'), max: await member(MAX, 'manager') };
}

const grant = (to: Uint8Array, by: Signer, role: 'admin' | 'manager' | 'editor' | 'viewer') =>
  createEnvelope({ did: did(to), resource: 'workspace://v1/test', key: K, role }, by.principal, ...(by.membership ? [by.membership] : []));

const delivered = async (base: Parameters<typeof systemRecords>[0]) =>
  (await systemRecords(base)).flatMap((r) => (r.t === 'deliver' ? [{ to: r.to, role: r.role, by: r.by }] : []));

test('a Manager delivers a grant it can make in the base, optimistically; the log keeps who it is for and from whom', async () => {
  const { owner, other, max } = await inTheLog();
  await deliverGrant(other, await grant(EVE, max, 'viewer'));
  await owner.update();
  assert.deepEqual(await delivered(owner), [{ to: did(EVE), role: 'viewer', by: did(MAX) }]);
  // A Manager's delegations cover a Collaborator's and a Manager's, never an Admin's.
  await grant(BOB, max, 'editor');
  await grant(BOB, max, 'manager');
  await assert.rejects(grant(BOB, max, 'admin'), /cannot give/);
});

test('the log takes a grant only for a member, for the role it gives that member now, from someone who reaches it', async () => {
  const { owner, other, ada, max } = await inTheLog();
  // Not a member.
  await deliverGrant(owner, await grant(CAROL, ada, 'editor'));
  // Not the role the log gives Eve.
  await deliverGrant(owner, await grant(EVE, ada, 'editor'));
  // From a Collaborator, whose chain does reach Eve's role.
  await deliverGrant(other, await grant(EVE, await member(BOB), 'viewer'));
  // A Manager's grant for an Admin's role it holds no delegation for: refused as it is made.
  await assert.rejects(grant(ADA, max, 'admin'), /cannot give/);
  await owner.update();
  assert.deepEqual(await delivered(owner), []);

  // The role first, then its grant: taken, once.
  await setRole(owner, ada, ROOT_DID, did(EVE), 'editor');
  const envelope = await grant(EVE, ada, 'editor');
  await deliverGrant(owner, envelope);
  await deliverGrant(owner, envelope);
  assert.deepEqual(await delivered(owner), [{ to: did(EVE), role: 'editor', by: did(ADA) }]);
});

test('a removed Manager’s grant is not taken', async () => {
  const { owner, other, max } = await inTheLog();
  await removeMember(owner, await asRoot(), ROOT_DID, did(MAX));
  await other.update();
  await deliverGrant(other, await grant(EVE, max, 'viewer'));
  await owner.update();
  assert.deepEqual(await delivered(owner), []);
});

test('a removal names the member and the devices it vouched for, with the invocation the gate sends; admitting again clears it', async () => {
  const { owner } = await inTheLog();
  const key = owner.key;
  const bobsBase = await fakeBases('bob-d').openBase(key, { encryptionKey: K, apply: workspaceApply(() => key, ROOT_DID) });
  const bob = await member(BOB);
  await askToWrite(bobsBase, bob, ROOT_DID, undefined);
  const carol = await linked(CAROL, bob);
  await vouchForDevice(bobsBase, did(CAROL), carol.membership!);
  assert.equal(membership(await systemRecords(owner)).via.get(did(CAROL)), did(BOB));

  await removeMember(owner, await member(ADA, 'admin'), ROOT_DID, did(BOB));
  const { removals } = membership(await systemRecords(owner));
  assert.deepEqual([...removals.keys()].sort(), [did(BOB), did(CAROL)].sort());
  const removal = removals.get(did(CAROL))!;
  assert.equal(removal.did, did(BOB));
  assert.equal(typeof removal.ucan, 'string');
  assert.ok(typeof removal.at === 'number' && Math.abs(removal.at - Date.now() / 1000) < 60);

  await admitMember(owner, await asRoot(), ROOT_DID, did(BOB));
  assert.deepEqual([...membership(await systemRecords(owner)).removals.keys()], [did(CAROL)], 'its device needs vouching for again');
});

test('a removal a peer sends is believed only for this device, by someone this device’s log says reaches it', async () => {
  const { owner, other, ada, max } = await inTheLog();
  await removeMember(owner, ada, ROOT_DID, did(BOB));
  const removal = (await systemRecords(owner)).find((r) => r.t === 'remove')!;
  const container = new Uint8Array(b4a.from((removal as { ucan: string }).ucan, 'base64'));
  // Bob's device, before its copy of the log holds the removal.
  const before = (await systemRecords(owner)).filter((r) => r.t !== 'remove');
  assert.equal((await removalHolds(container, ROOT_DID, [did(BOB)], before))?.did, did(BOB));
  assert.equal(await removalHolds(container, ROOT_DID, [did(EVE)], before), null, 'about someone else');

  // A Manager signs a removal of an Admin, which the log refuses; the Admin's device doesn't believe it either.
  await removeMember(other, max, ROOT_DID, did(ADA));
  await owner.update();
  assert.equal(membership(await systemRecords(owner)).removals.has(did(ADA)), false, 'the gate refuses no Admin');
  const { invocationContainer, invoke, chainFor } = await import('@workspace.sh/ucan-boundary');
  const proofs = chainFor(await readChains(max.membership!), '/workspace/manage/members/remove')!;
  const forged = invocationContainer(await invoke({ issuer: max.principal, subject: ROOT_DID, cmd: '/workspace/manage/members/remove', args: { did: did(ADA) }, proofs, expiration: null }));
  assert.equal(await removalHolds(forged, ROOT_DID, [did(ADA)], await systemRecords(owner)), null);
});

// ---------------------------------------------------------------------------
// From the SDK, with each device's gate
// ---------------------------------------------------------------------------

interface Backing {
  blocks: Uint8Array[];
  listeners: Set<() => void>;
}

/** In-memory runtimes sharing their logs, keeping each device's gate so a test can put two devices' gates face to face. */
function runtimes() {
  const store = new Map<string, Backing>();
  const gates = new Map<Did, ConnectionAuth>();
  let counter = 0;
  const viewOf = (key: string, writable: boolean): Log => {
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
  };
  const createRuntime = async (opts: CreateRuntimeOptions): Promise<P2PRuntime> => {
    const self = didFromSeed(opts.identitySeed!);
    if (opts.auth) gates.set(self, opts.auth);
    return {
      ...fakeBases(self),
      async ready() {},
      did: () => self,
      async createLog(name?: string) {
        const key = name === undefined ? `log${counter++}`.padEnd(8, '0') : `named-${self}-${name}`;
        if (!store.has(key)) store.set(key, { blocks: [], listeners: new Set() });
        return viewOf(key, true);
      },
      async openLog(key: LogKey) {
        if (!store.has(key)) store.set(key, { blocks: [], listeners: new Set() });
        return viewOf(key, false);
      },
      async joinTopic() {},
      async leaveTopic() {},
      async close() {},
    } as P2PRuntime;
  };
  /** Whether `to`'s gate admits `from` now; `refused` gets what it sends `from` when it doesn't. */
  const meet = async (to: Did, from: Did, refused?: (why: Uint8Array[]) => void) => {
    const gate = gates.get(to)!;
    const ok = await gate.verify(publicKeyFromDid(from), await gates.get(from)!.present(publicKeyFromDid(to)));
    if (!ok) refused?.(gate.refusal?.(publicKeyFromDid(from)) ?? []);
    return ok;
  };
  return { createRuntime, gates, meet, keyLog: (key: string) => viewOf(key, true) };
}

async function until(what: string, check: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const OWNER_S = ROOT;
const ADA_S = seed(60);
const MAX_S = seed(61);
const BOB_S = seed(62);
const EVE_S = seed(63);

/** The Owner's device with Ada (Admin), Max (Manager), Bob (Collaborator) and Eve (Viewer) invited, each open on its own device. */
async function team(folder: string) {
  const net = runtimes();
  const owner = await Workspace.create({ createRuntime: net.createRuntime, folder, rootSeed: OWNER_S });
  await owner.invite(did(ADA_S), 'admin');
  await owner.invite(did(MAX_S), 'manager');
  await owner.invite(did(BOB_S));
  await owner.invite(did(EVE_S), 'viewer');
  const open = (identitySeed: Uint8Array) => Workspace.open({ createRuntime: net.createRuntime, folder, identitySeed });
  const [ada, max, bob, eve] = [await open(ADA_S), await open(MAX_S), await open(BOB_S), await open(EVE_S)];
  await until('Ada and Bob to write', () => ada.writable && bob.writable);
  return { net, owner, ada, max, bob, eve, all: [owner, ada, max, bob, eve] };
}

async function inFolder(fn: (folder: string) => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), 'ws-manager-'));
  try {
    await fn(join(base, 'Acme.workspace'));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

/** The command and issuer of each delegation a device holds last in its chains. */
const leaves = async (ws: Workspace) => (await readChains(ws.membership())).map((c) => ({ cmd: c.at(-1)!.cmd, by: c.at(-1)!.issuer }));

test('an Admin’s regrant reaches a member while the Owner’s device is closed', async () => {
  await inFolder(async (folder) => {
    const { owner, ada, eve, all } = await team(folder);
    await owner.close();
    await ada.setMemberRole(did(EVE_S), 'editor');
    await until('Eve to take up the Admin’s grant and write', () => eve.writable);
    assert.deepEqual(await leaves(eve), [{ cmd: '/workspace/files', by: did(ADA_S) }]);
    await eve.write(new TextEncoder().encode('{"v":"from eve"}'));
    await until('Ada to read it', () => ada.length >= 1);
    await Promise.all(all.slice(1).map((w) => w.close()));
  });
});

test('an Admin removes a member the Owner invited: every gate refuses it, drops it, and tells it why; let back in, it is admitted again', async () => {
  await inFolder(async (folder) => {
    const { net, owner, ada, bob, eve, all } = await team(folder);
    const bobDid = did(BOB_S);
    assert.equal(await net.meet(owner.did, bobDid), true);
    // The Owner's device holds Bob's connection open, as the runtime does after the gate admits it.
    const dropped: Uint8Array[][] = [];
    const stop = net.gates.get(owner.did)!.watchAdmitted!((key, why) => {
      if (b4a.equals(key, publicKeyFromDid(bobDid))) dropped.push(why);
    });

    // Bob's device is cut off as it is removed, so the removal never reaches it through the log.
    cutOff(bobDid);
    await ada.revokeMember(bobDid);
    await until('the Owner’s device to drop Bob', () => dropped.length > 0);
    stop();
    for (const gate of [owner.did, ada.did, eve.did]) assert.equal(await net.meet(gate, bobDid), false, `${gate} still admits Bob`);
    // No `/ucan/revoke`: only an issuer in the chain may revoke, and the root issued Bob's.
    assert.deepEqual(owner.revokedMembers(), []);
    // The reason: the signed removal, which Bob's device checks before it believes it.
    assert.equal(bob.status().accessRevokedAt, undefined);
    net.gates.get(bobDid)!.onRefused!(publicKeyFromDid(ada.did), dropped[0]!.at(-1)!);
    await until('Bob to learn it was removed', () => bob.status().accessRevokedAt !== undefined);
    assert.ok(Math.abs(bob.status().accessRevokedAt! - Date.now()) < 60_000);
    const listed = (await ada.listMembers()).find((m) => m.did === bobDid);
    assert.ok(listed?.revokedAt !== undefined, 'the Admin’s list says Bob was removed');

    // Let back in by the Admin: every gate admits Bob's device again, on the grant it already holds.
    await ada.invite(bobDid);
    await until('the gates to admit Bob again', async () => (await net.meet(owner.did, bobDid)) && (await net.meet(eve.did, bobDid)));
    await reconnect(bobDid);
    await until('Bob to read that it is back', () => bob.status().accessRevokedAt === undefined);
    await bob.write(new TextEncoder().encode('{"v":"back"}'));
    await until('the Owner to read it', () => owner.length >= 1);
    await Promise.all(all.map((w) => w.close()));
  });
});

test('a Manager removes a Collaborator; a Manager’s removal of an Admin changes nothing at any gate', async () => {
  await inFolder(async (folder) => {
    const { net, owner, ada, max, bob, all } = await team(folder);
    await max.revokeMember(bob.did);
    await until('the Owner’s gate to refuse Bob', async () => !(await net.meet(owner.did, bob.did)));
    await assert.rejects(max.revokeMember(ada.did), /above what this device may change/);
    await assert.rejects(max.setMemberRole(ada.did, 'viewer'), /above what this device may change/);
    await assert.rejects(max.invite(did(seed(64)), 'admin'), /may not give the role admin/);

    // The same removal made anyway, as a modified app would: the log refuses it, so no gate does.
    const { manifest } = await readBundleFolder(folder);
    const key = manifest.logs!.data;
    const rogue = await fakeBases('rogue-max').openBase(key, { encryptionKey: K, apply: workspaceApply(() => key, owner.rootDid) });
    await removeMember(rogue, { principal: await principalFromSeed(MAX_S), membership: max.membership() }, owner.rootDid, ada.did);
    for (const gate of [owner.did, max.did]) assert.equal(await net.meet(gate, ada.did), true, `${gate} refuses Ada`);
    assert.equal((await owner.listMembers()).find((m) => m.did === ada.did)?.revokedAt, undefined);
    await Promise.all(all.map((w) => w.close()));
  });
});

test('a Manager makes a Viewer a Collaborator and delivers the grant itself, with the Owner’s device closed; the member writes', async () => {
  await inFolder(async (folder) => {
    const { owner, max, eve, all } = await team(folder);
    await owner.close();
    await until('the Manager to write, as a Collaborator does', () => max.writable);
    await max.setMemberRole(eve.did, 'editor');
    await until('Eve to take up the Manager’s grant and write', () => eve.writable);
    assert.deepEqual(await leaves(eve), [{ cmd: '/workspace/files', by: max.did }]);
    await eve.write(new TextEncoder().encode('{"v":"from eve"}'));
    await until('Max to read it', () => max.length >= 1);
    await max.setMemberRole(eve.did, 'viewer');
    await until('Eve to stop writing', () => !eve.writable);
    await until('Eve to hold the Manager’s viewer grant', async () => (await leaves(eve))[0]?.cmd === '/workspace/files/read');
    assert.deepEqual(await leaves(eve), [{ cmd: '/workspace/files/read', by: max.did }]);
    await Promise.all(all.slice(1).map((w) => w.close()));
  });
});

test('a workspace made before deliveries moved into the base: a grant on the root’s key delivery log is still taken up', async () => {
  await inFolder(async (folder) => {
    const { net, owner, eve, all } = await team(folder);
    const bundle = await readBundleFolder(folder);
    const { mine } = await consumeBundle(bundle, owner.did, keyPairFromSeed(OWNER_S).secretKey);
    const resource = mine!.resource;
    const k0 = mine!.key;
    const root = await principalFromSeed(OWNER_S);
    // Closed, so no device delivers on sight: the role, and its grant on the key delivery log, as the root used to.
    await owner.close();
    const key = bundle.manifest.logs!.data;
    const rawBase = await fakeBases('old-root').openBase(key, { encryptionKey: k0, apply: workspaceApply(() => key, owner.rootDid) });
    await rawBase.update();
    await setRole(rawBase, { principal: root, membership: null }, owner.rootDid, eve.did, 'editor');
    await publishDelivery(net.keyLog(bundle.manifest.logs!.keyDelivery), await createEnvelope({ did: eve.did, resource, key: k0, role: 'editor' }, root));
    await until('Eve to take up the grant and write', () => eve.writable);
    assert.deepEqual(await leaves(eve), [{ cmd: '/workspace/files', by: owner.rootDid }]);
    await Promise.all(all.slice(1).map((w) => w.close()));
  });
});

test('a Manager another Admin removed lets nobody in: a grant it makes for a new device is refused at every gate', async () => {
  await inFolder(async (folder) => {
    const { net, owner, ada, max, bob, all } = await team(folder);
    const zed = seed(65);
    const { manifest } = await readBundleFolder(folder);
    const { mine } = await consumeBundle(await readBundleFolder(folder), owner.did, keyPairFromSeed(OWNER_S).secretKey);
    const minted = await createEnvelope({ did: did(zed), resource: mine!.resource, key: mine!.key, role: 'viewer' }, await principalFromSeed(MAX_S), max.membership());
    const zedAt = async (gate: Did) =>
      net.gates.get(gate)!.verify(
        publicKeyFromDid(did(zed)),
        await presentMembership({ self: await principalFromSeed(zed), membership: minted.ucan, rootDid: manifest.rootDid, remotePublicKey: publicKeyFromDid(gate) }),
      );
    assert.equal(await zedAt(owner.did), true, 'while the Manager is a member, what it grants holds');

    // Removed by an Admin: no `/ucan/revoke` (the root issued its delegation), only the log's record.
    await ada.revokeMember(max.did);
    assert.deepEqual(owner.revokedMembers(), []);
    await until('every gate to refuse what the removed Manager granted', async () => !(await zedAt(owner.did)) && !(await zedAt(bob.did)));
    const late = await createEnvelope({ did: did(seed(66)), resource: mine!.resource, key: mine!.key, role: 'viewer' }, await principalFromSeed(MAX_S), max.membership());
    assert.equal(
      await net.gates.get(owner.did)!.verify(
        publicKeyFromDid(did(seed(66))),
        await presentMembership({ self: await principalFromSeed(seed(66)), membership: late.ucan, rootDid: manifest.rootDid, remotePublicKey: publicKeyFromDid(owner.did) }),
      ),
      false,
      'nor one it makes after',
    );
    await Promise.all(all.map((w) => w.close()));
  });
});

test('the Owner revokes an Admin: a member that Admin regranted is regranted on sight from the root, and comes back on the grant its refusal carries', async () => {
  await inFolder(async (folder) => {
    const { net, owner, ada, max, eve, all } = await team(folder);
    await ada.setMemberRole(eve.did, 'editor');
    await until('Eve to hold the Admin’s grant', async () => (await leaves(eve))[0]?.by === ada.did);
    assert.equal(await net.meet(owner.did, eve.did), true);

    // Eve is cut off as it happens: she gets her new grant from a gate that refuses her, not from the log.
    cutOff(eve.did);
    await owner.revokeMember(ada.did);
    assert.equal(await net.meet(max.did, eve.did), false, 'a chain through the revoked Admin is refused');
    await until(
      'Eve to be let in on a grant from the root',
      async () => {
        if (await net.meet(owner.did, eve.did, (why) => why.forEach((w) => net.gates.get(eve.did)!.onRefused!(publicKeyFromDid(owner.did), w)))) return true;
        await new Promise((r) => setTimeout(r, 100));
        return false;
      },
      10_000,
    );
    assert.deepEqual(await leaves(eve), [{ cmd: '/workspace/files', by: owner.rootDid }]);
    assert.equal(await net.meet(max.did, eve.did), true);
    await reconnect(eve.did);
    await Promise.all(all.map((w) => w.close()));
  });
});
