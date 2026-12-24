// A link to files has a key of its own, sealed to those who may serve it: who may view the path for a view
// link, who may edit it for an edit link (docs/network/live-share.md).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import type { CreateRuntimeOptions } from '@workspace.sh/p2p-runtime';
import { didFromSeed, keyPairFromSeed } from '@workspace.sh/p2p-runtime';

import { recordShare, systemRecords } from '../src/base.ts';
import { Workspace } from '../src/index.ts';
import { formMeetOf } from '../src/share/link.ts';

const require = createRequire(import.meta.url);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: dir });

async function until(what: string, check: () => Promise<boolean>, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('a view link’s key goes to whoever may view, an edit link’s to editors, and each says who has lost that', { timeout: 240_000 }, async (t) => {
  const testnet = await require('hyperdht/testnet.js')(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-link-key-'));
  const bootstrap = testnet.bootstrap;
  const closers: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const c of closers.reverse()) await c().catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const { decodeInvite } = await import('@workspace.sh/portable-bootstrap');
  const secretOf = (link: string) => decodeInvite(link.slice(link.indexOf('#invite=') + '#invite='.length));

  const owner = await Workspace.create({ createRuntime: runtimeIn(join(base, 'o-store')), folder: join(base, 'o'), rootSeed: new Uint8Array(32).fill(81), bootstrap });
  closers.push(() => owner.close());
  const join_ = async (name: string, fill: number, role: 'viewer' | 'editor' | 'manager') => {
    const ws = await Workspace.askToJoin({ createRuntime: runtimeIn(join(base, `${name}-store`)), link: `workspace://v1/${owner.id}`, folder: join(base, name), identitySeed: new Uint8Array(32).fill(fill), name, invite: secretOf((await owner.createInvite({ role })).link), bootstrap, timeoutMs: 60_000 });
    closers.push(() => ws.close());
    return ws;
  };
  const viewer = await join_('viewer', 82, 'viewer');
  const editor = await join_('editor', 83, 'editor');
  const manager = await join_('manager', 84, 'manager');

  const record = async (id: string, access: 'view' | 'edit', seed: Uint8Array) => {
    await owner.recordShare({ id, scope: { kind: 'file', path: 'plan.md' }, access, expiresAt: null, guest: didFromSeed(new Uint8Array(32).fill(90)), updatedAt: 1, meet: hex(formMeetOf(keyPairFromSeed(seed).publicKey)), grant: 'AAAA', host: hex(seed) });
  };
  const VIEW = new Uint8Array(32).fill(85);
  const EDIT = new Uint8Array(32).fill(86);
  await record('v', 'view', VIEW);
  await record('e', 'edit', EDIT);
  const linkOn = async (ws: Workspace, id: string) => (await ws.linkShares()).find((l) => l.id === id);

  await until('the viewer to hold the view link’s key', async () => (await linkOn(viewer, 'v'))?.host === hex(VIEW));
  await until('the editor to hold both', async () => (await linkOn(editor, 'v'))?.host === hex(VIEW) && (await linkOn(editor, 'e'))?.host === hex(EDIT));
  assert.equal((await linkOn(viewer, 'e'))?.host, undefined, 'a Viewer is never given an edit link’s key');
  assert.equal((await linkOn(owner, 'v'))?.formerHolders, undefined);

  // Made a Viewer: the edit link is exposed to them, the view link is not.
  await owner.setMemberRole(editor.did, 'viewer');
  assert.deepEqual((await linkOn(owner, 'e'))?.formerHolders, [editor.did]);
  assert.equal((await linkOn(owner, 'v'))?.formerHolders, undefined);

  // Removed: both are.
  await owner.revokeMember(editor.did);
  assert.deepEqual((await linkOn(owner, 'v'))?.formerHolders, [editor.did]);
  assert.deepEqual((await linkOn(owner, 'e'))?.formerHolders, [editor.did]);

  await until('the manager to hold the view link', async () => (await linkOn(manager, 'v')) !== undefined);
  await manager.recordUnshare('v', []);
  await until('the owner to see it off', async () => (await linkOn(owner, 'v')) === undefined);
  assert.deepEqual((await owner.linksTurnedOff()).map((l) => l.id), ['v'], 'and to tell the relay');
});

test('a record that doesn’t read as a link is no link, and the log goes on', { timeout: 240_000 }, async (t) => {
  const testnet = await require('hyperdht/testnet.js')(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-link-key-'));
  const bootstrap = testnet.bootstrap;
  const closers: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const c of closers.reverse()) await c().catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const { decodeInvite } = await import('@workspace.sh/portable-bootstrap');
  const secretOf = (link: string) => decodeInvite(link.slice(link.indexOf('#invite=') + '#invite='.length));
  const owner = await Workspace.create({ createRuntime: runtimeIn(join(base, 'o-store')), folder: join(base, 'o'), rootSeed: new Uint8Array(32).fill(81), bootstrap });
  closers.push(() => owner.close());
  // Admitted to one file: not to what a link also covers.
  const one = await Workspace.askToJoin({ createRuntime: runtimeIn(join(base, 'p-store')), link: `workspace://v1/${owner.id}`, folder: join(base, 'p'), identitySeed: new Uint8Array(32).fill(87), name: 'p', invite: secretOf((await owner.createInvite({ role: 'editor', path: 'Shared/' })).link), bootstrap, timeoutMs: 60_000 });
  closers.push(() => one.close());

  const o = owner as any;
  const signer = await o.asDevice();
  const meetOf = (seed: Uint8Array) => hex(formMeetOf(keyPairFromSeed(seed).publicKey));
  const raw = (id: string, path: string, seed: Uint8Array, over: Record<string, unknown> = {}) =>
    recordShare(o.base, signer, o.rootDid, { id, scope: { kind: 'file', path }, access: 'view', expiresAt: null, guest: didFromSeed(new Uint8Array(32).fill(90)), updatedAt: 1, meet: meetOf(seed), grant: 'AAAA', hostDid: didFromSeed(seed), hostBoxes: [{ to: owner.did, box: 'AAAA' }], ...over } as never);
  await raw('badkey', 'plan.md', new Uint8Array(32).fill(1), { hostDid: 'did:key:z0' });
  await raw('climbs', 'Shared/../plan.md', new Uint8Array(32).fill(2));

  const key = new Uint8Array(32).fill(3);
  await owner.recordShare({ id: 'both', scope: { kind: 'file', path: 'Shared/a.md', also: ['Private/x.png'] }, access: 'view', expiresAt: null, guest: didFromSeed(new Uint8Array(32).fill(90)), updatedAt: 2, meet: meetOf(key), grant: 'AAAA', host: hex(key) });
  assert.deepEqual((await owner.linkShares()).map((l) => l.id), ['both'], 'the log goes on, and neither bad record is a link');

  await until('the path member to see the link', async () => (await one.linkShares()).some((l) => l.id === 'both'));
  await new Promise((r) => setTimeout(r, 2_000));
  assert.equal((await one.linkShares()).find((l) => l.id === 'both')?.host, undefined, 'not given the key: it may not see all the link covers');

  // What a link to files covers is what it was made with.
  await recordShare(o.base, signer, o.rootDid, { ...(await systemRecords(o.base)).find((r: any) => r.t === 'share' && r.id === 'both'), scope: { kind: 'file', path: 'Shared/other.md' }, updatedAt: 3 } as never);
  assert.equal((await owner.linkShares())[0]?.path, 'Shared/a.md');
});
