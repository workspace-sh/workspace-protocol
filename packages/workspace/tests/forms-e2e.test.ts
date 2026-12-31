// Forms inside a workspace over a real network (src/forms.ts;
// workspace-protocol#166): the Owner publishes a table's form, two members
// who can't read the table each send an entry, neither can open the other's,
// and the Owner opens both. The members were admitted to another folder
// alone, so they hold no key that covers the table.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import type { CreateRuntimeOptions } from '@workspace.sh/p2p-runtime';
import { Workspace } from '../src/index.ts';

const require = createRequire(import.meta.url);
const ROOT_SEED = new Uint8Array(32).fill(71);
const BOB_SEED = new Uint8Array(32).fill(72);
const CLEO_SEED = new Uint8Array(32).fill(73);
const TABLE = 'Sign-ups.table';

const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: dir });

async function until(what: string, check: () => boolean | Promise<boolean>, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

const entryFrom = (id: string, name: string) => ({ id, form: 'signup', at: new Date().toISOString(), 'schema-version': 1, values: { name }, consent: true });

test('members who can’t read a table send to its form, each entry opened by the Owner alone', { timeout: 300_000 }, async (t) => {
  const createTestnet = require('hyperdht/testnet.js');
  const testnet = await createTestnet(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-forms-'));
  const bootstrap = testnet.bootstrap;
  const closers: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const c of closers) await c().catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const { decodeInvite } = await import('@workspace.sh/portable-bootstrap');
  const secretOf = (link: string) => decodeInvite(link.slice(link.indexOf('#invite=') + '#invite='.length));

  const owner = await Workspace.create({ createRuntime: runtimeIn(join(base, 'owner-store')), folder: join(base, 'owner'), rootSeed: ROOT_SEED, bootstrap });
  closers.push(() => owner.close());
  await owner.write(new TextEncoder().encode('{"v":"the table"}'), { paths: [TABLE] });

  const join_ = async (name: string, seed: Uint8Array) => {
    const ws = await Workspace.askToJoin({
      createRuntime: runtimeIn(join(base, `${name}-store`)),
      link: `workspace://v1/${owner.id}`,
      folder: join(base, name),
      identitySeed: seed,
      name,
      invite: secretOf((await owner.createInvite({ role: 'viewer', path: 'Notes/' })).link),
      bootstrap,
      timeoutMs: 60_000,
    });
    closers.push(() => ws.close());
    return ws;
  };
  const bob = await join_('Bob', BOB_SEED);
  const cleo = await join_('Cleo', CLEO_SEED);

  await owner.publishForm({
    path: TABLE,
    form: 'signup',
    definition: { id: 'signup', title: 'Join the alpha', fields: [{ name: 'name', type: 'string', required: true }], max_per_person: 1 },
    senders: { all: true },
  });
  assert.equal((await owner.publishedForm(TABLE, 'signup'))?.form, 'signup');
  // Every form published, for the devices that turn entries into rows.
  assert.deepEqual((await owner.publishedForms()).map((f) => [f.path, f.form]), [[TABLE, 'signup']]);

  for (const ws of [bob, cleo]) await until('the form to reach a member', async () => (await ws.formsFor()).some((f) => f.form === 'signup' && f.canSend));
  await bob.sendFormEntry({ path: TABLE, form: 'signup', entry: entryFrom('bob-entry-000000001', 'Bob') });
  await cleo.sendFormEntry({ path: TABLE, form: 'signup', entry: entryFrom('cleo-entry-00000001', 'Cleo') });
  await assert.rejects(bob.sendFormEntry({ path: TABLE, form: 'signup', entry: entryFrom('bob-entry-000000002', 'Bob again') }), /didn’t take that entry/, 'one each');
  assert.equal((await bob.formsFor()).find((f) => f.form === 'signup')?.canSend, false);

  await until('the Owner to open both', async () => (await owner.formEntries(TABLE)).length === 2, 90_000);
  const opened = await owner.formEntries(TABLE);
  assert.deepEqual(opened.map((e) => (e.value.values as { name: string }).name).sort(), ['Bob', 'Cleo']);
  assert.ok(opened.every((e) => !e.late));

  // Each holds its own entry, at least: it opens none.
  assert.deepEqual(await bob.formEntries(TABLE), [], 'Bob opens neither, his own included');
  assert.deepEqual(await cleo.formEntries(TABLE), [], 'nor does Cleo');

  await owner.entryTaken(TABLE, 'signup', 'bob-entry-000000001');
  assert.deepEqual((await owner.formEntries(TABLE)).map((e) => e.entry), ['cleo-entry-00000001'], 'a taken entry isn’t offered again');

  // Everyone is the Owner too: it's offered to them, and theirs is in the log as anyone's is.
  assert.equal((await owner.formsFor()).find((f) => f.form === 'signup')?.canSend, true);
  await owner.sendFormEntry({ path: TABLE, form: 'signup', entry: entryFrom('owner-entry-0000001', 'Olive') });
  assert.deepEqual((await owner.formsFor()).map((f) => [f.sent, f.canSend]), [[1, false]]);
  assert.deepEqual((await owner.formEntries(TABLE)).map((e) => e.entry).sort(), ['cleo-entry-00000001', 'owner-entry-0000001']);
});
