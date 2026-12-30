// Values over a real (local) network and its gate, and over IPC as the apps
// use them. What erasing leaves, and the order on a connection, are in
// values-e2e.test.ts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { didFromSeed, type CreateRuntimeOptions } from '@workspace.sh/p2p-runtime';
import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import { readBundleFolder, serialiseEnvelope } from '@workspace.sh/portable-bootstrap';

import { Workspace, type ValuesChange } from '../src/index.ts';
import { createWorkspace } from '../src/ipc/remote.node.ts';
import { text, until } from './helpers-values.ts';

const require = createRequire(import.meta.url);
const ROOT_SEED = new Uint8Array(32).fill(81);
const BOB_SEED = new Uint8Array(32).fill(82);
const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: dir });

test('caught up means every value the log wants is here, and one erased since is not waited for', { timeout: 180_000 }, async (t) => {
  const testnet = await require('hyperdht/testnet.js')(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-values-net-'));
  const closers: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const c of closers.reverse()) await c().catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const { bootstrap } = testnet;
  const owner = await Workspace.create({ createRuntime: runtimeIn(join(base, 'owner-store')), folder: join(base, 'owner'), rootSeed: ROOT_SEED, bootstrap });
  closers.push(() => owner.close());
  await owner.invite(didFromSeed(BOB_SEED));
  const path = 'People.table';
  const rows = Array.from({ length: 400 }, (_, i) => text(`row ${i} `.repeat(100)));
  const refs = await owner.putValues(rows, { path });
  await owner.write(text('{}'), { paths: [path], values: refs });
  await owner.clearValues(refs.slice(100, 110));

  const { envelopes } = await readBundleFolder(join(base, 'owner'));
  const bob = await Workspace.join({
    createRuntime: runtimeIn(join(base, 'bob-store')),
    link: `workspace://v1/${owner.id}`,
    folder: join(base, 'bob'),
    identitySeed: BOB_SEED,
    grant: serialiseEnvelope(envelopes.find((e) => e.recipient === didFromSeed(BOB_SEED))!),
    bootstrap,
    timeoutMs: 60_000,
  });
  closers.push(() => bob.close());
  const waited: number[] = [];
  bob.onStatus((s) => waited.push(s.missingValues ?? 0));
  const synced = await bob.syncOnce({ timeoutMs: 60_000 });
  assert.equal(synced.caughtUp, true);
  const states = (await bob.readValues(refs)).map((v) => v.state);
  assert.deepEqual([states.filter((s) => s === 'here').length, states.filter((s) => s === 'erased').length], [390, 10]);
  assert.equal(bob.status().missingValues, undefined);

  // One the Owner's device says it has and can't give: not caught up, and it says so.
  const { values } = owner as unknown as { values: { own: { clear(r: unknown[]): Promise<void> } } };
  const [lost] = await owner.putValues([text('lost')], { path });
  await values.own.clear([lost!]);
  await owner.write(text('{}'), { paths: [path], values: [lost!] });
  await until('Bob to hear of it', () => bob.status().missingValues === 1);
  assert.equal((await bob.syncOnce({ timeoutMs: 2_000 })).caughtUp, false);
  assert.ok(waited.includes(1));
});

test('an app puts, reads, seals again and erases values over IPC, and hears of them', { timeout: 60_000 }, async () => {
  const testnet = await require('hyperdht/testnet.js')(1);
  const base = await mkdtemp(join(tmpdir(), 'ws-values-ipc-'));
  const ws = await createWorkspace({ folder: join(base, 'Example.workspace'), name: 'Example', storage: join(base, 'store'), rootSeed: ROOT_SEED, identitySeed: BOB_SEED, bootstrap: testnet.bootstrap });
  try {
    const heard: ValuesChange[] = [];
    // In one entry of the app's own: what it ends, and what it brings in its place.
    const [first] = await ws.putValues([text('first')], { path: 'Old.table' });
    await ws.write(text('{"v":2,"op":"first"}'), { paths: ['Old.table'], values: [first!] });
    await ws.write(text('{"v":2,"op":"move"}'), { paths: ['Old.table', 'New.table'], moved: [{ from: 'Old.table', to: 'New.table' }] });
    const [second, third] = await ws.putValues([text('second'), text('third')], { path: 'New.table' });
    await ws.write(text('{"v":2,"op":"second"}'), { paths: ['New.table'], values: [second!, third!], replaces: [{ from: first!, to: second! }] });
    assert.deepEqual((await ws.readValues([first!])).map((v) => v.state === 'here' && new TextDecoder().decode(v.bytes)), ['second']);
    await ws.write(text('{"v":2,"op":"third"}'), { paths: ['New.table'], clears: [first!] });
    assert.deepEqual((await ws.readValues([first!, second!, third!])).map((v) => v.state), ['erased', 'erased', 'here']);
    assert.deepEqual(await ws.moveShared('New.table', 'Newer.table'), { again: false });
    const off = ws.onValues((change) => heard.push(change));
    const path = 'People.table';
    const [held, row] = await ws.putValues([text('held'), text('a row')], { path, for: 'editors' });
    assert.deepEqual(Object.keys(held!).sort(), ['count', 'first', 'log'], 'a reference says where, and nothing of what');
    await ws.write(text('{"v":2,"op":"example"}'), { paths: [path], values: [held!, row!], editors: true });
    assert.deepEqual(await ws.readValues([held!, row!, { ...row!, first: 99 }]), [{ state: 'here', bytes: text('held'), for: 'editors' }, { state: 'here', bytes: text('a row'), for: 'editors' }, { state: 'waiting' }]);
    const [accepted] = await ws.sealValuesAgain([held!], { for: 'readers', entry: text('{"v":2,"op":"accepted"}') });
    assert.notDeepEqual(accepted, held);
    assert.deepEqual(await ws.readValues([held!]), [{ state: 'here', bytes: text('held'), for: 'readers' }]);
    assert.equal(new TextDecoder().decode((await ws.entries()).at(-1)), '{"v":2,"op":"accepted"}');
    await ws.clearValues([accepted!]);
    assert.deepEqual(await ws.readValues([held!, accepted!, row!]), [{ state: 'erased' }, { state: 'erased' }, { state: 'here', bytes: text('a row'), for: 'editors' }]);
    await until('it to be told', () => heard.some((c) => c.gone.some((r) => r.first === accepted!.first)));
    assert.ok(heard.some((c) => c.arrived.some((r) => r.first === row!.first)));
    off();
    await assert.rejects(ws.clearValues([{ log: 'aa'.repeat(32), first: 0, count: 1 }]), /no entry has brought/);
  } finally {
    await ws.close();
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  }
});
