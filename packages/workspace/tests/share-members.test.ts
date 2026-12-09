// A link stays up while any member who holds the files is online
// (workspace#1088, workspace-protocol#135). Device A makes the link and goes
// offline; device B, a member of the same workspace, serves it: the guest's
// grant is checked against the workspace's root, as any member can, and the
// files come from B's own copy.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import type { CreateRuntimeOptions } from '@workspace.sh/p2p-runtime';
import { sharingHost } from '../src/ipc/share-host.ts';
import { startRelayServer } from '../../relay/src/node.ts';
import { WorkspaceChild, type StartSharing } from '../src/ipc/child.ts';
import { Workspace } from '../src/index.ts';
import { connect } from '../src/share/guest.ts';

const require = createRequire(import.meta.url);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const ROOT_SEED = new Uint8Array(32).fill(91);
const A_SEED = new Uint8Array(32).fill(92);
const B_SEED = new Uint8Array(32).fill(93);
const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: dir });
const until = async (what: string, check: () => boolean | Promise<boolean>, ms = 60_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
};

/** A device's app process: a WorkspaceChild that can share, and saves guests' writes to the folder. */
function device(bootstrap: unknown, relay: string) {
  // The apps' own sharing host, so what the test proves is what the apps run.
  const startSharing: StartSharing = sharingHost({ watch: false });
  const replies = new Map<number, { ok: boolean; result?: any; error?: { message: string } }>();
  let id = 0;
  const child: WorkspaceChild = new WorkspaceChild((line) => {
    for (const l of line.split('\n').filter(Boolean)) {
      const m = JSON.parse(l);
      if (typeof m.id === 'number') replies.set(m.id, m);
      else if (m.event === 'shareSave') {
        void writeFile(m.path, Buffer.from(m.bytesHex, 'hex')).then(() =>
          child.feed(JSON.stringify({ id: ++id, params: { method: 'wsShareSaved', saveId: m.saveId } }) + '\n'),
        );
      }
    }
  }, { bootstrap: bootstrap as never, relays: [relay], startSharing });
  const call = async (params: object) => {
    const n = ++id;
    await child.feed(JSON.stringify({ id: n, params }) + '\n');
    return replies.get(n)!;
  };
  return { child, call };
}

test('a link made on one device is served by another member once that device is offline', { timeout: 180_000 }, async (t) => {
  const testnet = await require('hyperdht/testnet.js')(4);
  const bootstrap = testnet.bootstrap;
  const relay = await startRelayServer({ limits: { waitMs: 10_000 }, maxPerAddress: 1000 });
  const base = await mkdtemp(join(tmpdir(), 'ws-share-members-'));
  const closers: Array<() => Promise<unknown>> = [];
  t.after(async () => {
    for (const c of closers.reverse()) await c().catch(() => {});
    await relay.close();
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const { decodeInvite } = await import('@workspace.sh/portable-bootstrap');
  const secretOf = (link: string) => decodeInvite(link.slice(link.indexOf('#invite=') + '#invite='.length));

  // A makes the workspace; B joins it from an invite.
  const aFolder = join(base, 'A'), bFolder = join(base, 'B');
  const a = await Workspace.create({ createRuntime: runtimeIn(join(base, 'a-store')), folder: aFolder, rootSeed: ROOT_SEED, identitySeed: A_SEED, bootstrap });
  const b = await Workspace.askToJoin({
    createRuntime: runtimeIn(join(base, 'b-store')),
    link: `workspace://v1/${a.id}`,
    folder: bFolder,
    identitySeed: B_SEED,
    name: 'B',
    invite: secretOf((await a.createInvite()).link),
    bootstrap,
    timeoutMs: 60_000,
  });
  await b.close();
  await a.close();
  // The document, in each member's folder, as the apps keep it in step.
  await writeFile(join(aFolder, 'Plan.md'), 'the plan');
  await writeFile(join(bFolder, 'Plan.md'), 'the plan');

  // Both devices' apps open it; A makes the link.
  const A = device(bootstrap, relay.url);
  const B = device(bootstrap, relay.url);
  closers.push(() => B.child.closeAll());
  const aOpen = await A.call({ method: 'wsOpen', folder: aFolder, storage: join(base, 'a-store'), identitySeedHex: hex(A_SEED), rootSeedHex: hex(ROOT_SEED), bootstrap });
  assert.equal(aOpen.ok, true, aOpen.error?.message);
  const bOpen = await B.call({ method: 'wsOpen', folder: bFolder, storage: join(base, 'b-store'), identitySeedHex: hex(B_SEED), bootstrap });
  assert.equal(bOpen.ok, true, bOpen.error?.message);
  const shared = await A.call({ method: 'wsShare', handle: aOpen.result.handle, folder: aFolder, identitySeedHex: hex(A_SEED), path: join(aFolder, 'Plan.md'), access: 'edit', expiresAt: null });
  assert.equal(shared.ok, true, shared.error?.message);

  // B learns of the link from the workspace's record.
  await until('B to see the link on record', async () => {
    const r = await B.call({ method: 'wsLinkShares', handle: bOpen.result.handle });
    return Array.isArray(r.result) && r.result.some((l: { id: string; meet?: string }) => l.id === shared.result.id && typeof l.meet === 'string');
  });
  // The device that made the link can send it again, the same link, from the record; another member can't.
  const sendable = async (dev: typeof A, handle: string) =>
    ((await dev.call({ method: 'wsLinkShares', handle })).result as Array<{ id: string; sendable: boolean }>).find((l) => l.id === shared.result.id)?.sendable;
  assert.equal(await sendable(A, aOpen.result.handle), true, 'A made it');
  const madeHere = async (dev: typeof A, handle: string) =>
    ((await dev.call({ method: 'wsLinkShares', handle })).result as Array<{ id: string; madeHere: boolean }>).find((l) => l.id === shared.result.id)?.madeHere;
  assert.equal(await madeHere(A, aOpen.result.handle), true);
  assert.equal(await madeHere(B, bOpen.result.handle), false);
  assert.equal(await sendable(B, bOpen.result.handle), false, 'B did not');
  const again = await A.call({ method: 'wsShareLink', handle: aOpen.result.handle, id: shared.result.id });
  assert.equal(again.ok, true, again.error?.message);
  assert.equal(again.result.fragment, shared.result.fragment, 'the same link as before');
  // The same through a second open of A's workspace, as a second screen opens it.
  const aAgain = await A.call({ method: 'wsOpen', folder: aFolder, storage: join(base, 'a-store'), identitySeedHex: hex(A_SEED), rootSeedHex: hex(ROOT_SEED), bootstrap });
  assert.equal(aAgain.ok, true, aAgain.error?.message);
  assert.notEqual(aAgain.result.handle, aOpen.result.handle);
  assert.equal(await sendable(A, aAgain.result.handle), true, 'A made it, through its second handle');
  assert.equal((await A.call({ method: 'wsShareLink', handle: aAgain.result.handle, id: shared.result.id })).result.fragment, shared.result.fragment);
  const notB = await B.call({ method: 'wsShareLink', handle: bOpen.result.handle, id: shared.result.id });
  assert.equal(notB.result.fragment, null, 'B cannot make the guest key');

  // Long enough for B's next look at the record (every 15 s) to start serving it.
  await new Promise((r) => setTimeout(r, 17_000));

  // A goes offline altogether.
  await A.child.closeAll();

  // The guest opens the link: B serves it.
  const guest = await connect(shared.result.fragment, { timeoutMs: 30_000, reconnectMs: 5_000 });
  closers.push(async () => guest.close());
  assert.equal(await guest.fs.readText('Plan.md'), 'the plan', 'read from B, with A gone');
  let online = 0;
  guest.onOnline((n) => (online = n));
  await until('the guest to hear how many devices are online', () => online >= 1, 15_000);
  await guest.fs.writeText('Plan.md', 'the plan, edited by the guest');
  await until('the guest’s edit to be saved on B', async () => (await import('node:fs/promises')).readFile(join(bFolder, 'Plan.md'), 'utf8').then((t) => t === 'the plan, edited by the guest'));
});
