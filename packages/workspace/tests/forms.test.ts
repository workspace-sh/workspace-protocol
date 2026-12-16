// Forms inside a workspace (src/forms.ts; workspace-protocol#166): who may
// publish a form, who may send to it, and what the log refuses, decided in
// `apply` on every device alike. Entries are opaque here: whether one answers
// its form's questions (no extra fields, the right types) is the `.table`
// library's check, made by the device that turns it into a row.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import b4a from 'b4a';
import { didFromSeed, type Did } from '@workspace.sh/p2p-runtime';

import { ROOT_DID, asRoot, member } from './signers.ts';
import { fakeBases } from './fake-base.ts';

import { admitMember, appendKey, appendManaging, signedOrSelf, systemRecords, workspaceApply, type Signer } from '../src/base.ts';
import { entryDigest, newSealer, openEntry, openSealer, sealEntry, FORM_PUBLISH, FORM_SUBMIT, FORM_TAKE, type FormSenders } from '../src/forms.ts';
import { boxTo, keyId, Keyring, ROOT_SCOPE, type KeyRef } from '../src/keys.ts';

const K = new Uint8Array(32).fill(9);
const seeds = { manager: new Uint8Array(32).fill(21), editor: new Uint8Array(32).fill(22), bob: new Uint8Array(32).fill(23), cleo: new Uint8Array(32).fill(24), dan: new Uint8Array(32).fill(25) };
const did = (s: Uint8Array) => didFromSeed(s);
const contentKey = new Uint8Array(32).fill(51);
const rootRef: KeyRef = { scope: ROOT_SCOPE, epoch: 0, id: keyId(contentKey) };
let n = 0;
const random = (len: number) => new Uint8Array(len).fill(++n % 250);

const TABLE = 'Sign-ups.table';
/** A form's definition, as JSON carries it (a key set to undefined is left out). */
const definition = (more: Record<string, unknown> = {}): Record<string, unknown> => JSON.parse(JSON.stringify({ id: 'signup', title: 'Join the alpha', fields: [{ name: 'name', type: 'string' }], max_per_person: 1, ...more }));

/** A workspace with a root key, a Manager, an editor, and Bob, Cleo and Dan as Viewers; each member's device on a base of its own. */
async function workspace() {
  let key = '';
  const apply = () => workspaceApply(() => key, ROOT_DID);
  const owner = await fakeBases('owner').createBase({ encryptionKey: K, apply: apply() });
  key = owner.key;
  const root = await asRoot();
  await appendKey(owner, root, ROOT_DID, rootRef, [boxTo(contentKey, ROOT_DID)], true);
  await admitMember(owner, root, ROOT_DID, did(seeds.manager), 'manager');
  await admitMember(owner, root, ROOT_DID, did(seeds.editor));
  for (const s of [seeds.bob, seeds.cleo, seeds.dan]) await admitMember(owner, root, ROOT_DID, did(s), 'viewer');
  const device = async (name: string) => fakeBases(name).openBase(key, { encryptionKey: K, apply: apply() });
  const signers = {
    root,
    manager: await member(seeds.manager, 'manager'),
    editor: await member(seeds.editor),
    bob: await member(seeds.bob, 'viewer'),
    cleo: await member(seeds.cleo, 'viewer'),
    dan: await member(seeds.dan, 'viewer'),
  };
  return { owner, device, signers };
}

type Base = Awaited<ReturnType<Awaited<ReturnType<typeof workspace>>['device']>>;

/** Publish (or take back) a form as `signer`, from `base`. */
async function publish(base: Base, signer: Signer, args: { senders?: FormSenders; definition?: Record<string, unknown>; unpublish?: true; sealer?: ReturnType<typeof newSealer> }) {
  const sealer = args.sealer ?? newSealer(random, { ref: rootRef, key: contentKey });
  const body = args.unpublish ? { path: TABLE, form: 'signup', unpublish: true, at: 1 } : { path: TABLE, form: 'signup', definition: args.definition ?? definition(), senders: args.senders ?? { all: true }, sealer, at: 1 };
  const { ucan, self } = await signedOrSelf(signer, ROOT_DID, FORM_PUBLISH, body);
  await appendManaging(base, { t: 'form', ucan, ...(self ? { self } : {}) });
  return sealer;
}

/** Send an entry as `signer`, from `base`, to the form's sealer. */
async function send(base: Base, signer: Signer, sealer: Did, opts: { entry?: string; at?: number; tamper?: boolean } = {}) {
  const entry = opts.entry ?? `entry-${signer.principal.did().slice(-20)}`;
  const sealed = sealEntry(b4a.from(JSON.stringify({ id: entry, values: { name: 'Ada' } })), sealer, random);
  const args = { path: TABLE, form: 'signup', entry, digest: entryDigest(sealed.box, sealed.body), sealer, at: opts.at ?? Date.parse('2026-12-20T10:00:00Z') };
  const { ucan, self } = await signedOrSelf(signer, ROOT_DID, FORM_SUBMIT, args);
  await appendManaging(base, { t: 'form-entry', ucan, ...(self ? { self } : {}), ...sealed, ...(opts.tamper ? { body: sealEntry(b4a.from('{}'), sealer, random).body } : {}) });
  return entry;
}

/** The form records a base holds, by kind. */
async function formRecords(base: Base) {
  await base.update();
  const all = (await systemRecords(base)) as Array<{ t: string; [k: string]: unknown }>;
  return { forms: all.filter((r) => r.t === 'form' || r.t === 'unform'), entries: all.filter((r) => r.t === 'form-entry'), taken: all.filter((r) => r.t === 'form-taken') };
}

test('a form is published by someone who manages its table, and not by an editor or a viewer', async () => {
  const { owner, device, signers } = await workspace();
  const ed = await device('editor');
  await ed.update();
  await publish(ed, signers.editor, {});
  const bob = await device('bob');
  await publish(bob, signers.bob, {});
  await owner.update();
  assert.equal((await formRecords(owner)).forms.length, 0, 'an editor’s and a viewer’s are refused');

  const mgr = await device('manager');
  await mgr.update();
  await publish(mgr, signers.manager, {});
  await owner.update();
  const { forms } = await formRecords(owner);
  assert.equal(forms.length, 1);
  assert.equal(forms[0]!.by, did(seeds.manager));
});

test('senders send, once each where the form takes one each, and nobody else does', async () => {
  const { owner, device, signers } = await workspace();
  const sealer = await publish(owner, signers.root, { senders: { members: [did(seeds.bob), did(seeds.cleo)] } });
  const bob = await device('bob');
  const cleo = await device('cleo');
  const dan = await device('dan');
  for (const b of [bob, cleo, dan]) await b.update();

  await send(bob, signers.bob, sealer.did, { entry: 'bob-first-entry-0001' });
  await send(bob, signers.bob, sealer.did, { entry: 'bob-second-entry-002' });
  await send(cleo, signers.cleo, sealer.did, { entry: 'cleo-first-entry-001' });
  await send(dan, signers.dan, sealer.did, { entry: 'dan-not-a-sender-001' });
  await owner.update();
  const { entries } = await formRecords(owner);
  assert.deepEqual(entries.map((e) => e.entry).sort(), ['bob-first-entry-0001', 'cleo-first-entry-001'], 'a second from Bob, and one from Dan, who isn’t named, are refused');
  assert.equal(entries.find((e) => e.entry === 'bob-first-entry-0001')!.author, did(seeds.bob));
});

test('a form that takes many takes several from one member, but never one id twice', async () => {
  const { owner, device, signers } = await workspace();
  const sealer = await publish(owner, signers.root, { definition: definition({ max_per_person: undefined }) });
  const bob = await device('bob');
  await bob.update();
  await send(bob, signers.bob, sealer.did, { entry: 'bob-entry-number-001' });
  await send(bob, signers.bob, sealer.did, { entry: 'bob-entry-number-002' });
  await send(bob, signers.bob, sealer.did, { entry: 'bob-entry-number-001' });
  await owner.update();
  assert.deepEqual((await formRecords(owner)).entries.map((e) => e.entry), ['bob-entry-number-001', 'bob-entry-number-002']);
});

test('an entry made after the form closes, or sent after it is taken back, is refused', async () => {
  const { owner, device, signers } = await workspace();
  const sealer = await publish(owner, signers.root, { definition: definition({ closes: '2026-12-31T23:59:59Z', max_per_person: undefined }) });
  const bob = await device('bob');
  await bob.update();
  await send(bob, signers.bob, sealer.did, { entry: 'bob-in-time-entry-01', at: Date.parse('2026-12-31T23:00:00Z') });
  await send(bob, signers.bob, sealer.did, { entry: 'bob-too-late-entry-1', at: Date.parse('2027-01-01T00:00:01Z') });
  await owner.update();
  assert.deepEqual((await formRecords(owner)).entries.map((e) => e.entry), ['bob-in-time-entry-01']);

  await publish(owner, signers.root, { unpublish: true });
  await bob.update();
  await send(bob, signers.bob, sealer.did, { entry: 'bob-after-closing-01', at: Date.parse('2026-12-31T23:30:00Z') });
  await owner.update();
  const { forms, entries } = await formRecords(owner);
  assert.equal(forms.at(-1)!.t, 'unform');
  assert.deepEqual(entries.map((e) => e.entry), ['bob-in-time-entry-01']);
});

test('an entry whose sealed part isn’t what was signed, or wrapped to a key not the form’s, is refused', async () => {
  const { owner, device, signers } = await workspace();
  const sealer = await publish(owner, signers.root, { definition: definition({ max_per_person: undefined }) });
  const bob = await device('bob');
  await bob.update();
  await send(bob, signers.bob, sealer.did, { entry: 'bob-tampered-entry-1', tamper: true });
  await send(bob, signers.bob, newSealer(random, { ref: rootRef, key: contentKey }).did, { entry: 'bob-other-sealer-001' });
  await owner.update();
  assert.equal((await formRecords(owner)).entries.length, 0);
});

test('a sender can’t write the table itself: its data blocks are never applied', async () => {
  const { owner, device, signers } = await workspace();
  await publish(owner, signers.root, {});
  const bob = await device('bob');
  await bob.update();
  const before = owner.length;
  const { sealBlock } = await import('../src/keys.ts');
  // A Viewer isn't a writer: a document block it appends is optimistic, and the log never takes one.
  await bob.append(b4a.concat([b4a.from([0]), sealBlock(b4a.from('{"rows":[]}'), rootRef, contentKey, [TABLE])]), { optimistic: true });
  await owner.update();
  assert.equal(owner.length, before);
  void signers;
});

test('only a device that edits the table says an entry became a row, and only once', async () => {
  const { owner, device, signers } = await workspace();
  const sealer = await publish(owner, signers.root, {});
  const bob = await device('bob');
  await bob.update();
  const entry = await send(bob, signers.bob, sealer.did, { entry: 'bob-entry-to-take-01' });
  await owner.update();
  const take = async (base: Base, signer: Signer) => {
    await base.update();
    const { ucan, self } = await signedOrSelf(signer, ROOT_DID, FORM_TAKE, { path: TABLE, form: 'signup', entry });
    await appendManaging(base, { t: 'form-taken', ucan, ...(self ? { self } : {}) });
  };
  await take(bob, signers.bob);
  await owner.update();
  assert.equal((await formRecords(owner)).taken.length, 0, 'a Viewer doesn’t');
  const ed = await device('editor');
  await take(ed, signers.editor);
  await take(owner, signers.root);
  await owner.update();
  const { taken } = await formRecords(owner);
  assert.equal(taken.length, 1);
});

test('an entry opens with the form’s sealing key, which opens only with the key it is sealed under', async () => {
  const sealer = newSealer(random, { ref: rootRef, key: contentKey });
  const sealed = sealEntry(b4a.from('{"id":"x"}'), sealer.did, random);
  const reader = new Keyring();
  reader.add(rootRef, contentKey);
  const secret = openSealer(sealer, reader);
  assert.ok(secret);
  assert.equal(b4a.toString(openEntry(sealed, secret)!), '{"id":"x"}');
  assert.equal(openSealer(sealer, new Keyring()), null, 'without the table’s key, no sealing key');
  const other = new Keyring();
  other.add(rootRef, new Uint8Array(32).fill(3));
  assert.equal(openSealer(sealer, other), null, 'a different key under the same name opens nothing');
});
