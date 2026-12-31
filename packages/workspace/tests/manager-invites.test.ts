// Invite links and requests to join, answered by any Admin's or Manager's
// device as well as the Owner's (docs/permissions/join-by-link.md § Claiming an
// invite, "Any admin admits"; docs/permissions/roles-and-sharing.md § Levels):
// an invite made from a device's own chain, for a role no higher than its own;
// a claim checked against the log as it is now; a use count kept per
// answering device; and an invite taken back from the device that made it,
// or the Owner's or an Admin's, in the log.

import { test, type TestContext } from 'node:test';
import b4a from 'b4a';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  didFromSeed,
  keyPairFromSeed,
  publicKeyFromDid,
  type ConnectionAuth,
  type CreateRuntimeOptions,
  type Did,
  type P2PRuntime,
  type RequestChannel,
} from '@workspace.sh/p2p-runtime';
import {
  commitmentFor,
  consumeEnvelope,
  decodeInvite,
  decodeRequestMessage,
  encodeGrantIndex,
  encodeRequestMessage,
  INVITE_COMMAND,
  MAX_ANSWERING,
  MAX_GRANTS,
  readGrantIndex,
} from '@workspace.sh/portable-bootstrap';
import { chainContainer, chainFor, delegate, invocationContainer, invoke, principalFromSeed, readChain, readChains, type Delegated } from '@workspace.sh/ucan-boundary';

import { admitMember, answeringDevices, membership, recordInvite, removeMember, roleOf, systemRecords, uninvite, workspaceApply } from '../src/base.ts';
import { disk } from '../src/admin-records.ts';
import { Workspace } from '../src/index.ts';
import { fakeBases } from './fake-base.ts';
import { ROOT, ROOT_DID, asRoot } from './signers.ts';
import { tokenOf } from './invite-chains.ts';

const seed = (n: number) => new Uint8Array(32).fill(n);
const did = (s: Uint8Array): Did => didFromSeed(s);

const ADA_S = seed(80);
const MAX_S = seed(81);
const BOB_S = seed(82);
const CAROL_S = seed(83);
const DAN_S = seed(84);
const ERIN_S = seed(85);

/** In-memory runtimes sharing one base, keeping each device's connection auth so a test can reach its request door. */
function runtimes() {
  const doors = new Map<Did, ConnectionAuth>();
  const logs = new Map<string, Uint8Array[]>();
  /** Every grant index the Owner's device published, oldest first. */
  const indexes: Uint8Array[] = [];
  const createRuntime = async (opts: CreateRuntimeOptions): Promise<P2PRuntime> => {
    const self = didFromSeed(opts.identitySeed!);
    if (opts.auth) doors.set(self, opts.auth);
    let counter = 0;
    const log = (key: string, writable: boolean) => {
      if (!logs.has(key)) logs.set(key, []);
      const blocks = logs.get(key)!;
      return {
        key,
        writable,
        get length() {
          return blocks.length;
        },
        async append(b: Uint8Array) {
          blocks.push(b);
          return blocks.length;
        },
        async get(i: number) {
          return blocks[i]!;
        },
        on() {
          return () => {};
        },
        async close() {},
      };
    };
    return {
      ...fakeBases(self),
      async ready() {},
      did: () => self,
      async createLog() {
        return log(`${self}-log${counter++}`, true);
      },
      async openLog(key: string) {
        return log(key, false);
      },
      async joinTopic() {},
      async leaveTopic() {},
      async putRecord() {
        return '00'.repeat(32);
      },
      async putSignedRecord(_keyPair: unknown, value: Uint8Array) {
        indexes.push(value);
      },
      async close() {},
    } as unknown as P2PRuntime;
  };
  return { createRuntime, doors, indexes };
}

async function until(what: string, check: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** The Owner's device, with Ada (Admin), Max (Manager) and Bob (Collaborator) each open on its own device. */
async function team(folder: string) {
  const net = runtimes();
  const owner = await Workspace.create({ createRuntime: net.createRuntime, folder, rootSeed: ROOT });
  await owner.invite(did(ADA_S), 'admin');
  await owner.invite(did(MAX_S), 'manager');
  await owner.invite(did(BOB_S));
  const open = (identitySeed: Uint8Array) => Workspace.open({ createRuntime: net.createRuntime, folder, identitySeed });
  const [ada, max, bob] = [await open(ADA_S), await open(MAX_S), await open(BOB_S)];
  await until('Ada and Max to write', () => ada.writable && max.writable);
  return { net, owner, ada, max, bob, all: [owner, ada, max, bob] };
}

async function inFolder(fn: (folder: string) => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), 'ws-invites-'));
  try {
    await fn(join(base, 'Acme.workspace'));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

type Answer = { verdict: string; inviteId: string };
const answer = (ws: Workspace, invitation: Uint8Array, claimer: Uint8Array): Promise<Answer> =>
  (ws as unknown as { answerClaim(i: Uint8Array, c: Did): Promise<Answer> }).answerClaim(invitation, did(claimer));


/** A claim of `chain`'s invite, signed with its key, by the device `who`, for the role it gives. */
async function claimWith(keySeed: Uint8Array, chain: readonly Delegated[], rootDid: Did, who: Uint8Array): Promise<Uint8Array> {
  const role = chain.at(-1)!.meta?.role;
  const invocation = await invoke({
    issuer: await principalFromSeed(keySeed),
    subject: rootDid,
    cmd: INVITE_COMMAND,
    args: { did: did(who), role },
    proofs: [...chain],
    ttl: 60,
  });
  return invocationContainer(invocation);
}

const claimOf = async (link: string, rootDid: Did, who: Uint8Array) => {
  const token = tokenOf(link);
  return claimWith(token.seed, await readChain(token.chain), rootDid, who);
};

/** A request channel to `ws`'s door, as the runtime hands one over, recording what `ws` sends. */
function channelTo(net: ReturnType<typeof runtimes>, ws: Workspace, from: Uint8Array) {
  const sent: Uint8Array[] = [];
  const listeners: Array<(bytes: Uint8Array) => void> = [];
  const channel: RequestChannel = {
    remotePublicKey: publicKeyFromDid(did(from)),
    send: (bytes) => void sent.push(bytes),
    onMessage: (cb) => void listeners.push(cb),
    onClose: () => {},
    close: () => {},
  };
  const door = net.doors.get(ws.did)!.requests!;
  assert.equal(door.accepts?.(), true, 'the door is open');
  door.onChannel!(channel);
  return {
    say: (bytes: Uint8Array) => listeners.forEach((cb) => cb(bytes)),
    heard: () => sent.map((b) => decodeRequestMessage(b)),
  };
}

/** The grant a door sent `who`, opened as the joining device opens it, with the issuer and command of each leaf. */
async function grantSent(heard: ReturnType<typeof decodeRequestMessage>[], ws: Workspace, who: Uint8Array) {
  const grant = heard.find((m) => m.kind === 'grant');
  assert.ok(grant !== undefined && grant.kind === 'grant', `a grant was sent: ${JSON.stringify(heard.map((m) => m.kind))}`);
  const envelope = { recipient: did(who), resource: `workspace://v1/${ws.id}`, ucan: grant.ucan, wrappedKey: grant.wrappedKey };
  await consumeEnvelope(envelope, did(who), keyPairFromSeed(who).secretKey, ws.rootDid);
  return (await readChains(grant.ucan)).map((c) => ({ cmd: c.at(-1)!.cmd, by: c.at(-1)!.issuer })).sort((a, b) => a.cmd.localeCompare(b.cmd));
}

const baseOf = (ws: Workspace) => (ws as unknown as { base: Parameters<typeof systemRecords>[0] }).base;
const stateOf = async (ws: Workspace) => membership(await systemRecords(baseOf(ws)));
const roleInLog = async (ws: Workspace, who: Uint8Array) => {
  const state = await stateOf(ws);
  return state.members.has(did(who)) ? roleOf(state, did(who)) : undefined;
};

test('an Admin’s invite gives up to an Admin, a Manager’s up to a Manager: an Admin invite made on a Manager’s chain is refused at claim', async () => {
  await inFolder(async (folder) => {
    const { owner, ada, max, bob, all } = await team(folder);
    await assert.rejects(max.createInvite({ role: 'admin' }), /may not give the role admin/);
    await assert.rejects(bob.createInvite(), /only the Owner, an Admin or a Manager/);

    // Made from the device's own chain: the invite's delegation is the maker's, under its grant.
    const fromAda = await ada.createInvite({ role: 'admin' });
    const chain = await readChain(tokenOf(fromAda.link).chain);
    assert.deepEqual(chain.map((d) => d.issuer), [owner.rootDid, ada.did]);
    assert.equal(chain.at(-1)!.cmd, INVITE_COMMAND);
    assert.equal((await answer(owner, await claimOf(fromAda.link, owner.rootDid, CAROL_S), CAROL_S)).verdict, 'ok');

    // An Admin invite on a Manager's chain, made by hand since createInvite won't: its policy holds the
    // role to Admin, which the Manager doesn't reach, so every device answering refuses it.
    const key = seed(99);
    const held = chainFor(await readChains(max.membership()), INVITE_COMMAND)!;
    const forged = await delegate({
      issuer: await principalFromSeed(MAX_S),
      audience: (await principalFromSeed(key)).did(),
      subject: owner.rootDid,
      cmd: INVITE_COMMAND,
      policy: [['==', '.role', 'admin']],
      expiration: Math.floor(Date.now() / 1000) + 3600,
      meta: { role: 'admin', uses: 1 },
    });
    // Nor does the log take it as an invite.
    await recordInvite(baseOf(max), chainContainer([...held, forged]), Date.now());
    assert.equal((await stateOf(owner)).invites.has(forged.cid), false);
    for (const ws of [owner, ada, max]) {
      const verdict = (await answer(ws, await claimWith(key, [...held, forged], owner.rootDid, DAN_S), DAN_S)).verdict;
      assert.equal(verdict, 'revoked', `answered on ${ws === owner ? 'the Owner’s' : ws === ada ? 'Ada’s' : 'Max’s'} device`);
    }
    // A Manager's own invite, for a Manager, holds.
    const fromMax = await max.createInvite({ role: 'manager' });
    assert.equal((await answer(ada, await claimOf(fromMax.link, owner.rootDid, DAN_S), DAN_S)).verdict, 'ok');
    await Promise.all(all.map((w) => w.close()));
  });
});

test('an invite the Owner made is answered by an Admin over the request channel with the Owner’s device closed, for its role', async () => {
  await inFolder(async (folder) => {
    const { net, owner, ada, max, bob, all } = await team(folder);
    const { link } = await owner.createInvite({ role: 'manager' });
    const forAdmin = await owner.createInvite({ role: 'admin' });
    const rootDid = owner.rootDid;
    await owner.close();
    await ada.setRequestsEnabled(true);

    const wire = channelTo(net, ada, CAROL_S);
    wire.say(encodeRequestMessage({ kind: 'claim', name: 'Carol', invitation: await claimOf(link, rootDid, CAROL_S) }));
    await until('Ada to answer the claim', () => wire.heard().length > 0);
    // Delegated on by Ada, for a Manager's commands; the log gives Carol that role.
    assert.deepEqual(await grantSent(wire.heard(), ada, CAROL_S), [
      { cmd: '/workspace/files', by: ada.did },
      { cmd: '/workspace/manage', by: ada.did },
    ]);
    assert.equal(await roleInLog(ada, CAROL_S), 'manager');
    assert.deepEqual(
      (await ada.listMembers()).find((m) => m.did === did(CAROL_S))?.admission,
      { via: 'invite', inviteId: (await readChain(tokenOf(link).chain)).at(-1)!.cid },
    );
    // An Owner's invite for an Admin is one a Manager can't give: left to another device, with nothing spent.
    assert.equal((await answer(max, await claimOf(forAdmin.link, rootDid, DAN_S), DAN_S)).verdict, 'unknown');
    assert.equal(max.listInvites().find((i) => i.id === forAdmin.record.id)?.usesLeft, 1, 'nothing spent on Max’s device');
    assert.equal((await answer(ada, await claimOf(forAdmin.link, rootDid, DAN_S), DAN_S)).verdict, 'ok');
    await Promise.all([ada, max, bob].map((w) => w.close()));
    void all;
  });
});

test('a Manager answers a request to join; a Collaborator can’t take requests', async () => {
  await inFolder(async (folder) => {
    const { net, owner, max, bob, all } = await team(folder);
    await assert.rejects(bob.setRequestsEnabled(true), /only the Owner, an Admin or a Manager/);
    await max.setRequestsEnabled(true);
    assert.equal(max.requestsEnabled, true);

    const nonce = new Uint8Array(32).fill(5);
    const wire = channelTo(net, max, ERIN_S);
    wire.say(encodeRequestMessage({ kind: 'ask', name: 'Erin', commitment: commitmentFor(nonce) }));
    wire.say(encodeRequestMessage({ kind: 'reveal', nonce }));
    await until('the request to wait on Max', () => max.listRequests().length === 1);
    const [request] = max.listRequests();
    assert.equal(request!.did, did(ERIN_S));
    await max.respondToRequest(request!.id, 'accept');
    assert.deepEqual(await grantSent(wire.heard(), max, ERIN_S), [{ cmd: '/workspace/files', by: max.did }]);
    assert.equal(await roleInLog(owner, ERIN_S), 'editor');
    await Promise.all(all.map((w) => w.close()));
  });
});

test('an invite’s uses are counted on each device that answers it: a single-use invite is claimed once on each (the documented limit)', async () => {
  await inFolder(async (folder) => {
    const { owner, ada, max, all } = await team(folder);
    const { link, record } = await ada.createInvite({ role: 'editor', uses: 1 });
    await max.setRequestsEnabled(true);
    assert.equal((await answer(ada, await claimOf(link, owner.rootDid, CAROL_S), CAROL_S)).verdict, 'ok');
    assert.equal(ada.listInvites().find((i) => i.id === record.id)?.usesLeft, 0);
    // Max hasn't heard of Ada's claim: it learns of the invite from this one, with the use its delegation names.
    assert.equal((await answer(max, await claimOf(link, owner.rootDid, DAN_S), DAN_S)).verdict, 'ok');
    assert.equal((await answer(max, await claimOf(link, owner.rootDid, ERIN_S), ERIN_S)).verdict, 'used');
    assert.equal((await answer(ada, await claimOf(link, owner.rootDid, ERIN_S), ERIN_S)).verdict, 'used');
    await Promise.all(all.map((w) => w.close()));
  });
});

test('a Manager takes back its own invite in the log, and every device answering honours it; another Manager’s record isn’t honoured', async () => {
  await inFolder(async (folder) => {
    const { owner, ada, max, bob, all } = await team(folder);
    const mine = await max.createInvite();
    assert.equal(await max.revokeInvite(mine.record.id), true);
    assert.equal(await max.revokeInvite(mine.record.id), false, 'revoking twice is not a second change');
    assert.equal(max.listInvites().find((i) => i.id === mine.record.id)?.revoked, true);
    for (const ws of [owner, ada, max]) {
      assert.equal((await answer(ws, await claimOf(mine.link, owner.rootDid, CAROL_S), CAROL_S)).verdict, 'revoked');
    }

    // Ada's invite: a Manager that didn't make it can't take it back, nor can a Collaborator; an Admin can.
    const adas = await ada.createInvite();
    await assert.rejects(max.revokeInvite(adas.record.id), /only the device that made an invite, the Owner or an Admin/);
    await assert.rejects(bob.revokeInvite(adas.record.id), /only the Owner, an Admin or a Manager/);
    // A record Max writes anyway (the log takes it: Max manages) is not honoured where a claim is answered.
    const signer = { principal: await principalFromSeed(MAX_S), membership: max.membership() };
    await uninvite((max as unknown as { base: Parameters<typeof uninvite>[0] }).base, signer, owner.rootDid, adas.record.id);
    assert.equal((await answer(owner, await claimOf(adas.link, owner.rootDid, DAN_S), DAN_S)).verdict, 'ok');

    // The Owner's device takes back one it didn't make, in the log too.
    const another = await max.createInvite();
    assert.equal(await owner.revokeInvite(another.record.id), true);
    assert.equal((await answer(ada, await claimOf(another.link, owner.rootDid, ERIN_S), ERIN_S)).verdict, 'revoked');
    await Promise.all(all.map((w) => w.close()));
  });
});

test('an invite an Admin made is answered by a Manager that learnt of it from the log; its use is in the log, so the Admin then says it is used', async () => {
  await inFolder(async (folder) => {
    const { net, owner, ada, max, bob, all } = await team(folder);
    const { link, record } = await ada.createInvite({ role: 'editor', uses: 1 });
    const log = await stateOf(owner);
    assert.deepEqual(
      { ...log.invites.get(record.id), at: 0 },
      {
        t: 'invite',
        id: record.id,
        maker: ada.did,
        role: 'editor',
        expiresAt: Math.floor(record.expiresAt / 1000),
        uses: 1,
        at: 0,
        cid: record.id,
        // The invite's key and its chain, which a joiner holding the seed alone is given (workspace-protocol#197).
        key: didFromSeed(tokenOf(link).seed),
        chain: record.chain,
      },
      'the log has what an answer needs, and no secret',
    );

    // Max never heard from Ada: its door opens for the invite the log names, without requests on.
    assert.equal(max.requestsEnabled, false);
    await until('Max to answer the invite', () => net.doors.get(max.did)!.requests!.accepts!() === true);
    assert.equal(net.doors.get(bob.did)!.requests!.accepts!(), false, 'a Collaborator answers no invites');
    // A third device lists it, with who made it.
    await until('the Owner’s device to list it', () => owner.listInvites().some((i) => i.id === record.id));
    assert.equal(owner.listInvites().find((i) => i.id === record.id)?.maker, ada.did);
    assert.equal(bob.listInvites().length, 0, 'a Collaborator sees no invites');

    const wire = channelTo(net, max, CAROL_S);
    wire.say(encodeRequestMessage({ kind: 'claim', name: 'Carol', invitation: await claimOf(link, owner.rootDid, CAROL_S) }));
    await until('Max to answer the claim', () => wire.heard().length > 0);
    assert.deepEqual(await grantSent(wire.heard(), max, CAROL_S), [{ cmd: '/workspace/files', by: max.did }]);
    assert.equal((await stateOf(ada)).inviteUses.get(record.id)?.has(did(CAROL_S)), true);

    // The use is in the log: Ada, which made the invite and answered nothing, refuses the next claim.
    assert.equal((await answer(ada, await claimOf(link, owner.rootDid, DAN_S), DAN_S)).verdict, 'used');
    await until('the Owner’s device to list it as used', () => owner.listInvites().find((i) => i.id === record.id)?.usesLeft === 0);

    // Taken back by Ada, it is listed as taken back everywhere.
    assert.equal(await ada.revokeInvite(record.id), true);
    await until('Max to list it as taken back', () => max.listInvites().find((i) => i.id === record.id)?.revoked === true);
    await Promise.all(all.map((w) => w.close()));
  });
});

test('the grant index names the Owner’s device and the Admins’ and Managers’ devices a joiner may meet through a relay, and follows the log', async () => {
  await inFolder(async (folder) => {
    const { net, owner, ada, max, all } = await team(folder);
    const named = () => {
      const last = net.indexes.at(-1);
      return last === undefined ? [] : readGrantIndex(last).answering.map((k) => b4a.toString(k, 'hex'));
    };
    const keys = (...dids: Did[]) => dids.map((d) => b4a.toString(publicKeyFromDid(d), 'hex'));
    await until('the index to name the Owner, Ada and Max', () => JSON.stringify(named()) === JSON.stringify(keys(owner.did, ada.did, max.did)));
    await owner.revokeMember(max.did);
    await until('the index to drop Max', () => JSON.stringify(named()) === JSON.stringify(keys(owner.did, ada.did)));
    await Promise.all(all.map((w) => w.close()));
  });
});

test('the answering devices are capped so the index stays one DHT record: Admins before Managers, newest first', async () => {
  let key = '';
  const base = await fakeBases('owner-cap').createBase({ encryptionKey: new Uint8Array(32).fill(9), apply: workspaceApply(() => key, ROOT_DID) });
  key = base.key;
  const root = await asRoot();
  const owner = did(seed(70));
  for (let i = 71; i <= 73; i++) await admitMember(base, root, ROOT_DID, did(seed(i)), 'manager');
  for (let i = 74; i <= 77; i++) await admitMember(base, root, ROOT_DID, did(seed(i)), 'admin');
  await admitMember(base, root, ROOT_DID, did(seed(78)));
  await removeMember(base, root, ROOT_DID, did(seed(77)));
  const state = membership(await systemRecords(base));
  assert.deepEqual(answeringDevices(state, ROOT_DID, owner, MAX_ANSWERING), [owner, did(seed(76)), did(seed(75)), did(seed(74))]);
  assert.deepEqual(answeringDevices(state, ROOT_DID, owner, 6), [owner, did(seed(76)), did(seed(75)), did(seed(74)), did(seed(73)), did(seed(72))]);
  // Full: MAX_GRANTS grants and MAX_ANSWERING devices, under the 1,300 bytes the public DHT carried.
  const entries = Array.from({ length: MAX_GRANTS }, () => ({ tag: new Uint8Array(16), hash: new Uint8Array(32) }));
  const full = encodeGrantIndex(entries, answeringDevices(state, ROOT_DID, owner, MAX_ANSWERING).map(publicKeyFromDid));
  assert.ok(full.length <= 1_300, `${full.length} bytes`);
});

test('a claim under a delegation onward from an invite’s key is no invite: no use counted, nothing admitted (#192 review, 6)', async () => {
  await inFolder(async (folder) => {
    const { owner, all } = await team(folder);
    const made = await owner.createInvite({ role: 'viewer', uses: 1 });
    const token = tokenOf(made.link);
    const chain = await readChain(token.chain);
    // Whoever holds the link passes its key's authority to a key of its own, as many times as it likes.
    const onward = seed(98);
    const passed = await delegate({
      issuer: await principalFromSeed(token.seed),
      audience: (await principalFromSeed(onward)).did(),
      subject: owner.rootDid,
      cmd: INVITE_COMMAND,
      policy: chain.at(-1)!.policy,
      expiration: chain.at(-1)!.expiration,
      meta: chain.at(-1)!.meta,
    });
    const verdict = (await answer(owner, await claimWith(onward, [...chain, passed], owner.rootDid, DAN_S), DAN_S)).verdict;
    assert.notEqual(verdict, 'ok');
    // Nor is a delegation to a key that no device recorded as an invite: no uninvite or use count could name it.
    const unrecorded = seed(97);
    const handMade = await delegate({
      issuer: await principalFromSeed(ROOT),
      audience: (await principalFromSeed(unrecorded)).did(),
      subject: owner.rootDid,
      cmd: INVITE_COMMAND,
      policy: [['==', '.role', 'viewer']],
      expiration: Math.floor(Date.now() / 1000) + 3600,
      meta: { role: 'viewer', uses: 1 },
    });
    assert.notEqual((await answer(owner, await claimWith(unrecorded, [handMade], owner.rootDid, DAN_S), DAN_S)).verdict, 'ok');
    // The invite itself still has its one use.
    assert.equal((await answer(owner, await claimOf(made.link, owner.rootDid, ERIN_S), ERIN_S)).verdict, 'ok');
    await Promise.all(all.map((w) => w.close()));
  });
});

// ---------------------------------------------------------------------------
// What this device keeps of its invites is on the disk first
// ---------------------------------------------------------------------------

/** A disk that takes its time, or refuses: what happened, in the order it did. */
function slowDisk(t: TestContext) {
  const events: string[] = [];
  const write = disk.write;
  const state = { events, fails: false };
  disk.write = async (path, text) => {
    // Turns of the loop, more than anything here takes that doesn't wait for this.
    for (let i = 0; i < 400; i++) await new Promise((r) => setImmediate(r));
    if (state.fails) throw new Error('no room');
    await write(path, text);
    const kind = path.split('/').at(-2)!;
    const [one] = JSON.parse(text) as [{ usesLeft?: number; revoked?: boolean }?];
    events.push(kind !== 'invites' ? kind : one === undefined ? 'no invites' : one.revoked ? 'revoked' : `uses ${one.usesLeft}`);
  };
  t.after(() => void (disk.write = write));
  const quiet = console.warn;
  console.warn = () => {};
  t.after(() => void (console.warn = quiet));
  return state;
}

const made = (net: ReturnType<typeof runtimes>, folder: string) => Workspace.create({ createRuntime: net.createRuntime, folder, rootSeed: ROOT, storage: `${folder}.storage` });
const again = (net: ReturnType<typeof runtimes>, folder: string) => Workspace.open({ createRuntime: net.createRuntime, folder, rootSeed: ROOT, identitySeed: ROOT, storage: `${folder}.storage` });
/** The invites a device has on its disk, whatever is still in its memory. */
const onDisk = async (folder: string): Promise<{ usesLeft: number; revoked: boolean }[]> => {
  const dir = `${folder}.storage/invites`;
  const [file] = await readdir(dir).catch(() => []);
  return file === undefined ? [] : JSON.parse(await readFile(join(dir, file), 'utf8'));
};

test('there is no link until its invite is on the disk; where it can’t be, making it fails, and nothing is left of it', async (t) => {
  await inFolder(async (folder) => {
    const net = runtimes();
    const owner = await made(net, folder);
    const slow = slowDisk(t);
    await owner.createInvite();
    slow.events.push('link');
    assert.deepEqual(slow.events, ['uses 1', 'link']);

    slow.fails = true;
    await assert.rejects(owner.createInvite(), /couldn’t keep a record of the invite, so it wasn’t made: no room/);
    assert.equal(owner.listInvites().length, 1, 'not in the list');
    assert.equal((await stateOf(owner)).invites.size, 1, 'nor in the log');
    slow.fails = false;
    await owner.createInvite();
    assert.equal(owner.listInvites().length, 2);
    await owner.close();
  });
});

test('nobody is let in with an invite before its use is on the disk, by one route or two; where it can’t be, it isn’t used', async (t) => {
  await inFolder(async (folder) => {
    const net = runtimes();
    const owner = await made(net, folder);
    const { link } = await owner.createInvite();
    const slow = slowDisk(t);

    slow.fails = true;
    assert.equal((await answer(owner, await claimOf(link, owner.rootDid, CAROL_S), CAROL_S)).verdict, 'unknown', 'left to another device');
    assert.equal(owner.listInvites()[0]!.usesLeft, 1);
    slow.fails = false;

    const wires = [channelTo(net, owner, CAROL_S), channelTo(net, owner, CAROL_S)];
    for (const wire of wires) {
      wire.say(encodeRequestMessage({ kind: 'claim', name: 'Carol', invitation: await claimOf(link, owner.rootDid, CAROL_S) }));
    }
    await until('both to be answered', () => wires.every((w) => w.heard().length > 0), 20_000);
    assert.deepEqual(wires.map((w) => w.heard()[0]!.kind), ['grant', 'grant']);
    assert.deepEqual((await onDisk(folder)).map((i) => i.usesLeft), [0]);
    // The use, and then how she got in, before the log let her in.
    assert.ok(slow.events.indexOf('uses 0') !== -1 && slow.events.indexOf('uses 0') < slow.events.indexOf('members'), slow.events.join());
    await owner.close();

    const reopened = await again(net, folder);
    assert.equal((await answer(reopened, await claimOf(link, reopened.rootDid, DAN_S), DAN_S)).verdict, 'used');
    await reopened.close();
  });
});

test('the use is on the disk when the claim is answered', async (t) => {
  await inFolder(async (folder) => {
    const net = runtimes();
    const owner = await made(net, folder);
    const { link } = await owner.createInvite();
    slowDisk(t);
    assert.equal((await answer(owner, await claimOf(link, owner.rootDid, CAROL_S), CAROL_S)).verdict, 'ok');
    assert.deepEqual((await onDisk(folder)).map((i) => i.usesLeft), [0]);
    await owner.close();
  });
});

test('an invite taken back stays so, and one that couldn’t be can be asked again', async (t) => {
  await inFolder(async (folder) => {
    const net = runtimes();
    const owner = await made(net, folder);
    const { link, record } = await owner.createInvite();
    const log = (owner as unknown as { keyDeliveryLog: { append: (b: Uint8Array) => Promise<number> } }).keyDeliveryLog;
    const append = log.append;
    log.append = async () => Promise.reject(new Error('no room'));
    await assert.rejects(owner.revokeInvite(record.id), /no room/);
    assert.equal(owner.listInvites()[0]!.revoked, false, 'not said to be taken back');
    log.append = append;

    slowDisk(t);
    assert.equal(await owner.revokeInvite(record.id), true);
    assert.deepEqual((await onDisk(folder)).map((i) => i.revoked), [true]);
    assert.equal((await answer(owner, await claimOf(link, owner.rootDid, CAROL_S), CAROL_S)).verdict, 'revoked');
    await owner.close();
  });
});

test('a workspace that closes has kept how each member got in, and closes though it can’t', async (t) => {
  await inFolder(async (folder) => {
    const net = runtimes();
    const owner = await made(net, folder);
    const slow = slowDisk(t);
    const records = (owner as unknown as { records: { met: { changed(): void }; members: { changed(): void } } }).records;
    // Changed, and nobody waits for it but closing.
    records.members.changed();
    records.met.changed();
    await owner.close();
    slow.events.push('closed');
    assert.deepEqual([...slow.events.slice(0, -1)].sort(), ['members', 'met']);
    assert.equal(slow.events.at(-1), 'closed');

    const reopened = await again(net, folder);
    slow.fails = true;
    (reopened as unknown as { records: typeof records }).records.members.changed();
    await reopened.close();
  });
});
