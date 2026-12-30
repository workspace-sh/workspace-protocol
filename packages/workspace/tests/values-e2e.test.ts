// Values in a workspace, on real stores (src/values.ts): an erased one is in
// no byte of any device's stores or folder; a newcomer neither gets it nor
// waits for it; who may open what; and a device stopped partway carries on.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { MAX_VALUE_BYTES, Workspace, type ValueReaders, type ValuesChange } from '../src/index.ts';
import { filesHolding, how, meet, meetLogOnly, openDevice, sealedBytes, team, text, until, valuesLog, type Device } from './helpers-values.ts';

const TABLE = 'People.table';
const SECRET = 'Ana Example, 12 Example Street, allergic to penicillin. '.repeat(3);

/** Put a value and say so in the log, as a table's row will be. */
async function say(d: Device, value: string, opts: { path?: string; for?: ValueReaders } = {}) {
  const path = opts.path ?? TABLE;
  const [ref] = await d.ws.putValues([text(value)], { path, ...(opts.for ? { for: opts.for } : {}) });
  await d.ws.write(text('{"v":2,"op":"example"}'), { paths: [path], values: [ref!] });
  return ref!;
}

const folderFiles = async (d: Device) => (await readdir(join(d.folder, '.workspace/values/v1'), { recursive: true }).catch(() => [])).filter((f) => /\d+-\d+$/.test(f) && !f.includes('head'));

test('a value erased on one device is in no byte of any: stores, capture store or folder, open, closed and opened again', async (t) => {
  const w = await team(t);
  let { owner } = w;
  let bob = await w.join('bob', 'editor');
  const secret = await say(owner, SECRET);
  const long = await say(owner, 'a long page. '.repeat(3_000));
  const kept = await say(owner, 'a row that stays');
  const off = meet(owner, bob);
  await until('Bob to have them all', async () => (await how(bob, secret)) === SECRET && (await how(bob, long)).length > 30_000 && (await how(bob, kept)) === 'a row that stays');
  await owner.ws.flushStore();
  await bob.ws.flushStore();

  const sealed = [await sealedBytes(owner, secret), await sealedBytes(owner, long)];
  for (const d of [owner, bob]) {
    assert.ok((await filesHolding(d, ...sealed)).some((f) => f.includes('/.workspace/values/')), 'it is in the folder to be found');
    assert.ok((await filesHolding(d, ...sealed)).some((f) => f.includes('-store/values/')), 'and in the store');
    assert.deepEqual(await filesHolding(d, text(SECRET)), [], 'never as it was typed');
  }
  await until('Bob to write', () => bob.ws.writable);
  await bob.ws.clearValues([secret, long]);
  assert.equal(await how(bob, secret), '(erased)');
  await until('the Owner’s device to erase them', async () => (await how(owner, secret)) === '(erased)' && (await filesHolding(owner, ...sealed)).length === 0);
  await off();
  owner = await w.reopen(owner);
  bob = await w.reopen(bob);
  for (const d of [owner, bob]) {
    assert.deepEqual(await filesHolding(d, ...sealed), []);
    assert.deepEqual([await how(d, secret), await how(d, long), await how(d, kept)], ['(erased)', '(erased)', 'a row that stays']);
    assert.equal((await folderFiles(d)).length, 1);
  }
  await owner.ws.close();
  await bob.ws.close();
  for (const d of [owner, bob]) assert.deepEqual(await filesHolding(d, ...sealed), [], 'closed');
});

for (const manners of ['asks for what its log wants', 'asks for everything all the same'] as const) {
  const rude = manners !== 'asks for what its log wants';
  test(`a newcomer that ${manners} never gets an erased value, nor waits for it, though the only peer it meets had been away`, async (t) => {
    const w = await team(t);
    const { owner } = w;
    const bob = await w.join('bob', 'editor');
    const secret = await say(owner, SECRET);
    const kept = await say(owner, 'a row that stays');
    let off = meet(owner, bob);
    await until('Bob to have both', async () => (await how(bob, secret)) === SECRET && (await how(bob, kept)) === 'a row that stays');
    const sealed = await sealedBytes(bob, secret);
    await off();
    // Erased while Bob is away. Cara hears of it from the Owner's log, and gets no values there.
    await owner.ws.clearValues([secret]);
    const cara = await w.join('cara', 'viewer');
    const theirs = await valuesLog(cara, secret.log);
    const asked: number[] = [];
    const got: number[] = [];
    const want = theirs.want.bind(theirs);
    theirs.want = (ranges) => {
      const all = rude ? [...ranges, secret] : ranges;
      for (const r of all) for (let i = 0; i < r.count; i++) asked.push(r.first + i);
      want(all);
    };
    theirs.onArrived((index) => got.push(index));
    const arrived: ValuesChange[] = [];
    cara.ws.onValues((c) => arrived.push(c));
    assert.equal(await how(bob, secret), SECRET, 'Bob’s device hasn’t heard');
    off = meetLogOnly(owner, cara);
    await until('Cara to have the log', () => cara.ws.length === owner.ws.length);
    await off();
    await owner.ws.close();
    off = meet(bob, cara);
    const from = Date.now();
    await until('Cara to have the other', async () => (await how(cara, kept)) === 'a row that stays');
    assert.equal(await how(cara, secret), '(erased)');
    assert.ok(Date.now() - from < 10_000);
    assert.equal(cara.ws.status().missingValues, undefined, 'nothing it wants is missing');
    assert.equal(await how(bob, secret), '(erased)', 'and Bob’s device erased it on meeting her');
    await until('it to be told', () => arrived.length > 0);
    assert.ok(!arrived.some((c) => c.arrived.some((r) => r.log === secret.log && r.first === secret.first)));
    assert.equal(asked.includes(secret.first), rude);
    assert.ok(got.includes(kept.first) && !got.includes(secret.first));
    await off();
    await bob.ws.close();
    await cara.ws.close();
    for (const d of [bob, cara]) assert.deepEqual(await filesHolding(d, sealed), []);
  });
}

test('a viewer has what is sealed to editors and can’t open it; accepted, it opens; deleted, it closes again', async (t) => {
  const w = await team(t);
  const { owner } = w;
  const [bob, vera] = [await w.join('bob', 'editor'), await w.join('vera', 'viewer')];
  const offs = [meet(owner, bob), meet(owner, vera)];
  await until('Bob to write', () => bob.ws.writable);
  const held = await say(bob, SECRET, { for: 'editors' });
  await until('the Owner to read it', async () => (await how(owner, held)) === SECRET);
  await until('Vera to have it', async () => (await how(vera, held)) === '(locked)');

  const sealed = await sealedBytes(vera, held);
  const [row] = await owner.ws.sealValuesAgain([held], { for: 'readers' });
  await until('Vera to read the row', async () => (await how(vera, held)) === SECRET);
  assert.equal(await how(vera, row!), SECRET, 'under either ref');
  for (const d of [owner, bob, vera]) await until('the held copy to go', async () => (await filesHolding(d, sealed)).length === 0);

  const asRow = await sealedBytes(vera, row!);
  await until('Bob to have it as a row', async () => (await how(bob, held)) === SECRET);
  await bob.ws.sealValuesAgain([held], { for: 'editors' });
  await until('it to close to Vera', async () => (await how(vera, row!)) === '(locked)');
  for (const d of [owner, bob, vera]) await until('the row’s copy to go', async () => (await filesHolding(d, asRow)).length === 0);
  await until('the Owner to still read it', async () => (await how(owner, held)) === SECRET);
  await assert.rejects(vera.ws.clearValues([row!]), 'a viewer ends nothing');
  assert.equal(await how(owner, row!), SECRET);
  for (const off of offs) await off();
});

test('an editor who is made a viewer, or removed, opens what was held before and nothing held after', async (t) => {
  const w = await team(t);
  const { owner } = w;
  const [bob, eve] = [await w.join('bob', 'editor'), await w.join('eve', 'editor')];
  const offs = [meet(owner, bob), meet(owner, eve)];
  const before = await say(owner, 'before', { for: 'editors' });
  await until('Eve to read it', async () => (await how(eve, before)) === 'before');
  await owner.ws.setMemberRole(eve.did, 'viewer');
  const after = await say(owner, 'after', { for: 'editors' });
  await until('Bob to read both', async () => (await how(bob, before)) === 'before' && (await how(bob, after)) === 'after');
  await until('Eve to have it, closed', async () => (await how(eve, after)) === '(locked)');
  assert.equal(await how(eve, before), 'before', 'what she could open she still can: taking access back looks forward');
  // An editor again, she is given what she missed.
  await owner.ws.setMemberRole(eve.did, 'editor');
  await until('Eve to be given the key', async () => (await how(eve, after)) === 'after');
  await owner.ws.revokeMember(bob.did);
  const last = await say(owner, 'last', { for: 'editors' });
  await until('Eve to read it', async () => (await how(eve, last)) === 'last');
  assert.notEqual(await how(bob, last), 'last');
  for (const off of offs) await off();
});

test('a value for a group opens for its members alone', async (t) => {
  const w = await team(t);
  const { owner } = w;
  const [bob, eve] = [await w.join('bob', 'editor'), await w.join('eve', 'editor')];
  const offs = [meet(owner, bob), meet(owner, eve)];
  await until('both to be members', () => bob.ws.writable && eve.ws.writable);
  const group = await owner.ws.createGroup('Records');
  await owner.ws.addToGroup(group, bob.did);
  const ref = await say(owner, SECRET, { for: { group } });
  await until('Bob to read it', async () => (await how(bob, ref)) === SECRET);
  await until('Eve to have it, closed', async () => (await how(eve, ref)) === '(locked)');
  const alone = await say(owner, 'for Eve', { for: { to: [eve.did] } });
  await until('Eve to read hers', async () => (await how(eve, alone)) === 'for Eve');
  assert.equal(await how(bob, alone), '(locked)');
  for (const off of offs) await off();
});

test('a value sealed again stays where it was until the new one is there, so it can’t be lost between the two', async (t) => {
  const w = await team(t);
  const { owner } = w;
  const bob = await w.join('bob', 'editor');
  const cara = await w.join('cara', 'editor');
  let off = meet(owner, bob);
  const ref = await say(owner, SECRET);
  await until('Bob to have it', async () => (await how(bob, ref)) === SECRET);
  const sealed = await sealedBytes(bob, ref);
  await until('Bob to write', () => bob.ws.writable);
  await off();
  // Sealed again by the Owner, whose device then hands on its log and not its values.
  await owner.ws.sealValuesAgain([ref], { for: 'editors' });
  assert.deepEqual(await filesHolding(owner, sealed), [], 'gone at once where both are');
  off = meetLogOnly(owner, bob);
  await until('Bob to hear of it', () => bob.ws.length === owner.ws.length);
  await until('the new one to be waited for', () => bob.ws.status().missingValues === 1);
  // What he has is read until it comes, and nobody finds the value gone meanwhile.
  assert.deepEqual((await bob.ws.readValues([ref])).map((v) => v.state === 'here' && [new TextDecoder().decode(v.bytes), v.for]), [[SECRET, 'readers']]);
  assert.notDeepEqual(await filesHolding(bob, sealed), [], 'the old one is still here');
  await off();
  // A newcomer who meets Bob then isn't given the old one, nor told it is here.
  const other = meet(bob, cara);
  await until('Cara to have the log', () => cara.ws.length === owner.ws.length);
  await until('Cara to know', async () => (await how(cara, ref)) === '(waiting)');
  await other();
  off = meet(owner, bob);
  await until('Bob to have the new one', async () => (await bob.ws.readValues([ref])).every((v) => v.state === 'here' && v.for === 'editors'));
  await until('and to let go of the old', async () => (await filesHolding(bob, sealed)).length === 0);
  await off();
  await cara.ws.close();
  assert.deepEqual(await filesHolding(cara, sealed), []);
});

test('a value sealed again for someone who couldn’t open it is waited for, not said to be locked', async (t) => {
  const w = await team(t);
  const { owner } = w;
  const vera = await w.join('vera', 'viewer');
  let off = meet(owner, vera);
  const [held] = await owner.ws.putValues([text(SECRET)], { path: 'People.table', for: 'editors' });
  await owner.ws.write(text('{}'), { paths: ['People.table'], values: [held!] });
  await until('her to have it', async () => (await how(vera, held!)) === '(locked)');
  await off();
  await owner.ws.sealValuesAgain([held!], { for: 'readers' });
  off = meetLogOnly(owner, vera);
  await until('her to hear of it', async () => (await how(vera, held!)) === '(waiting)');
  await off();
  meet(owner, vera);
  await until('it to come', async () => (await how(vera, held!)) === SECRET);
});

test('a folder copied to a device that meets nobody opens with its values, and an erased one put back in it goes again', async (t) => {
  const w = await team(t);
  let { owner } = w;
  const bob = await w.join('bob', 'editor');
  const secret = await say(owner, SECRET);
  const kept = await say(owner, 'a row that stays');
  const held = await say(owner, 'held', { for: 'editors' });
  await owner.ws.flushStore();
  const valuesDir = '.workspace/values';
  await cp(join(owner.folder, valuesDir), join(w.root, 'older-copy'), { recursive: true });
  const sealed = await sealedBytes(owner, secret);
  await owner.ws.clearValues([secret]);
  await owner.ws.flushStore();
  assert.equal((await folderFiles(owner)).length, 2);

  // A sync service brings the older copy back, and Bob is given the folder as it is.
  await owner.ws.close();
  await cp(join(w.root, 'older-copy'), join(owner.folder, valuesDir), { recursive: true });
  assert.notDeepEqual(await filesHolding(owner, sealed), []);
  await bob.ws.close();
  for (const part of ['store', 'values']) await cp(join(owner.folder, '.workspace', part), join(bob.folder, '.workspace', part), { recursive: true });
  const again = w.keep(await openDevice(bob));
  assert.deepEqual([await how(again, secret), await how(again, kept)], ['(erased)', 'a row that stays']);
  assert.equal(await how(again, held), 'held', 'Bob edits there');
  owner = w.keep(await openDevice(owner, true));
  assert.equal(await how(owner, secret), '(erased)');
  for (const d of [owner, again]) {
    await d.ws.close();
    assert.deepEqual(await filesHolding(d, sealed), []);
  }
});

test('a value no entry names is on no other device, and is gone the next time this one opens', async (t) => {
  const w = await team(t);
  let { owner } = w;
  const bob = await w.join('bob', 'editor');
  const off = meet(owner, bob);
  await say(owner, 'named');
  const [stray] = await owner.ws.putValues([text(SECRET)], { path: TABLE });
  const sealed = await sealedBytes(owner, stray!);
  assert.equal(await how(owner, stray!), SECRET, 'it can be read back until then');
  await owner.ws.flushStore();
  assert.equal((await folderFiles(owner)).length, 1);
  await until('Bob to be level', () => bob.ws.length === owner.ws.length);
  assert.equal(await how(bob, stray!), '(waiting)');
  await off();
  owner = await w.reopen(owner);
  await until('it to go', async () => (await filesHolding(owner, sealed)).length === 0);
  assert.equal(await how(owner, stray!), '(waiting)');
  await bob.ws.close();
  assert.deepEqual(await filesHolding(bob, sealed), []);
});

for (const step of ['said', 'noted', 'cleared', 'compacted', 'unfiled'] as const) {
  for (const op of ['clear', 'again'] as const) {
    test(`stopped once ${op === 'clear' ? 'an erasure' : 'a value sealed again'} is ${step}, a device carries on with it when it opens`, async (t) => {
      const w = await team(t);
      const { owner } = w;
      const secret = await say(owner, SECRET);
      const kept = await say(owner, 'a row that stays');
      const sealed = await sealedBytes(owner, secret);
      await owner.ws.close();
      const script = join(import.meta.dirname, 'stopped-values.ts');
      const signal = await new Promise((resolve, reject) => {
        const child = execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', script, owner.folder, JSON.stringify(secret), op, step], (error, out, err) =>
          child.signalCode === null ? reject(new Error(`it wasn't stopped: ${out}${err}${error?.message ?? ''}`)) : resolve(child.signalCode),
        );
      });
      assert.equal(signal, 'SIGKILL');
      if (step !== 'unfiled') assert.notDeepEqual(await filesHolding(owner, sealed), [], 'some of it is still there');
      const again = w.keep(await openDevice(owner, true));
      assert.equal(await how(again, secret), op === 'clear' ? '(erased)' : SECRET);
      assert.equal(await how(again, kept), 'a row that stays');
      await again.ws.close();
      assert.deepEqual(await filesHolding(owner, sealed), []);
    });
  }
}

test('what a caller gets wrong is refused before anything is written', async (t) => {
  const w = await team(t);
  const { owner } = w;
  const [ref] = await owner.ws.putValues([text('x')], { path: TABLE });
  await assert.rejects(owner.ws.write(text('{}'), { values: [ref!] }), /names the path/);
  await assert.rejects(owner.ws.putValues([text('x')], { path: '../out' }), /path in the workspace/);
  await assert.rejects(owner.ws.putValues([new Uint8Array(MAX_VALUE_BYTES + 1)], { path: TABLE }), /at most/);
  await assert.rejects(owner.ws.clearValues([ref!]), /no entry has brought/);
  await assert.rejects(owner.ws.write(text('{}'), { editors: true, paths: ['a.md', 'b.md'] }), /that one path/);
  assert.equal(owner.ws.length, 0);
  assert.ok(owner.ws instanceof Workspace);
});

test('an entry sealed to a path’s editors is one its viewers can’t open', async (t) => {
  const w = await team(t);
  const vera = await w.join('vera', 'viewer');
  const bob = await w.join('bob', 'editor');
  const offs = [meet(w.owner, vera), meet(w.owner, bob)];
  await w.owner.ws.write(text('an answer is waiting'), { editors: true, paths: [TABLE] });
  await until('Bob to read it', async () => (await bob.ws.entries()).length === 1);
  await until('Vera to have it, closed', async () => (await vera.ws.authoredEntries()).unreadable === 1);
  assert.equal((await vera.ws.entries()).length, 0);
  for (const off of offs) await off();
});
