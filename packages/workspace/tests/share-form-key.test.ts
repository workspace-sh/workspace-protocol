// A form link's host key reaches the devices that may edit its table, and no others: a Viewer sees the link is
// there and can't answer it; an editor who joins after it was made is given the key.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import type { CreateRuntimeOptions } from '@workspace.sh/p2p-runtime';
import { didFromSeed, keyPairFromSeed } from '@workspace.sh/p2p-runtime';
import { principalFromSeed } from '@workspace.sh/ucan-boundary';

import { recordShare, systemRecords } from '../src/base.ts';
import { Workspace } from '../src/index.ts';
import { issueFormGrant } from '../src/share/form-grant.ts';
import { formMeetOf } from '../src/share/link.ts';

const require = createRequire(import.meta.url);
const ROOT = new Uint8Array(32).fill(91);
const VIEWER = new Uint8Array(32).fill(92);
const EDITOR = new Uint8Array(32).fill(93);
const HOST = new Uint8Array(32).fill(94);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: dir });

async function until(what: string, check: () => Promise<boolean>, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('only devices that may edit hold a form link’s key, later editors included', { timeout: 240_000 }, async (t) => {
  const testnet = await require('hyperdht/testnet.js')(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-form-key-'));
  const bootstrap = testnet.bootstrap;
  const closers: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const c of closers.reverse()) await c().catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const { decodeInvite } = await import('@workspace.sh/portable-bootstrap');
  const secretOf = (link: string) => decodeInvite(link.slice(link.indexOf('#invite=') + '#invite='.length));

  const owner = await Workspace.create({ createRuntime: runtimeIn(join(base, 'o-store')), folder: join(base, 'o'), rootSeed: ROOT, bootstrap });
  closers.push(() => owner.close());
  const join_ = async (name: string, seed: Uint8Array, role: 'viewer' | 'editor') => {
    const ws = await Workspace.askToJoin({ createRuntime: runtimeIn(join(base, `${name}-store`)), link: `workspace://v1/${owner.id}`, folder: join(base, name), identitySeed: seed, name, invite: secretOf((await owner.createInvite({ role })).link), bootstrap, timeoutMs: 60_000 });
    closers.push(() => ws.close());
    return ws;
  };
  const viewer = await join_('viewer', VIEWER, 'viewer');

  const guest = didFromSeed(new Uint8Array(32).fill(95));
  const root = await principalFromSeed(ROOT);
  const grant = await issueFormGrant({ member: root, rootDid: root.did(), host: await principalFromSeed(HOST), guest, share: 'f1', expiresAt: null });
  await owner.recordShare({ id: 'f1', scope: { kind: 'file', path: 'Intake.table', view: 'v1' }, access: 'form', expiresAt: null, guest, updatedAt: 1, meet: hex(formMeetOf(keyPairFromSeed(HOST).publicKey)), grant: Buffer.from(grant).toString('base64'), host: hex(HOST) });
  const keyOn = async (ws: Workspace) => (await ws.linkShares()).find((l) => l.id === 'f1');
  assert.equal((await keyOn(owner))?.host, hex(HOST));

  await until('the viewer to see the link', async () => (await keyOn(viewer)) !== undefined);
  assert.equal((await keyOn(viewer))?.host, undefined);
  assert.deepEqual(await viewer.formsTurnedOff(), []);

  // Joins after the link was made, and so is in no box yet.
  const editor = await join_('editor', EDITOR, 'editor');
  await until('the later editor to be given the key', async () => (await keyOn(editor))?.host === hex(HOST));
  assert.equal((await keyOn(viewer))?.host, undefined, 'still not the viewer');
  assert.ok(didFromSeed(VIEWER) !== didFromSeed(EDITOR));
});

test('an editor of another folder can’t copy a form link, move it to its own table, or get its key', { timeout: 240_000 }, async (t) => {
  const testnet = await require('hyperdht/testnet.js')(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-form-key-'));
  const bootstrap = testnet.bootstrap;
  const closers: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const c of closers.reverse()) await c().catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const { decodeInvite } = await import('@workspace.sh/portable-bootstrap');
  const secretOf = (link: string) => decodeInvite(link.slice(link.indexOf('#invite=') + '#invite='.length));
  const owner = await Workspace.create({ createRuntime: runtimeIn(join(base, 'o-store')), folder: join(base, 'o'), rootSeed: ROOT, bootstrap });
  closers.push(() => owner.close());
  const other = await Workspace.askToJoin({ createRuntime: runtimeIn(join(base, 'b-store')), link: `workspace://v1/${owner.id}`, folder: join(base, 'b'), identitySeed: EDITOR, name: 'b', invite: secretOf((await owner.createInvite({ role: 'editor', path: 'B/' })).link), bootstrap, timeoutMs: 60_000 });
  closers.push(() => other.close());

  const guest = didFromSeed(new Uint8Array(32).fill(95));
  const root = await principalFromSeed(ROOT);
  const grant = await issueFormGrant({ member: root, rootDid: root.did(), host: await principalFromSeed(HOST), guest, share: 'f1', expiresAt: null });
  await owner.recordShare({ id: 'f1', scope: { kind: 'file', path: 'Intake.table', view: 'v1' }, access: 'form', expiresAt: null, guest, updatedAt: 1, meet: hex(formMeetOf(keyPairFromSeed(HOST).publicKey)), grant: Buffer.from(grant).toString('base64'), host: hex(HOST) });
  const linkOn = async (ws: Workspace, id = 'f1') => (await ws.linkShares()).find((l) => l.id === id);
  await until('the other editor to see the link', async () => (await linkOn(other)) !== undefined);

  const b = other as any;
  await b.base.update();
  const f1 = (await systemRecords(b.base)).find((r: any) => r.t === 'share' && r.id === 'f1') as any;
  const { t: _t, madeBy: _m, cid: _c, ...fields } = f1;
  await recordShare(b.base, await b.asDevice(), b.rootDid, { ...fields, id: 'copy', scope: { ...fields.scope, path: 'B/x.table' }, expiresAt: 1, updatedAt: 2 });
  await recordShare(b.base, await b.asDevice(), b.rootDid, { ...fields, scope: { ...fields.scope, path: 'B/x.table' }, updatedAt: 3 });
  // Something of its own that the Owner does take, so the two above have certainly arrived before it.
  await recordShare(b.base, await b.asDevice(), b.rootDid, { id: 'mine', scope: { kind: 'file', path: 'B/note.md' }, access: 'view', expiresAt: null, guest, updatedAt: 4 });
  await until('the Owner to have it all', async () => (await linkOn(owner, 'mine')) !== undefined);
  assert.equal(await linkOn(owner, 'copy'), undefined);
  assert.deepEqual(await owner.formsTurnedOff(), []);
  assert.equal((await linkOn(owner))?.path, 'Intake.table');
  await new Promise((r) => setTimeout(r, 2_000));
  assert.equal((await linkOn(other))?.host, undefined);
});
