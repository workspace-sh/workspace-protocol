// The Node IPC path, exercised through a real spawned child (#N).
//
// This module exists to prove the IPC layer with no native or Xcode
// involvement, and until now nothing tested the create half of it. The gap let
// a two-line omission survive: `createWorkspace` sent `rootSeedHex` and not
// `identitySeedHex`, so the child fell back to the root seed, sealed the
// bootstrap envelope to the ROOT's DID, and the machine that created the
// workspace could not reopen it.
//
// A grep says otherwise — `openWorkspace` in the same file does send it — which
// is why this is tested by round-tripping rather than by inspecting params. The
// assertion that matters is "the creating device can reopen its own workspace",
// and nothing weaker would have caught it.

import { containerEncode } from '@workspace.sh/ucan-boundary';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { didFromSeed } from '@workspace.sh/p2p-runtime';
import { encodeInvite } from '@workspace.sh/portable-bootstrap';
import { NodeTransport } from '@workspace.sh/p2p-runtime/ipc';
import { CHILD_ENDED, RemoteWorkspace } from '../src/ipc/remote-base.ts';
import { askToJoinWorkspace, createWorkspace, joinWorkspace, openWorkspace } from '../src/ipc/remote.node.ts';
import { JOIN_CANCELLED, type AskStage, type JoinStage } from '../src/index.ts';

const ROOT_SEED = new Uint8Array(32).fill(7);
// Deliberately NOT the root seed: the bug is invisible when they are equal.
const DEVICE_SEED = new Uint8Array(32).fill(11);

test('the device that creates a workspace can reopen it', async () => {
  const base = await mkdtemp(join(tmpdir(), 'ws-remote-node-'));
  const folder = join(base, 'acme.workspace');
  try {
    const created = await createWorkspace({
      folder,
      name: 'Acme',
      storage: join(base, 'store'),
      rootSeed: ROOT_SEED,
      identitySeed: DEVICE_SEED,
      // No swarm: these tests copy folders, they never replicate (#254).
      bootstrap: [],
    });
    await created.close();

    // The same device, by the same seed. Without the fix this rejects with
    // "no envelope addressed to did:key:…" — the envelope was sealed to the
    // root's DID, and this device is not that.
    const reopened = await openWorkspace({
      folder,
      storage: join(base, 'store'),
      identitySeed: DEVICE_SEED,
      bootstrap: [],
    });
    assert.equal(typeof reopened.id, 'string');
    assert.ok(reopened.id.length > 0);
    await reopened.close();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('through a real child, a join reports its stage and a cancel reaches it while it runs', async () => {
  const base = await mkdtemp(join(tmpdir(), 'ws-remote-node-'));
  try {
    const root = didFromSeed(new Uint8Array(32).fill(9));
    const stages: JoinStage[] = [];
    const controller = new AbortController();
    const started = Date.now();
    await assert.rejects(
      () =>
        joinWorkspace({
          link: `workspace://v1/${root.slice('did:key:'.length)}`,
          folder: join(base, 'Joined.workspace'),
          storage: join(base, 'store'),
          identitySeed: DEVICE_SEED,
          // No DHT, so nothing is ever found: the join would run until its timeout.
          bootstrap: [],
          timeoutMs: 60_000,
          onProgress: (stage) => {
            stages.push(stage);
            controller.abort();
          },
          signal: controller.signal,
        }),
      (e: Error) => e.message === JOIN_CANCELLED,
    );
    assert.deepEqual(stages, ['finding-grant']);
    assert.ok(Date.now() - started < 20_000, `took ${Date.now() - started} ms`);

    // Already cancelled: the cancel follows the join onto the pipe at once,
    // usually in the same chunk. Queued behind the join, it would only be
    // read after the 60 s timeout.
    const again = Date.now();
    await assert.rejects(
      () =>
        joinWorkspace({
          link: `workspace://v1/${root.slice('did:key:'.length)}`,
          folder: join(base, 'Joined.workspace'),
          storage: join(base, 'store'),
          identitySeed: DEVICE_SEED,
          bootstrap: [],
          timeoutMs: 60_000,
          signal: AbortSignal.abort(),
        }),
      (e: Error) => e.message === JOIN_CANCELLED,
    );
    assert.ok(Date.now() - again < 20_000, `took ${Date.now() - again} ms`);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('through a real child, an ask reports its stage and a cancel reaches it while it runs', async () => {
  const base = await mkdtemp(join(tmpdir(), 'ws-remote-node-'));
  try {
    const root = didFromSeed(new Uint8Array(32).fill(21));
    const stages: AskStage[] = [];
    const controller = new AbortController();
    const started = Date.now();
    await assert.rejects(
      () =>
        askToJoinWorkspace({
          link: `workspace://v1/${root.slice('did:key:'.length)}`,
          folder: join(base, 'Asked.workspace'),
          storage: join(base, 'store'),
          identitySeed: DEVICE_SEED,
          name: 'a phone',
          // No DHT, so no admin is ever found: the ask would run until its
          // own timeout.
          bootstrap: [],
          timeoutMs: 60_000,
          onStage: (stage) => {
            stages.push(stage);
            controller.abort();
          },
          signal: controller.signal,
        }),
      (e: Error) => e.message === JOIN_CANCELLED,
    );
    assert.deepEqual(stages, ['finding-admin']);
    assert.ok(Date.now() - started < 20_000, `took ${Date.now() - started} ms`);

    // Already cancelled: reaches the child at once, the same as a join's.
    const again = Date.now();
    await assert.rejects(
      () =>
        askToJoinWorkspace({
          link: `workspace://v1/${root.slice('did:key:'.length)}`,
          folder: join(base, 'Asked.workspace'),
          storage: join(base, 'store'),
          identitySeed: DEVICE_SEED,
          name: 'a phone',
          bootstrap: [],
          timeoutMs: 60_000,
          signal: AbortSignal.abort(),
        }),
      (e: Error) => e.message === JOIN_CANCELLED,
    );
    assert.ok(Date.now() - again < 20_000, `took ${Date.now() - again} ms`);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('through a real child, an invite crosses as the link spells it, and a near-miss is refused there', async () => {
  // The invite reaches the child as z-base-32 TEXT and the child decodes it,
  // so the strictness a bearer token needs — refuse every near-miss rather
  // than guess — now lives on that side. These prove it moved rather than
  // disappeared.
  const base = await mkdtemp(join(tmpdir(), 'ws-remote-node-'));
  try {
    const root = didFromSeed(new Uint8Array(32).fill(22));
    const link = `workspace://v1/${root.slice('did:key:'.length)}`;
    const ask = (invite: string, signal?: AbortSignal, onStage?: (s: AskStage) => void) =>
      askToJoinWorkspace({
        link,
        folder: join(base, `Claimed-${invite.length}-${Math.random()}.workspace`),
        storage: join(base, 'store'),
        identitySeed: DEVICE_SEED,
        name: 'a laptop',
        invite,
        bootstrap: [],
        timeoutMs: 60_000,
        ...(signal === undefined ? {} : { signal }),
        ...(onStage === undefined ? {} : { onStage }),
      });

    // A well-formed invite is accepted by the child, which goes on to look
    // for an admin — there is none without a DHT, so cancel once it starts.
    const good = encodeInvite({ seed: new Uint8Array(32).fill(7) });
    const controller = new AbortController();
    const stages: AskStage[] = [];
    await assert.rejects(
      () =>
        ask(good, controller.signal, (stage) => {
          stages.push(stage);
          controller.abort();
        }),
      (e: Error) => e.message === JOIN_CANCELLED,
    );
    assert.deepEqual(stages, ['finding-admin'], 'a valid invite never reached the point of looking for an admin');

    // Every way a string can be almost an invite, refused before anything is
    // sent — and none of them is a JOIN_CANCELLED or a timeout.
    const nearMisses: Array<[string, string]> = [
      [good.slice(0, -1), 'copied one character short'],
      [`${good}y`, 'one character too many'],
      [good.replace(/.$/, '9'), 'non-canonical final character'],
      [good.replace(/^./, '0'), 'a character outside the alphabet'],
      [good.toUpperCase(), 'upper case'],
      ['', 'empty'],
    ];
    for (const [invite, what] of nearMisses) {
      const started = Date.now();
      await assert.rejects(
        () => ask(invite),
        (e: Error) => e.message !== JOIN_CANCELLED && !/online/.test(e.message),
        `${what} was not refused outright`,
      );
      assert.ok(Date.now() - started < 20_000, `${what} waited instead of refusing (${Date.now() - started} ms)`);
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('through a real child, a claim with no admin online says it is waiting, and an ask does not borrow the word', async () => {
  // An invite lasts a week, so a claim usually starts with the admin offline.
  // It must say it is waiting rather than sit on its opening stage — and an
  // ASK must not pick up the same stage from the same timer, since for an ask
  // `waiting-for-admin` means an admin's channel is open and a person is
  // looking at the request.
  const base = await mkdtemp(join(tmpdir(), 'ws-remote-node-'));
  try {
    const root = didFromSeed(new Uint8Array(32).fill(23));
    const link = `workspace://v1/${root.slice('did:key:'.length)}`;
    const run = async (invite: string | undefined) => {
      const stages: AskStage[] = [];
      const controller = new AbortController();
      const cancelLater = setTimeout(() => controller.abort(), 7_000);
      await assert.rejects(
        () =>
          askToJoinWorkspace({
            link,
            folder: join(base, `W-${Math.random()}.workspace`),
            storage: join(base, 'store'),
            identitySeed: DEVICE_SEED,
            name: 'a laptop',
            ...(invite === undefined ? {} : { invite }),
            bootstrap: [],
            timeoutMs: 60_000,
            onStage: (stage) => stages.push(stage),
            signal: controller.signal,
          }),
        (e: Error) => e.message === JOIN_CANCELLED,
      );
      clearTimeout(cancelLater);
      return stages;
    };

    assert.deepEqual(await run(encodeInvite({ seed: new Uint8Array(32).fill(7) })), ['finding-admin', 'waiting-for-admin']);
    assert.deepEqual(await run(undefined), ['finding-admin'], 'an ask with no admin borrowed the claim\'s waiting stage');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('through a real child, requests can be switched on and off and the inbox read', async () => {
  const base = await mkdtemp(join(tmpdir(), 'ws-remote-node-'));
  const folder = join(base, 'acme.workspace');
  const ADMIN_SEED = new Uint8Array(32).fill(31);
  try {
    const admin = await createWorkspace({
      folder,
      name: 'Acme',
      storage: join(base, 'store'),
      rootSeed: ADMIN_SEED,
      identitySeed: ADMIN_SEED,
      bootstrap: [],
    });

    assert.deepEqual(await admin.listRequests(), []);
    assert.equal(await admin.setRequestsEnabled(true), true);
    assert.equal(await admin.setRequestsEnabled(false), false);
    // Still nothing pending — this is the wire round-trip, not the exchange
    // itself, which yarn p2p:smoke:request-to-join proves against a real peer.
    assert.deepEqual(await admin.listRequests(), []);

    await admin.close();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('through a real child, invites are minted, listed and taken back', async () => {
  const base = await mkdtemp(join(tmpdir(), 'ws-remote-node-'));
  const folder = join(base, 'acme.workspace');
  const ADMIN_SEED = new Uint8Array(32).fill(33);
  try {
    const admin = await createWorkspace({
      folder,
      name: 'Acme',
      storage: join(base, 'store'),
      rootSeed: ADMIN_SEED,
      identitySeed: ADMIN_SEED,
      bootstrap: [],
    });

    assert.deepEqual(await admin.listInvites(), []);

    const { link, invite } = await admin.createInvite({ label: 'for a laptop' });
    // The link carries the secret and the record does not — this is the whole
    // property the store is built around, so it is checked over the wire too.
    // The workspace's id and the invite key's seed, each in z-base-32 (workspace-protocol#59, #197).
    assert.match(link, /^workspace:\/\/v1\/[ybndrfg8ejkmcpqxot1uwisza345h769]{52}#invite=[ybndrfg8ejkmcpqxot1uwisza345h769]{52}$/);
    const secret = link.slice(link.indexOf('#invite=') + '#invite='.length);
    assert.equal(JSON.stringify(invite).includes(secret), false, 'a record carried the secret over the wire');
    assert.equal(invite.usesLeft, 1);
    assert.equal(invite.revoked, false);
    assert.equal(invite.label, 'for a laptop');

    const listed = await admin.listInvites();
    assert.deepEqual(listed.map((i) => i.id), [invite.id]);

    assert.equal(await admin.revokeInvite(invite.id), true);
    assert.equal(await admin.revokeInvite(invite.id), false, 'revoking twice is not a second change');
    assert.equal((await admin.listInvites())[0]?.revoked, true, 'a revoked invite is still listed until it lapses');

    // Minting a second one proves the first did not leave anything wedged.
    const second = await admin.createInvite({ uses: 3 });
    assert.equal(second.invite.usesLeft, 3);
    assert.notEqual(second.link, link);

    await admin.close();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('through a real child, a member can be revoked and is remembered', async () => {
  const base = await mkdtemp(join(tmpdir(), 'ws-remote-node-'));
  const folder = join(base, 'acme.workspace');
  const ADMIN_SEED = new Uint8Array(32).fill(34);
  const MEMBER = didFromSeed(new Uint8Array(32).fill(44));
  try {
    const admin = await createWorkspace({
      folder,
      name: 'Acme',
      storage: join(base, 'store'),
      rootSeed: ADMIN_SEED,
      identitySeed: ADMIN_SEED,
      bootstrap: [],
    });

    assert.deepEqual(await admin.revokedMembers(), []);
    // Only a grant can be revoked: one for a device never let in is refused.
    await assert.rejects(admin.revokeMember(MEMBER), /nothing to revoke/);
    await admin.invite(MEMBER);
    await admin.revokeMember(MEMBER);

    const revoked = await admin.revokedMembers();
    assert.deepEqual(revoked.map((r) => r.subject), [MEMBER]);
    assert.equal(typeof revoked[0]!.at, 'number');
    // The revocation itself does not cross: it is checked where the block is read.
    assert.equal('container' in revoked[0]!, false);

    // That a revoked device is actually REFUSED needs two devices and a real
    // network; yarn p2p:smoke:revocation proves it. This is the wire.
    await admin.close();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('through a real child, members are listed with how they got in and whether revoked', async () => {
  const base = await mkdtemp(join(tmpdir(), 'ws-remote-node-'));
  const folder = join(base, 'acme.workspace');
  const ADMIN_SEED = new Uint8Array(32).fill(35);
  // A real key: an envelope is sealed to it, which a made-up DID cannot be.
  const MEMBER = didFromSeed(new Uint8Array(32).fill(36));
  let admin: RemoteWorkspace | undefined;
  try {
    admin = await createWorkspace({
      folder,
      name: 'Acme',
      storage: join(base, 'store'),
      rootSeed: ADMIN_SEED,
      identitySeed: ADMIN_SEED,
      bootstrap: [],
    });

    assert.deepEqual(await admin.listMembers(), [], 'the admin device listed itself');
    await admin.invite(MEMBER);
    await admin.revokeMember(MEMBER);

    const [member, ...rest] = await admin.listMembers();
    assert.deepEqual(rest, []);
    assert.equal(member?.did, MEMBER);
    assert.deepEqual(member?.admission, { via: 'share' });
    assert.equal(typeof member?.revokedAt, 'number');
  } finally {
    // Here, so a failed assertion reports rather than leaving the child running.
    await admin?.close();
    await rm(base, { recursive: true, force: true });
  }
});

test('a handle that is told it can write says so, without reopening', async () => {
  // Writability is fixed today: the creating device writes and everyone else
  // reads. It stops being fixed the moment write access can be granted to a
  // running device (#512), and a handle that answered the value it had at open
  // would refuse edits the person has just been given.
  const base = await mkdtemp(join(tmpdir(), 'ws-remote-node-'));
  const folder = join(base, 'acme.workspace');
  try {
    const created = await createWorkspace({
      folder,
      name: 'Acme',
      storage: join(base, 'store'),
      rootSeed: ROOT_SEED,
      identitySeed: DEVICE_SEED,
      bootstrap: [],
    });
    assert.equal(created.writable, true);

    // What the child sends when a workspace's status changes. Delivered
    // through the transport the handle is listening on, as the child's own
    // events are.
    const deliver = (writable: boolean) => {
      (created as unknown as { handleMessage(msg: unknown): void }).handleMessage({
        event: 'status',
        handle: created.handle,
        peers: 0,
        announce: 'announced',
        writable,
      });
    };

    deliver(false);
    assert.equal(created.writable, false, 'a handle told it cannot write says so');
    deliver(true);
    assert.equal(created.writable, true, 'and back again, with no reopen');

    await created.close();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('told it can write in the same breath as it opens, before anything here could listen, a handle has heard', async () => {
  const listeners = new Set<(msg: unknown) => void>();
  const tell = (msg: unknown) => {
    for (const cb of [...listeners]) cb(msg);
  };
  const transport = {
    onMessage: (cb: (msg: unknown) => void) => (listeners.add(cb), () => void listeners.delete(cb)),
    onExit: () => () => {},
    close: async () => {},
    // The answer and what follows it, read from the child's output at once.
    send: (line: string) => {
      const { id } = JSON.parse(line) as { id: number };
      queueMicrotask(() => {
        tell({ event: 'status', handle: 'ws9', peers: 0, announce: 'announced', writable: false });
        tell({ id, ok: true, result: { handle: 'ws1', id: 'w', did: 'did:key:a', rootDid: 'did:key:b', isAdmin: false, writable: false, length: 0 } });
        tell({ event: 'status', handle: 'ws1', peers: 1, announce: 'announced', writable: true });
        tell({ event: 'change', handle: 'ws1', length: 3 });
      });
    },
  };
  const ws = await RemoteWorkspace.fromTransport(transport as never, { method: 'wsOpen', folder: '/w', identitySeedHex: '' } as never);
  assert.equal(ws.writable, true);
  assert.equal(ws.length, 3);
  assert.equal(listeners.size, 1, 'one listener left: the handle’s own');
});

test('through a real child, the creating device reopens as an admin and invites', async () => {
  const base = await mkdtemp(join(tmpdir(), 'ws-remote-admin-'));
  const folder = join(base, 'acme.workspace');
  const BOB_SEED = new Uint8Array(32).fill(13);
  try {
    const created = await createWorkspace({
      folder,
      name: 'Acme',
      storage: join(base, 'store'),
      rootSeed: ROOT_SEED,
      identitySeed: DEVICE_SEED,
      bootstrap: [],
    });
    await created.close();

    const admin = await openWorkspace({
      folder,
      storage: join(base, 'store'),
      identitySeed: DEVICE_SEED,
      rootSeed: ROOT_SEED,
      bootstrap: [],
    });
    assert.equal(admin.isAdmin, true);
    assert.equal(admin.writable, true, 'the creating store appends');
    await admin.invite(didFromSeed(BOB_SEED));
    await admin.close();

    const bob = await openWorkspace({
      folder,
      storage: join(base, 'bob-store'),
      identitySeed: BOB_SEED,
      bootstrap: [],
    });
    assert.equal(bob.isAdmin, false);
    assert.equal(bob.writable, false, 'an invited device reads');
    await bob.close();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('a child whose parent goes away flushes its workspace into the folder before exiting', async () => {
  const base = await mkdtemp(join(tmpdir(), 'ws-remote-quit-'));
  const folder = join(base, 'acme.workspace');
  try {
    // Driven through a transport this test owns, so it can do what quitting
    // does: close the pipe with the workspace still open, no wsClose sent.
    const transport = new NodeTransport({ scriptPath: new URL('../src/ipc/child-bin.ts', import.meta.url).pathname });
    const ws = await RemoteWorkspace.fromTransport(transport, {
      method: 'wsCreate',
      folder,
      name: 'Acme',
      storage: join(base, 'store'),
      rootSeedHex: Buffer.from(ROOT_SEED).toString('hex'),
      identitySeedHex: Buffer.from(DEVICE_SEED).toString('hex'),
      bootstrap: [],
    });
    // Written, and closed well inside the 2 s the workspace waits before it
    // copies a quiet log into the folder by itself.
    await ws.write(new TextEncoder().encode('written just before quitting'));
    await transport.close();

    // What is in the FOLDER: a fresh store, hydrated from it alone.
    const copy = await openWorkspace({ folder, storage: join(base, 'fresh-store'), identitySeed: DEVICE_SEED, bootstrap: [] });
    const contents = (await copy.entries()).map((e) => new TextDecoder().decode(e));
    await copy.close();
    assert.deepEqual(contents, ['written just before quitting']);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('workspaces that share a child are in one process, which runs until the last is closed', async () => {
  const base = await mkdtemp(join(tmpdir(), 'ws-remote-node-'));
  const children = () =>
    execFileSync('ps', ['-A', '-o', 'ppid=,args='], { encoding: 'utf8' })
      .split('\n')
      .filter((line) => Number.parseInt(line, 10) === process.pid && line.includes('child-bin')).length;
  const make = (name: string, n: number) =>
    createWorkspace({
      folder: join(base, name),
      name,
      storage: join(base, `${name}-store`),
      rootSeed: new Uint8Array(32).fill(n),
      identitySeed: DEVICE_SEED,
      bootstrap: [],
      shareChild: true,
    });
  const before = children();
  try {
    const [one, two] = await Promise.all([make('one', 41), make('two', 42)]);
    assert.equal(children() - before, 1);
    assert.notEqual(one.id, two.id);

    await one.close();
    await two.write(new TextEncoder().encode('still here'));
    assert.equal(two.length > 0, true);

    // One that fails to open leaves the others' child running too.
    await assert.rejects(
      openWorkspace({ folder: join(base, 'nothing'), storage: join(base, 's'), identitySeed: DEVICE_SEED, bootstrap: [], shareChild: true }),
    );
    await two.status();

    await two.close();
    assert.equal(children() - before, 0);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('when the child ends, every workspace in it says so, a waiting call fails, and each opens again', async () => {
  const base = await mkdtemp(join(tmpdir(), 'ws-remote-node-'));
  const child = () =>
    execFileSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' })
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter(([, parent, ...args]) => Number(parent) === process.pid && args.some((a) => a.includes('child-bin')))
      .map(([pid]) => Number(pid));
  const at = (name: string) => ({ folder: join(base, name), storage: join(base, `${name}-store`), identitySeed: DEVICE_SEED, bootstrap: [], shareChild: true });
  try {
    const one = await createWorkspace({ ...at('one') });
    const two = await createWorkspace({ ...at('two') });
    const said: string[] = [];
    const both = new Promise<void>((resolve) => {
      const hear = (name: string) => () => {
        said.push(name);
        if (said.length === 2) resolve();
      };
      one.onEnded(hear('one'));
      two.onEnded(hear('two'));
    });
    const [pid] = child();
    process.kill(pid!, 'SIGKILL');
    await assert.rejects(one.status(), { message: CHILD_ENDED });
    await both;
    assert.deepEqual(said.sort(), ['one', 'two']);
    await assert.rejects(two.status(), { message: CHILD_ENDED });
    await Promise.all([one.close(), two.close()]);

    const [again, other] = await Promise.all([openWorkspace(at('one')), openWorkspace(at('two'))]);
    assert.equal(again.id, one.id);
    assert.equal(other.id, two.id);
    let wrongly = false;
    again.onEnded(() => (wrongly = true));
    await Promise.all([again.close(), other.close()]);
    assert.equal(wrongly, false, 'a close is not an end');
    assert.deepEqual(child(), []);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
