// Erasing from a table for good: who may, what each device makes of the
// record, and that what it says went goes with it in one.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { keyPairFromSeed } from '@workspace.sh/p2p-runtime';

import { appendManaging, signedOrSelf } from '../src/base.ts';
import { ANSWER_DAYS, askToErase, ERASE, type EraseReason } from '../src/erase.ts';
import { answerIdOf } from '../src/share/answer.ts';
import { filesHolding, how, meet, team, text, until, type Device } from './helpers-values.ts';

const TABLE = 'People.table';
const ROW = 'yhdiq49pj16qtqm6tf344rtkxd';
const NAME = 'Grace Brewster Murray Hopper';
const SIGNUP = { path: TABLE, form: 'signup', definition: { id: 'signup', title: 'Sign up', fields: [{ name: 'name', type: 'string' }] }, senders: { all: true } } as const;
const erasures = async (d: Device) => (await d.ws.erasures())!.erasures;
const thing = (row = ROW) => ({ id: `erasure-of-${row}`, table: 'people', row });

test('whoever manages a table erases from it, and the values go with the record, everywhere', async (t) => {
  const { owner, join, reopen } = await team(t);
  const mel = await join('mel', 'manager');
  const vera = await join('vera', 'viewer');
  meet(owner, mel);
  meet(owner, vera);
  const [ref] = await owner.ws.putValues([text(NAME)], { path: TABLE });
  await owner.ws.write(text('{}'), { paths: [TABLE], values: [ref!] });
  for (const d of [mel, vera]) await until('the value', async () => (await how(d, ref!)) === NAME);

  assert.deepEqual([await owner.ws.mayErase(TABLE), await mel.ws.mayErase(TABLE), await vera.ws.mayErase(TABLE)], [true, true, false]);
  const ed = await join('ed', 'editor');
  const away = meet(owner, ed);
  await until('the editor to hear of its role', () => ed.ws.writable);
  await away();
  assert.deepEqual([await ed.ws.mayErase(TABLE), await ed.ws.mayErase(TABLE, 'expired'), await vera.ws.mayErase(TABLE, 'expired')], [false, true, false], 'an answer whose time is up, for whoever edits');
  const cid = await mel.ws.erase({ path: TABLE, reason: 'chosen', what: [thing()] }, { entry: text('{"erased":1}'), paths: [TABLE], clears: [ref!] });
  for (const d of [owner, mel, vera]) {
    await until('the value to go', async () => (await how(d, ref!)) === '(erased)');
    const [e] = await erasures(d);
    assert.deepEqual([e!.cid, e!.path, e!.reason, e!.what, e!.state, e!.everywhere, e!.done], [cid, TABLE, 'chosen', [thing()], 'stands', true, false]);
    assert.equal(e!.at % 86_400_000, 0, 'the day, and no closer');
    assert.deepEqual(await filesHolding(d, text(NAME)), []);
  }

  // Each says for itself that it has carried it out: a viewer too, who writes nothing else.
  const { stamp } = (await vera.ws.erasures())!;
  assert.equal(await vera.ws.erasures(stamp), null);
  await vera.ws.eraseDone([cid, cid, 'not one']);
  assert.equal((await erasures(vera))[0]!.done, true);
  assert.notEqual(await vera.ws.erasures(stamp), null);
  assert.equal((await erasures(owner))[0]!.done, false);
  await until('the owner to hear', async () => ((await (owner.ws as unknown as { formRecords(): Promise<Array<{ t: string; of?: string[] }>> }).formRecords()).filter((r) => r.t === 'erase-done').flatMap((r) => r.of!)).join() === cid);
  // And the owner for itself, whoever said so first.
  await owner.ws.eraseDone([cid]);
  assert.equal((await erasures(owner))[0]!.done, true);
  assert.equal((await erasures(await reopen(vera)))[0]!.done, true);
});

test('nobody else erases by choice, whatever they put in the log', async (t) => {
  const { owner, join } = await team(t);
  const ed = await join('ed', 'editor');
  const vera = await join('vera', 'viewer');
  const mo = await join('mo', 'manager', 'Folder/');
  for (const d of [ed, vera, mo]) meet(owner, d);
  await owner.ws.write(text('{}'), { paths: [TABLE] });
  await owner.ws.write(text('{}'), { paths: ['Folder/People.table'] });
  await until('the editor to write', () => ed.ws.writable);
  await until('the folder’s manager to write', () => mo.ws.writable);
  for (const d of [ed, vera, mo]) await assert.rejects(d.ws.erase({ path: TABLE, reason: 'chosen', what: [thing()] }), /only someone who manages/);
  await assert.rejects(vera.ws.erase({ path: TABLE, reason: 'expired', what: [thing()] }), /only someone who manages/);

  // Past the SDK's own look: the log refuses the record.
  const force = async (d: Device, args: Record<string, unknown>) => {
    const inside = d.ws as unknown as { actor(): Promise<{ base: Parameters<typeof appendManaging>[0]; signer: Parameters<typeof signedOrSelf>[0]; rootDid: Parameters<typeof signedOrSelf>[1] }> };
    const { base, signer, rootDid } = await inside.actor();
    const { ucan, self } = await signedOrSelf(signer, rootDid, ERASE, args);
    await appendManaging(base, { t: 'erase', ucan, ...(self ? { self } : {}) });
  };
  const at = Date.parse('2026-12-20T00:00:00Z');
  for (const d of [ed, vera, mo]) await force(d, { path: TABLE, reason: 'chosen', at, whole: true });
  await force(ed, { path: TABLE, reason: 'expired', at, whole: true });
  await force(mo, { path: 'Folder/People.table', reason: 'chosen', at, whole: true });
  await until('the one that counts', async () => (await erasures(owner)).length > 0);
  assert.deepEqual((await erasures(owner)).map((e) => [e.path, e.whole, e.everywhere]), [['Folder/People.table', true, false]], 'who manages one folder erases there, and nowhere else');
});

test('whoever edits a table erases an answer that is past its day, or whose sender asks', async (t) => {
  const { owner, join } = await team(t);
  const ed = await join('ed', 'editor');
  meet(owner, ed);
  await owner.ws.write(text('{}'), { paths: [TABLE] });
  await until('the editor to write', () => ed.ws.writable);
  const seed = new Uint8Array(32).fill(7);
  const entry = answerIdOf(keyPairFromSeed(seed).publicKey);
  const root = (ed.ws as unknown as { rootDid: Parameters<typeof askToErase>[1] }).rootDid;
  const erase = (reason: EraseReason, row: string, more: { request?: string; waits?: true } = {}) => ed.ws.erase({ path: TABLE, reason, what: [thing(row)], ...more });

  await erase('expired', ROW);
  await erase('asked', entry);
  await erase('asked', entry, { request: await askToErase(new Uint8Array(32).fill(8), root, entry) });
  await erase('asked', ROW, { request: await askToErase(seed, root, entry) });
  await erase('asked', entry, { request: await askToErase(seed, ed.did, entry) });
  // Theirs, and for another answer than this one: whoever holds it can't use it for the rest of what they sent.
  await erase('asked', entry, { request: await askToErase(seed, root, ROW) });
  assert.deepEqual((await erasures(ed)).map((e) => e.reason), ['expired'], 'none of the rest is its sender’s, for this answer, in this workspace');

  await erase('asked', entry, { request: await askToErase(seed, root, entry), waits: true });
  await erase('asked', entry, { request: await askToErase(seed, root, entry) });
  await until('the owner to hear', async () => (await erasures(owner)).length === 3);
  assert.deepEqual((await erasures(owner)).map((e) => [e.reason, e.state, e.what[0]!.row]), [['expired', 'stands', ROW], ['asked', 'waits', entry], ['asked', 'stands', entry]]);
});

test('a member erases an answer of their own, and nobody else’s', async (t) => {
  const { owner, join } = await team(t);
  const vera = await join('vera', 'viewer');
  const vic = await join('vic', 'viewer');
  meet(owner, vera);
  meet(owner, vic);
  await owner.ws.publishForm(SIGNUP);
  for (const d of [vera, vic]) await until('the form', async () => (await d.ws.formsFor()).length === 1);
  const entry = 'veras-answer-0000001';
  await vera.ws.sendFormEntry({ path: TABLE, form: 'signup', entry: { id: entry, form: 'signup', at: '2026-12-20T10:04:05Z', values: { name: NAME } } });
  await until('everyone to have it', async () => (await vic.ws.sentValues([entry])).length === 1);
  await assert.rejects(vic.ws.eraseSent(TABLE, entry), /isn’t an answer you sent/);
  assert.deepEqual((await vera.ws.sentBy()).map((s) => [s.path, s.form, s.entry, s.at % 86_400_000]), [[TABLE, 'signup', entry, 0]], 'their own, with nobody named, and the day of it');
  assert.deepEqual([await vic.ws.sentBy(), await vic.ws.sentBy(vera.ws.did)], [[], await vera.ws.sentBy()]);
  await vera.ws.eraseSent(TABLE, entry);
  await until('the owner to hear', async () => (await erasures(owner)).length === 1);
  const [e] = await erasures(owner);
  assert.deepEqual([e!.reason, e!.state, e!.what[0]!.row], ['asked', 'stands', entry]);
  const [sent] = await owner.ws.sentValues([entry, 'another']);
  assert.deepEqual([sent!.path, sent!.entry, sent!.refs.length], [TABLE, entry, 2]);
});

test('how far an erasure has got: whoever could read the table then, and nobody let in since; for whoever made it, and whoever manages it', async (t) => {
  const { owner, join: joinAs, reopen } = await team(t);
  const mel = await joinAs('mel', 'manager');
  const ed = await joinAs('ed', 'editor');
  const vera = await joinAs('vera', 'viewer');
  const nina = await joinAs('nina', 'viewer', 'Elsewhere/');
  const rex = await joinAs('rex', 'viewer');
  for (const d of [mel, ed, vera, nina, rex]) meet(owner, d);
  await owner.ws.write(text('{}'), { paths: [TABLE] });
  await owner.ws.revokeMember(rex.did);
  await until('the manager to write', () => mel.ws.writable);
  const cid = await mel.ws.erase({ path: TABLE, reason: 'chosen', what: [thing()] });
  for (const d of [owner, ed, vera]) await until('it to arrive', async () => (await erasures(d)).length === 1);
  const late = await joinAs('late', 'viewer');
  meet(owner, late);
  const progress = async (d: Device) => (await d.ws.erasureProgress())[0];
  const names = new Map([[owner.did, 'owner'], [mel.did, 'mel'], [ed.did, 'ed'], [vera.did, 'vera']]);
  const said = async (d: Device) => (await progress(d))!.devices.map((x) => `${names.get(x.did) ?? x.did}${x.done ? '+' : ''}`).sort().join();
  assert.equal(await said(owner), 'ed,mel,owner,vera');
  assert.deepEqual([await progress(ed), await progress(vera)], [undefined, undefined], 'nobody else is told');
  assert.equal((await progress(owner))!.lost, 1, 'removed, with what they had');
  for (const d of [owner, mel, vera]) await d.ws.eraseDone([cid]);
  await until('they all to say so', async () => (await said(mel)) === 'ed,mel+,owner+,vera+');
  assert.equal(await said(owner), 'ed,mel+,owner+,vera+');
  // Its access taken away before it said so: not waited for, and not forgotten.
  await owner.ws.revokeMember(ed.did);
  assert.deepEqual([await said(owner), (await progress(owner))!.lost], ['mel+,owner+,vera+', 2]);

  // When each was last met is this device's own to know, and to keep.
  const met = (d: Device) => (d.ws as unknown as { met: { connected(dids: string[], at?: number): void } }).met;
  const seen = async (d: Device) => (await progress(d))!.devices.find((x) => x.did === vera.did)!.seen;
  assert.equal(await seen(owner), undefined);
  met(owner).connected([vera.did], 1_000);
  assert.equal(await seen(owner), 'now');
  met(owner).connected([], 2_000);
  assert.equal(await seen(owner), 2_000);
  assert.equal(await seen(await reopen(owner)), 2_000);
});

test('a member whose own answer was erased is told of that one', async (t) => {
  const { owner, join: joinAs } = await team(t);
  const vera = await joinAs('vera', 'viewer');
  meet(owner, vera);
  await owner.ws.publishForm(SIGNUP);
  await until('the form', async () => (await vera.ws.formsFor()).length === 1);
  const entry = 'veras-answer-0000001';
  await vera.ws.sendFormEntry({ path: TABLE, form: 'signup', entry: { id: entry, form: 'signup', at: '2026-12-20T10:04:05Z', values: { name: NAME } } });
  await vera.ws.eraseSent(TABLE, entry);
  await owner.ws.erase({ path: TABLE, reason: 'chosen', what: [thing()] });
  await until('both', async () => (await erasures(vera)).length === 2);
  assert.deepEqual((await vera.ws.erasureProgress()).map((p) => [p.reason, p.manages]), [['asked', false]]);
  await until('the owner to have both', async () => (await owner.ws.erasureProgress()).length === 2);
  assert.ok((await owner.ws.erasureProgress()).every((p) => p.manages));
});

test('what other devices wrote last is told from what this one did, the newest first', async (t) => {
  const { owner, join } = await team(t);
  const ed = await join('ed', 'editor');
  meet(owner, ed);
  await until('the editor to write', () => ed.ws.writable);
  assert.deepEqual(await ed.ws.keptBack(TABLE, [ROW]), [], 'nothing is held back yet');
  for (const n of [1, 2]) await ed.ws.write(text(`{"by":"ed","n":${n}}`), { paths: [TABLE] });
  await owner.ws.write(text('{"by":"owner"}'), { paths: [TABLE] });
  const read = async (d: Device, n: number) => (await d.ws.lastFromOthers(n)).map((b) => new TextDecoder().decode(b)).filter((s) => s.startsWith('{"by"'));
  await until('both there', async () => (await read(owner, 9)).length === 2 && (await read(ed, 9)).length === 1);
  assert.deepEqual(await read(owner, 9), ['{"by":"ed","n":2}', '{"by":"ed","n":1}']);
  assert.deepEqual(await read(ed, 9), ['{"by":"owner"}']);
  assert.equal((await owner.ws.lastFromOthers(1)).length, 1);
});

test('an answer is given another last day by whoever may erase it, and by nobody else, whatever they put in the log', async (t) => {
  const { owner, join } = await team(t);
  const mel = await join('mel', 'manager');
  const ed = await join('ed', 'editor');
  for (const d of [mel, ed]) meet(owner, d);
  for (const d of [mel, ed]) await until('it to write', () => d.ws.writable);
  await mel.ws.setAnswerDays(TABLE, [{ row: ROW, until: '2027-01-04' }, { row: 'other', longer: '2028-01-04' }]);
  const days = async (d: Device) => (await d.ws.erasures())!.days;
  const said = [{ path: TABLE, row: ROW, until: '2027-01-04' }, { path: TABLE, row: 'other', longer: '2028-01-04' }];
  for (const d of [owner, mel, ed]) await until('it to be heard', async () => (await days(d)).length === 2);
  for (const d of [owner, mel, ed]) assert.deepEqual(await days(d), said);
  await assert.rejects(ed.ws.setAnswerDays(TABLE, [{ row: ROW, until: '2026-01-01' }]), /only someone who manages/);
  // Written all the same: the log takes no notice of it.
  const actor = await (ed.ws as any).actor();
  const [record] = (await (owner.ws as any).formRecords()).filter((r: { t: string }) => r.t === 'answer-days');
  const { ucan, self } = await signedOrSelf(actor.signer, actor.rootDid, ANSWER_DAYS, { path: TABLE, sealed: record.sealed });
  await appendManaging((ed.ws as any).base, { t: 'answer-days', ucan, ...(self ? { self } : {}) } as never);
  await ed.ws.write(text('{"after":1}'), { paths: [TABLE] });
  await until('what came after it', async () => (await owner.ws.lastFromOthers(5)).some((b) => new TextDecoder().decode(b) === '{"after":1}'));
  for (const d of [owner, ed]) assert.deepEqual(await days(d), said);
});
