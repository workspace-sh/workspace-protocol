// Form links as the apps run them: two members' devices, each an app talking
// to its child, one link, and visitors who hold nothing else
// (docs/network/live-share.md, "Forms").

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import { didFromSeed, type CreateRuntimeOptions } from '@workspace.sh/p2p-runtime';
import { startRelayServer } from '../../relay/src/node.ts';
import { Workspace } from '../src/index.ts';
import { RemoteWorkspace } from '../src/ipc/remote-base.ts';
import { InProcessTransport } from '../src/ipc/remote.in-process.ts';
import { sharingHost } from '../src/ipc/share-host.ts';
import { newAnswer, openForm, type FormUnavailable } from '../src/share/form.ts';
import type { FormHost } from '../src/share/form-wire.ts';

const require = createRequire(import.meta.url);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const seed = (n: number) => new Uint8Array(32).fill(n);
const ROOT = seed(81);
const A = seed(82);
const B = seed(83);
const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: dir });
const until = async (what: string, check: () => boolean | Promise<boolean>, ms = 60_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
};
const fails = (reason: string) => (e: unknown) => {
  assert.equal((e as FormUnavailable).reason, reason, String(e));
  return true;
};

test('a form link, made by one member, answered through another, moved, and turned off', { timeout: 240_000 }, async (t) => {
  const testnet = await require('hyperdht/testnet.js')(4);
  const bootstrap = testnet.bootstrap;
  const relay = await startRelayServer({ limits: { waitMs: 10_000 }, maxPerAddress: 1000 });
  const base = await mkdtemp(join(tmpdir(), 'ws-share-form-'));
  const transports = new Set<InProcessTransport>();
  t.after(async () => {
    for (const x of transports) await x.close().catch(() => {});
    await relay.close();
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const { decodeInvite } = await import('@workspace.sh/portable-bootstrap');
  const aFolder = join(base, 'A');
  const bFolder = join(base, 'B');
  const made = await Workspace.create({ createRuntime: runtimeIn(join(base, 'a-store')), folder: aFolder, rootSeed: ROOT, identitySeed: A, bootstrap });
  const invite = (await made.createInvite()).link;
  const joined = await Workspace.askToJoin({
    createRuntime: runtimeIn(join(base, 'b-store')),
    link: `workspace://v1/${made.id}`,
    folder: bFolder,
    identitySeed: B,
    name: 'B',
    invite: decodeInvite(invite.slice(invite.indexOf('#invite=') + '#invite='.length)),
    bootstrap,
    timeoutMs: 60_000,
  });
  await joined.close();
  await made.close();

  const open = async (folder: string, store: string, identity: Uint8Array, root?: Uint8Array) => {
    const transport = new InProcessTransport({ bootstrap, relays: [relay.url], startSharing: sharingHost({ watch: false }) } as never);
    transports.add(transport);
    const ws = await RemoteWorkspace.fromTransport(transport, {
      method: 'wsOpen',
      folder,
      storage: join(base, store),
      identitySeedHex: hex(identity),
      ...(root ? { rootSeedHex: hex(root) } : {}),
      bootstrap,
    });
    return { ws, transport, opened: { folder, identitySeedHex: hex(identity) } };
  };
  /** The table, as two devices that sync would both have it: an answer is a row named by its entry. */
  const rows = new Map<string, { text: string; by: string; on: string }>();
  const app = (name: string) => {
    const sending = new Set<string>();
    const asked: string[] = [];
    const host: FormHost = {
      async form(path, view) {
        asked.push(`form ${path} ${view}`);
        return new TextEncoder().encode('{"q":1}');
      },
      async add(path, view, entry) {
        asked.push(`add ${path} ${view}`);
        const there = rows.get(entry.id);
        if (there) return there.by === entry.by ? 'already' : 'invalid';
        rows.set(entry.id, { text: new TextDecoder().decode(entry.bytes), by: entry.by, on: name });
        return 'added';
      },
      own: async (entry) => sending.has(entry),
    };
    return { asked, host, sending };
  };

  let a = await open(aFolder, 'a-store', A, ROOT);
  const b = await open(bFolder, 'b-store', B);
  const link = await a.ws.shareForm({ ...a.opened, path: join(aFolder, 'Intake.table'), view: 'view-1', expiresAt: null });
  await assert.rejects(a.ws.shareForm({ ...a.opened, path: join(bFolder, 'Intake.table'), view: 'view-1', expiresAt: null }), /is not in/);

  // No app answers for forms yet, so nobody serves it.
  await assert.rejects(openForm(link.fragment, { timeoutMs: 1_500 }), fails('offline'));
  const appA = app('A');
  const stopA = await a.ws.answerForms(a.opened, appA.host);
  const form = await openForm(link.fragment, { timeoutMs: 20_000 });
  assert.equal(new TextDecoder().decode(form.questions), '{"q":1}');
  const first = newAnswer();
  await form.add(new TextEncoder().encode('one'), { seed: first.seed });
  assert.deepEqual(rows.get(first.entry), { text: 'one', by: didFromSeed(first.seed), on: 'A' });
  assert.deepEqual(appA.asked, [`form ${join(aFolder, 'Intake.table')} view-1`, `add ${join(aFolder, 'Intake.table')} view-1`]);
  // A member answers through its own device's child, the way a web page does (Anonymous Answers): the row
  // carries a visitor's key of its own, never the member's DID, its device's key, or its name.
  const viaB = await RemoteWorkspace.formLink(b.transport, { op: 'open', link: link.fragment, timeoutMs: 20_000 });
  assert.ok(viaB.ok);
  assert.equal(Buffer.from(viaB.questionsHex!, 'hex').toString(), '{"q":1}');
  const keyed = async () => {
    const made = await RemoteWorkspace.formLink(b.transport, { op: 'new' });
    assert.ok(made.ok && made.seedHex && made.entry);
    return { seedHex: made.seedHex, entry: made.entry };
  };
  const mine = await keyed();
  const memberSent = await RemoteWorkspace.formLink(b.transport, { op: 'add', link: link.fragment, answerHex: hex(new TextEncoder().encode('from a member')), seedHex: mine.seedHex, timeoutMs: 20_000 });
  assert.ok(memberSent.ok && memberSent.entry === mine.entry);
  const memberRow = rows.get(memberSent.entry!)!;
  assert.equal(memberRow.text, 'from a member');
  const bDid = b.ws.did;
  const { didFromPublicKey, keyPairFromSeed } = await import('@workspace.sh/p2p-runtime/did');
  const bDevice = didFromPublicKey(keyPairFromSeed(B).publicKey);
  assert.notEqual(memberRow.by, bDid, 'not the member');
  assert.notEqual(memberRow.by, bDevice, 'not the device');
  assert.notEqual(memberRow.by, didFromSeed(first.seed), 'not another visitor either');
  assert.ok(!memberRow.text.includes('B'), 'no name in the answer');
  // Sent again with the same key: the same visitor, so it's taken once.
  const sentAgain = await RemoteWorkspace.formLink(b.transport, { op: 'add', link: link.fragment, answerHex: hex(new TextEncoder().encode('from a member')), seedHex: mine.seedHex, timeoutMs: 20_000 });
  assert.deepEqual(sentAgain, { ok: true, entry: memberSent.entry });
  // A second answer from the same member is a different visitor: the two can't be told to be one sender's.
  const secondSent = await RemoteWorkspace.formLink(b.transport, { op: 'add', link: link.fragment, answerHex: hex(new TextEncoder().encode('again')), seedHex: (await keyed()).seedHex, timeoutMs: 20_000 });
  assert.ok(secondSent.ok);
  assert.notEqual(rows.get(secondSent.entry!)!.by, memberRow.by);
  const bad = await RemoteWorkspace.formLink(b.transport, { op: 'open', link: 'not a link', timeoutMs: 2_000 });
  assert.deepEqual([bad.ok, !bad.ok && bad.reason], [false, 'unreadable']);
  for (const id of [memberSent.entry!, secondSent.entry!]) rows.delete(id);

  // Listed and sent again like any other link; another member lists it and can't send it.
  const listed = async (d: typeof a) => (await d.ws.linkShares()).find((l) => l.id === link.id);
  const onA = await listed(a);
  assert.deepEqual([onA?.access, onA?.path, onA?.view, onA?.madeHere, onA?.sendable], ['form', 'Intake.table', 'view-1', true, true]);
  assert.equal('grant' in onA!, false);
  assert.equal(await a.ws.shareLinkAgain(link.id), link.fragment);
  await until('B to have the link on record', async () => (await listed(b)) !== undefined);
  assert.deepEqual([(await listed(b))?.madeHere, (await listed(b))?.sendable, await b.ws.shareLinkAgain(link.id)], [false, false, null]);

  // B renames the table: A's device follows it, from the record.
  const appB = app('B');
  await b.ws.answerForms(b.opened, appB.host);
  await b.ws.shareMoved(join(bFolder, 'Intake.table'), join(bFolder, 'Old', 'Intake 2026.table'));
  await until('A to hear where the table went', async () => (await listed(a))?.path === 'Old/Intake 2026.table');
  assert.equal((await listed(a))?.madeHere, true, 'still A’s link');

  // A goes offline: the same link, and the same visitor, through B.
  await stopA();
  await a.transport.close();
  transports.delete(a.transport);
  const again = await form.add(new TextEncoder().encode('one'), { seed: first.seed, timeoutMs: 30_000 });
  assert.equal(again.entry, first.entry);
  assert.equal(rows.size, 1, 'B has the entry already');
  const second = await form.add(new TextEncoder().encode('two'), { timeoutMs: 30_000 });
  assert.equal(rows.get(second.entry)?.on, 'B');
  assert.deepEqual(new Set(appB.asked), new Set([`add ${join(bFolder, 'Old/Intake 2026.table')} view-1`]));
  // B's own answer, with only B there: its app is asked, and it isn't taken.
  const itself = await keyed();
  appB.sending.add(itself.entry);
  const byB = await RemoteWorkspace.formLink(b.transport, { op: 'add', link: link.fragment, answerHex: hex(new TextEncoder().encode('mine')), seedHex: itself.seedHex, timeoutMs: 5_000 });
  assert.deepEqual([byB.ok, !byB.ok && byB.reason], [false, 'own']);
  assert.equal(rows.has(itself.entry), false);

  // B can't turn off what A made. A can, after starting again.
  await assert.rejects(b.ws.revokeShare(link.id), /only whoever made this link/);
  assert.ok(await listed(b));
  a = await open(aFolder, 'a-store', A, ROOT);
  await a.ws.revokeShare(link.id);
  assert.equal(await listed(a), undefined);
  await until('B to hear that it is off', async () => (await listed(b)) === undefined);
  await assert.rejects(form.add(new TextEncoder().encode('three'), { timeoutMs: 20_000 }), fails('revoked'));
  await assert.rejects(openForm(link.fragment, { timeoutMs: 20_000 }), fails('revoked'));
  assert.equal(rows.size, 2);
});
