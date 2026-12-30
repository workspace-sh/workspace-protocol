// Form links end to end, at a real relay on this machine: what a visitor can
// do, what it can't, what the bytes on the wire say, and what a flood does
// (docs/network/live-share.md, "Forms").

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import b4a from 'b4a';
import c from 'compact-encoding';
import Protomux from 'protomux';

import { startRelayServer } from '../../relay/src/node.ts';
import { didFromSeed } from '@workspace.sh/p2p-runtime';
import { didFromPublicKey, keyPairFromSeed, publicKeyFromDid } from '@workspace.sh/p2p-runtime/did';
import { hostedMeetKey, meetAt, type RelaySocket } from '@workspace.sh/p2p-runtime/relay';
import { puzzlePayload, solvePuzzle, type PuzzleChallenge } from '@workspace.sh/p2p-runtime/puzzle';
import { createEnvelope } from '@workspace.sh/portable-bootstrap';
import { containerDecode, containerEncode, delegate, principalFromSeed, readDelegation, type Did } from '@workspace.sh/ucan-boundary';
import { connect, decodeFormLink, newAnswer, openForm, type FormAdded, type FormHost, type FormLink, type FormUnavailable } from '@workspace.sh/workspace/share';
import { addRequest, asLink, asVisitor, formChecker, formRequest, helloOf, SHARE_ADD } from '../../workspace/src/share/form-grant.ts';
import { FORM_PROTOCOL } from '../../workspace/src/share/form-wire.ts';
import { SHARE_PROTOCOL, frame, unframe, type Header } from '../../workspace/src/share/wire.ts';

import { FORM_CONNECTIONS, FORM_POOL, startSharing, type ServingForm, type Sharing, type SharingOptions } from '../src/host.ts';

const relay = await startRelayServer({ limits: { waitMs: 3_000 }, maxPerAddress: 1000 });
const open: Sharing[] = [];
after(async () => {
  await Promise.all(open.map((s) => s.close()));
  await relay.close();
});

const bytes = (text: string) => new Uint8Array(b4a.from(text, 'utf8'));
const text = (b: Uint8Array) => b4a.toString(b, 'utf8');
const seed = (n: number) => new Uint8Array(32).fill(n);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const ROOT = seed(1);
const ANN = seed(2);
const BEN = seed(3);
const PATH = 'Clients/Intake 2026.table';
const VIEW = 'view-9f31';

async function membership(of: Uint8Array, role: 'editor' | 'viewer' = 'editor'): Promise<Uint8Array> {
  return (await createEnvelope({ did: didFromSeed(of), resource: 'workspace://v1/test', key: seed(9), role }, await principalFromSeed(ROOT))).ucan;
}

const noFiles = {
  list: async () => [],
  size: async () => null,
  stamp: async () => null,
  readRange: async () => null,
  writeBytes: async () => {},
  mkdir: async () => {},
  rename: async () => {},
  remove: async () => {},
};

/** A table two devices keep in step, as the application would: each answer a row named by its entry. */
function table() {
  const rows = new Map<string, { text: string; by: Did }>();
  const asked: { op: string; path: string; view: string }[] = [];
  const state = { closed: false, rows, asked, lose: null as null | (() => void) };
  const host: FormHost = {
    async form(path, view) {
      asked.push({ op: 'form', path, view });
      return state.closed ? 'closed' : bytes('{"questions":["Name?"]}');
    },
    async add(path, view, entry): Promise<FormAdded> {
      asked.push({ op: 'add', path, view });
      if (state.closed) return 'closed';
      const there = rows.get(entry.id);
      if (there) return there.by === entry.by ? 'already' : 'invalid';
      rows.set(entry.id, { text: text(entry.bytes), by: entry.by });
      state.lose?.();
      return 'added';
    },
  };
  return { ...state, state, host };
}

async function member(of: Uint8Array, forms: FormHost, over: Partial<SharingOptions> = {}): Promise<Sharing> {
  const held = await membership(of);
  const s = await startSharing({ seed: of, rootDid: didFromSeed(ROOT) as Did, membership: () => held, relay: relay.url, fs: noFiles, waitMs: 4_000, forms, ...over });
  open.push(s);
  return s;
}

/** Ann makes a link and serves it. */
async function published(over: Partial<SharingOptions> = {}, expiresAt: number | null = null) {
  const t = table();
  const ann = await member(ANN, t.host, over);
  const made = await ann.makeForm({ path: PATH, view: VIEW, expiresAt });
  const serving = (await ann.serveForm(made)) as ServingForm;
  assert.ok(serving);
  // The link as made, grant and all: these tests drive the protocol by hand, past where a short link fetches it.
  return { t, ann, made, serving, link: { ...decodeFormLink(made.fragment), grant: made.grant, expiresAt: made.expiresAt } };
}

const opts = { timeoutMs: 8_000 };
const fails = (reason: string) => (e: unknown) => {
  assert.equal((e as FormUnavailable).reason, reason, String(e));
  return true;
};

/** A hand-driven connection: says what it's told to, and keeps what it hears. */
async function raw(link: FormLink, keySeed: Uint8Array, protocol: string = FORM_PROTOCOL) {
  const conn = await meetAt({ url: link.relay, keyPair: keyPairFromSeed(keySeed), key: b4a.toString(link.meet, 'hex'), role: 'visit', timeoutMs: 8_000 });
  assert.ok(conn, 'reached a member');
  conn.on('error', () => {});
  const heard: { header: Header; data: Uint8Array }[] = [];
  let news: (() => void) | null = null;
  let closed = false;
  const gone = new Promise<void>((r) => conn.once('close', () => ((closed = true), news?.(), r())));
  const channel = Protomux.from(conn).createChannel({ protocol })!;
  const message = channel.addMessage({ encoding: c.raw, onmessage: (b: Uint8Array) => (heard.push(unframe(b4a.from(b))), news?.()) });
  channel.open();
  return {
    heard,
    gone,
    conn,
    send: (header: Header, data?: Uint8Array) => message.send(frame(header, data ?? null)),
    /** The next thing it hears, or null once the connection has ended. */
    async next(): Promise<{ header: Header; data: Uint8Array } | null> {
      const at = heard.length;
      while (heard.length === at && !closed) await new Promise<void>((r) => (news = r));
      return heard[at] ?? null;
    },
    close: () => conn.destroy(),
  };
}

/** Says hello properly, and hears the member prove itself. */
async function letIn(link: FormLink, visitor: Uint8Array | null) {
  const asker = visitor === null ? await asLink(link.grant!, link.guestSeed) : await asVisitor({ grant: link.grant!, guestSeed: link.guestSeed, share: link.id, visitorSeed: visitor });
  const one = await raw(link, visitor ?? link.guestSeed);
  const answer = one.next();
  one.send({ t: 'hello' }, helloOf(asker));
  const member = (await answer)?.header;
  assert.equal(member?.t, 'member');
  /** The member's proof of work for this connection, solved as a page's widget would (workspace-protocol#181). */
  const solved = async () => {
    const challenge = member!.puzzle as PuzzleChallenge;
    return puzzlePayload(challenge, (await solvePuzzle(challenge))!);
  };
  return { ...one, asker, solved };
}
const b64 = (b: Uint8Array) => b4a.toString(b, 'base64');

test('a visitor gets the questions, and adds an answer signed by a key of its own', async () => {
  const { t, made, serving } = await published();
  const form = await openForm(`https://example.com/app#share=${made.fragment}`, opts);
  assert.equal(text(form.questions), '{"questions":["Name?"]}');
  const { entry } = await form.add(bytes('{"Name":"Sam"}'));
  assert.deepEqual([...t.rows], [[entry, { text: '{"Name":"Sam"}', by: [...t.rows.values()][0]!.by }]]);
  assert.notEqual(t.rows.get(entry)!.by, made.guest, 'not the key everybody holds');
  assert.deepEqual(t.asked, [{ op: 'form', path: PATH, view: VIEW }, { op: 'add', path: PATH, view: VIEW }]);

  // The answer's id is its key's: a page that keeps the key keeps the answer, and one that doesn't has a new one.
  const kept = newAnswer();
  assert.match(kept.entry, /^[ybndrfg8ejkmcpqxot1uwisza345h769]{26}$/);
  const again = await openForm(made.fragment, opts);
  assert.equal((await again.add(bytes('kept'), { seed: kept.seed })).entry, kept.entry);
  assert.equal(t.rows.get(kept.entry)!.by, didFromSeed(kept.seed));
  assert.equal((await again.add(bytes('kept'), { seed: kept.seed })).entry, kept.entry);
  assert.equal(t.rows.size, 2);
  assert.notEqual((await again.add(bytes('kept'))).entry, kept.entry);
  serving.stop();
});

test('ten people use one link at once', async () => {
  const { t, made, serving } = await published();
  const forms = await Promise.all(Array.from({ length: 10 }, () => openForm(made.fragment, { timeoutMs: 20_000 })));
  await Promise.all(forms.map((f, i) => f.add(bytes(`answer ${i}`), { timeoutMs: 20_000 })));
  assert.deepEqual([...t.rows.values()].map((r) => r.text).sort(), Array.from({ length: 10 }, (_, i) => `answer ${i}`).sort());
  assert.equal(new Set([...t.rows.values()].map((r) => r.by)).size, 10);
  serving.stop();
});

test('nothing is held while a visitor types, and renaming the table in between changes nothing for them', async () => {
  const { t, ann, made } = await published();
  const form = await openForm(made.fragment, opts);
  await wait(200);
  ann.moved('Clients', 'Archive');
  ann.changed(PATH);
  await form.add(bytes('late'));
  assert.deepEqual(t.asked.at(-1), { op: 'add', path: 'Archive/Intake 2026.table', view: VIEW });
  assert.equal(t.rows.size, 1);
});

test('an answer whose reply was lost is tried again, and is there once', async () => {
  let cut = true;
  const sockets: RelaySocket[] = [];
  const t = table();
  const held = { socket: (url: string) => (sockets.push(new WebSocket(url) as unknown as RelaySocket), sockets.at(-1)!) };
  const ann = await member(ANN, t.host, held);
  const made = await ann.makeForm({ path: PATH, view: VIEW, expiresAt: null });
  await ann.serveForm(made);
  const form = await openForm(made.fragment, opts);
  // Saved, and then the connection goes before the visitor hears.
  t.state.lose = () => {
    if (!cut) return;
    cut = false;
    for (const s of sockets) s.close(1000);
  };
  const { seed: key, entry } = newAnswer();
  await form.add(bytes('once'), { seed: key, timeoutMs: 20_000 });
  assert.deepEqual([...t.rows.keys()], [entry]);
  assert.equal(t.asked.filter((a) => a.op === 'add').length, 2, 'asked twice, with the same entry');

  // Tried again by hand, with the same key.
  assert.equal((await form.add(bytes('once'), { seed: key })).entry, entry);
  assert.equal(t.rows.size, 1);
});

test('two members serve one link, and an entry sent to both arrives once', async () => {
  const t = table();
  const ann = await member(ANN, t.host);
  const made = await ann.makeForm({ path: PATH, view: VIEW, expiresAt: null });
  const first = (await ann.serveForm(made))!;
  const form = await openForm(made.fragment, opts);
  const { seed: key, entry } = newAnswer();
  await form.add(bytes('hello'), { seed: key });
  first.stop();
  // Ann is gone; Ben has the record, and serves it.
  const ben = await member(BEN, t.host);
  assert.ok(await ben.serveForm(made));
  assert.equal((await form.add(bytes('hello'), { seed: key })).entry, entry);
  assert.equal(t.rows.size, 1);
  assert.equal(text((await openForm(made.fragment, opts)).questions), '{"questions":["Name?"]}');
});

test('a device leaves an answer it is sending to another, and with no other the answer isn’t taken', async () => {
  const rows = new Map<string, string>();
  const own = new Set<string>();
  const seen: string[] = [];
  const on = (name: string, mine?: Set<string>): FormHost => ({
    form: async () => bytes('{}'),
    add: async (_path, _view, entry) => (rows.set(entry.id, name), 'added'),
    ...(mine ? { own: async (entry) => (seen.push(entry), mine.has(entry)) } : {}),
  });
  const ann = await member(ANN, on('ann', own));
  const made = await ann.makeForm({ path: PATH, view: VIEW, expiresAt: null });
  await ann.serveForm(made);

  // Only the sender's own device is there.
  const { seed: key, entry } = newAnswer();
  own.add(entry);
  const form = await openForm(made.fragment, opts);
  await assert.rejects(form.add(bytes('x'), { seed: key, timeoutMs: 4_000 }), fails('own'));
  assert.equal(rows.size, 0);
  assert.ok(seen.length > 0 && seen.every((e) => e === entry), 'asked by the answer’s id');

  // Somebody else's answer it takes as ever.
  const other = await form.add(bytes('y'), { timeoutMs: 8_000 });
  assert.equal(rows.get(other.entry), 'ann');

  // Ben's device is there too: every one of Ann's own goes to him, whichever is met first.
  const ben = await member(BEN, on('ben'));
  await ben.serveForm(made);
  assert.equal((await form.add(bytes('x'), { seed: key, timeoutMs: 20_000 })).entry, entry);
  for (let i = 0; i < 4; i++) {
    const next = newAnswer();
    own.add(next.entry);
    await (await openForm(made.fragment, opts)).add(bytes('x'), { seed: next.seed, timeoutMs: 20_000 });
  }
  for (const id of own) assert.equal(rows.get(id), 'ben');
});

test('a visitor’s clock can be days out, and nothing sent says what it reads', async () => {
  const { t, made, serving, link } = await published({}, Math.floor(Date.now() / 1000) * 1000 + 3_600_000);
  for (const off of [3 * 86_400_000 + 13_000, -3 * 86_400_000 - 13_000]) {
    const form = await openForm(made.fragment, { ...opts, now: () => Date.now() + off });
    await form.add(bytes(`${off}`), { timeoutMs: 20_000 });
  }
  assert.equal(t.rows.size, 2);
  serving.stop();
  await wait(300);

  // A member whose clock is a year behind, by hand: everything the visitor signs is dated by that clock.
  const theirs = Date.now() - 365 * 86_400_000;
  const heard: { header: Header; data: Uint8Array }[] = [];
  const met = meetAt({ url: link.relay, keyPair: keyPairFromSeed(new Uint8Array(b4a.from(made.host, 'hex'))), key: made.meet, role: 'host', timeoutMs: 8_000 }).then((conn) => {
    conn!.on('error', () => {});
    const channel = Protomux.from(conn!).createChannel({ protocol: FORM_PROTOCOL })!;
    const message = channel.addMessage({
      encoding: c.raw,
      onmessage: (b: Uint8Array) => {
        const said = unframe(b4a.from(b));
        heard.push(said);
        if (said.header.t === 'link?') message.send(frame({ t: 'link', expiresAt: null }, made.grant));
        else if (said.header.t === 'hello') message.send(frame({ t: 'member', now: theirs }, new Uint8Array(0)));
        else message.send(frame({ t: 'form' }, bytes('{}')));
      },
    });
    channel.open();
  });
  const visiting = openForm(made.fragment, { ...opts, now: () => Date.now() + 98_765_000 });
  await met;
  await visiting;
  const asked = heard.find((h) => h.header.t === 'form')!;
  const checker = await formChecker({ rootDid: didFromPublicKey(link.host) as Did, share: link.id, guest: made.guest, grant: made.grant, expiresAt: made.expiresAt });
  const inv = new Uint8Array(b4a.from(asked.header.inv as string, 'base64'));
  // Taken only by a clock that reads what the member's does.
  assert.equal((await checker.form(inv, made.guest, theirs - 300_000)).ok, false);
  assert.equal((await checker.form(inv, made.guest, theirs + 300_000)).ok, false);
  assert.deepEqual(await checker.form(inv, made.guest, theirs), { ok: true });
  // The visitor's own delegation ends when the link does, and not at a time counted from its clock.
  const asker = await asVisitor({ grant: made.grant, guestSeed: link.guestSeed, visitorSeed: seed(9), share: link.id });
  assert.equal(asker.chain.at(-1)!.expiration, made.expiresAt! / 1000);
});

test('closed, expired, and turned off: before opening, and between opening and sending', async () => {
  const { t, made, serving } = await published();
  const form = await openForm(made.fragment, opts);
  t.state.closed = true;
  // The host's own flag: the link stays on, and says so to whoever comes.
  await assert.rejects(form.add(bytes('x')), fails('closed'));
  await assert.rejects(openForm(made.fragment, opts), fails('closed'));
  t.state.closed = false;
  serving.revoked();
  await assert.rejects(form.add(bytes('x')), fails('revoked'));
  await assert.rejects(openForm(made.fragment, opts), fails('revoked'));
  assert.equal(t.rows.size, 0);

  const short = await published({}, Math.floor(Date.now() / 1000) * 1000 + 3_000);
  const late = await openForm(short.made.fragment, opts);
  await wait(3_100);
  await assert.rejects(late.add(bytes('x')), fails('expired'));
  // The visitor's clock says otherwise: the member's decides.
  await assert.rejects(openForm({ ...short.link, expiresAt: null }, { timeoutMs: 2_000 }), (e) => ['expired', 'offline'].includes((e as FormUnavailable).reason));
});

test('turned off in the middle of a connection: the log’s revocation stops the next thing asked on it', async () => {
  const revoked = new Set<string>();
  const { t, ann, made, link } = await published({ isRevoked: (cid) => revoked.has(cid) });
  const visitor = seed(50);
  const one = await letIn(link, visitor);
  const bytesOf = bytes('x');
  const invocation = await addRequest(one.asker, link.id, bytesOf);
  for (const d of await Promise.all(containerDecode(made.grant).map(readDelegation))) if (d.audience === made.guest) revoked.add(d.cid);
  assert.equal((await ann.formRevocations(made)).length, 2);
  const said = one.next();
  one.send({ t: 'add', inv: b64(invocation) }, bytesOf);
  assert.deepEqual((await said)?.header, { t: 'no', reason: 'revoked' });
  assert.equal(t.rows.size, 0);
});

test('one connection takes one request, and a copied one is refused on the next', async () => {
  const { t, link } = await published();
  const visitor = seed(51);
  const answer = bytes('mine');
  const one = await letIn(link, visitor);
  const invocation = await addRequest(one.asker, link.id, answer);
  let said = one.next();
  one.send({ t: 'add', inv: b64(invocation), puzzle: (await one.solved()) }, answer);
  assert.equal((await said)?.header.t, 'added');
  one.send({ t: 'add', inv: b64(await addRequest(one.asker, link.id, answer)), puzzle: (await one.solved()) }, answer);
  await wait(200);
  assert.equal(one.heard.length, 2, 'nothing more is answered');
  one.close();

  const two = await letIn(link, visitor);
  said = two.next();
  two.send({ t: 'add', inv: b64(invocation), puzzle: (await two.solved()) }, answer);
  assert.deepEqual((await said)?.header, { t: 'no', reason: 'refused' });
  assert.equal(t.rows.size, 1);
});

test('a form link asks for nothing else: no listing, reading, writing or renaming', async () => {
  const { link, made } = await published();
  // connect() won't open it, as text or by hand.
  await assert.rejects(connect(made.fragment, { timeoutMs: 1_000 }), /opens a form/);
  for (const op of ['list', 'read', 'size', 'stamp', 'write', 'rename', 'mkdir', 'remove', 'req']) {
    const one = await letIn(link, null);
    const said = one.next();
    const inv = b64(await formRequest(one.asker, link.id));
    one.send({ t: op, op, path: PATH, from: PATH, to: 'x', n: 1, inv });
    assert.deepEqual((await said)?.header, { t: 'no', reason: 'refused' }, op);
  }
  // The share protocol isn't there to be asked.
  const files = await raw(link, link.guestSeed, SHARE_PROTOCOL);
  files.send({ t: 'hello', id: link.id }, helloOf(await asLink(link.grant!, link.guestSeed)));
  await wait(400);
  assert.deepEqual(files.heard, []);
  files.close();
  // The link's key asks for questions and not to add; a visitor's the other way round.
  const guest = await letIn(link, null);
  const added = guest.next();
  guest.send({ t: 'add', inv: b64(await formRequest(guest.asker, link.id)) }, bytes('x'));
  assert.deepEqual((await added)?.header, { t: 'no', reason: 'refused' });
});

test('what crosses the wire says nothing of the table, the file, the view, or anyone else', async () => {
  const { t, link, made, ann } = await published({ online: () => 17 });
  // Other answers are there already, and the host fails with words of its own.
  const before = await openForm(made.fragment, opts);
  const first = newAnswer();
  await before.add(bytes('somebody’s private answer'), { seed: first.seed });
  t.rows.get(first.entry)!.by = didFromSeed(seed(61)) as Did;

  const frames: { header: Header; data: Uint8Array }[] = [];
  const questions = await letIn(link, null);
  let said = questions.next();
  questions.send({ t: 'form', inv: b64(await formRequest(questions.asker, link.id)) });
  await said;
  ann.changed(PATH);
  ann.moved(PATH, 'Elsewhere.table');
  await wait(200);
  frames.push(...questions.heard);
  questions.close();
  const visitor = await letIn(link, first.seed);
  said = visitor.next();
  visitor.send({ t: 'add', inv: b64(await addRequest(visitor.asker, link.id, bytes('x'))), puzzle: (await visitor.solved()) }, bytes('x'));
  await said;
  frames.push(...visitor.heard);

  // The challenge with each `member` is the only field more: its parameters, and nothing in them but the work and what it's for.
  const challenges = frames.flatMap((f) => (f.header.t === 'member' ? [f.header.puzzle as PuzzleChallenge] : []));
  assert.equal(challenges.length, 2);
  for (const ch of challenges) {
    assert.deepEqual(Object.keys(ch).sort(), ['parameters', 'signature']);
    assert.deepEqual(Object.keys(ch.parameters).sort(), ['algorithm', 'cost', 'data', 'expiresAt', 'keyLength', 'keyPrefix', 'keySignature', 'memoryCost', 'nonce', 'parallelism', 'salt']);
    // Named for the link and a tag of the serving device, never its DID.
    assert.match(String((ch.parameters.data as { purpose: string }).purpose), new RegExp(`^form:${link.id}:[0-9a-f]{16}$`));
    assert.equal(JSON.stringify(ch).includes(didFromSeed(ANN)), false);
  }
  // The member's time, to the minute: nothing finer of its clock.
  const times = frames.flatMap((f) => (f.header.t === 'member' ? [f.header.now as number] : []));
  assert.ok(times.length === 2 && times.every((at) => at % 60_000 === 0));
  const bare = frames.map(({ header: { puzzle: _puzzle, now: _now, ...rest } }) => rest);
  assert.deepEqual(bare, [{ t: 'member' }, { t: 'form' }, { t: 'member' }, { t: 'no', reason: 'invalid' }], 'and not one field more');
  assert.equal(text(frames[1]!.data), '{"questions":["Name?"]}');
  const everything = [...frames.map((f) => `${JSON.stringify(f.header)}\n${text(f.data)}`), made.fragment, ...containerDecode(link.grant!).map((d) => text(d))].join('\n');
  for (const secret of [PATH, 'Clients', 'Intake', 'Elsewhere', VIEW, 'private answer', first.entry, didFromSeed(first.seed)]) {
    assert.equal(everything.includes(secret), false, secret);
  }
  assert.equal(t.rows.size, 1);
  // What it does learn: the link's own key and the link's guest key. Never the workspace, or who made or serves it
  // (workspace-protocol#213).
  const named = new Set((await Promise.all(containerDecode(link.grant!).map(readDelegation))).flatMap((d) => [d.issuer, d.audience]));
  assert.deepEqual([...named].sort(), [didFromPublicKey(link.host), made.guest].sort());
  for (const who of [didFromSeed(ROOT), didFromSeed(ANN)]) assert.equal(everything.includes(who), false, who);
});

test('what the application throws, or takes too long over, is never said', async () => {
  const t = table();
  const failing: FormHost = { form: async () => Promise.reject(new Error(`${PATH} has 41 rows`)), add: async () => `${PATH} is full` as FormAdded };
  const ann = await member(ANN, failing, { formTimings: { answerMs: 300 } });
  const made = await ann.makeForm({ path: PATH, view: VIEW, expiresAt: null });
  await ann.serveForm(made);
  const link = { ...decodeFormLink(made.fragment), grant: made.grant, expiresAt: made.expiresAt };
  const one = await letIn(link, null);
  let said = one.next();
  one.send({ t: 'form', inv: b64(await formRequest(one.asker, link.id)) });
  assert.deepEqual((await said)?.header, { t: 'no', reason: 'unavailable' });
  const two = await letIn(link, seed(61));
  said = two.next();
  two.send({ t: 'add', inv: b64(await addRequest(two.asker, link.id, bytes('x'))), puzzle: (await two.solved()) }, bytes('x'));
  assert.deepEqual((await said)?.header, { t: 'no', reason: 'unavailable' });

  failing.form = () => new Promise(() => {});
  const three = await letIn(link, null);
  said = three.next();
  three.send({ t: 'form', inv: b64(await formRequest(three.asker, link.id)) });
  assert.deepEqual((await said)?.header, { t: 'no', reason: 'unavailable' });
  failing.form = t.host.form;
  assert.ok(await openForm(made.fragment, opts), 'and the link goes on working');
});

test('a stranger, the relay’s operator, or another holder of the link posing as a member is sent nothing that was typed', async () => {
  const { ann, made, link } = await published();
  const form = await openForm(made.fragment, opts);
  await ann.close();
  const impostor = seed(99);
  const did = didFromSeed(impostor) as Did;
  const root = didFromSeed(ROOT) as Did;
  const linkKey = await principalFromSeed(link.guestSeed);
  const grant = await Promise.all(containerDecode(link.grant!).map(readDelegation));
  const toLink = grant.find((d) => d.audience === linkKey.did() && d.cmd === SHARE_ADD)!;
  // Everything somebody with the link could show.
  const proofs: [string, Uint8Array, Uint8Array][] = [
    ['nothing', new Uint8Array(0), impostor],
    ['the link’s own grant', link.grant!, impostor],
    ['the member’s chain, which names the member', containerEncode(grant.filter((d) => d.audience !== linkKey.did()).map((d) => d.bytes), 'bytes'), impostor],
    ['the link’s grant, as the link’s key', containerEncode(grant.filter((d) => d !== grant.find((g) => g.audience === linkKey.did() && g.cmd !== SHARE_ADD)).map((d) => d.bytes), 'bytes'), link.guestSeed],
    [
      'the link’s grant delegated on to itself',
      containerEncode(
        [...grant.filter((d) => d.audience !== linkKey.did()), toLink, await delegate({ issuer: linkKey, audience: did, subject: root, cmd: SHARE_ADD, policy: [['==', '.share', link.id]] })].map((d) => d.bytes),
        'bytes',
      ),
      impostor,
    ],
    ['a workspace of its own', containerEncode([(await delegate({ issuer: await principalFromSeed(impostor), audience: did, subject: did, cmd: '/workspace' })).bytes], 'bytes'), impostor],
  ];
  for (const [name, proof, keySeed] of proofs) {
    const heard: string[] = [];
    let running = true;
    const posing = (async () => {
      while (running) {
        // Hosting the link's meeting needs its own key (workspace-protocol#213): a host without it is turned away
        // by the relay, and one that waits as a plain `serve` never meets a form's visitors.
        for (const role of ['host', 'serve'] as const) {
        const conn = await meetAt({ url: relay.url, keyPair: keyPairFromSeed(keySeed), key: made.meet, role, timeoutMs: 700 });
        if (!conn) continue;
        conn.on('error', () => {});
        const channel = Protomux.from(conn).createChannel({ protocol: FORM_PROTOCOL })!;
        const message = channel.addMessage({
          encoding: c.raw,
          onmessage: (b: Uint8Array) => {
            heard.push(unframe(b).header.t);
            message.send(frame({ t: 'member' }, proof));
          },
        });
        channel.open();
        }
      }
    })();
    await assert.rejects(form.add(bytes('my address'), { timeoutMs: 1_500 }), fails('offline'), name);
    running = false;
    await posing;
    assert.deepEqual(heard, [], `${name}: never met by a visitor, so it heard nothing at all`);
  }
});

test('an edit link’s holder can’t pose as a member either', async () => {
  const { checkMember, issueGuestGrant, SHARE_EDIT } = await import('@workspace.sh/workspace/share');
  const guestSeed = seed(70);
  const guest = didFromSeed(guestSeed) as Did;
  const grant = await issueGuestGrant({ member: await principalFromSeed(ANN), membership: await membership(ANN), rootDid: didFromSeed(ROOT) as Did, guest, share: 's', access: 'edit', expiresAt: null });
  const all = await Promise.all(containerDecode(grant).map(readDelegation));
  const edit = containerEncode(all.filter((d) => d.audience !== guest || d.cmd === SHARE_EDIT).map((d) => d.bytes), 'bytes');
  const checked = await checkMember(edit, { peer: guest, rootDid: didFromSeed(ROOT) as Did, cmd: SHARE_EDIT });
  assert.equal(checked.ok, false);
  assert.match(checked.ok ? '' : checked.error, /polic|argument/i);
});

// The proof of work on answers (workspace-protocol#181).

test('an answer with no solution to the member’s challenge is refused, and nothing is added', async () => {
  const { t, link } = await published();
  const one = await letIn(link, seed(70));
  const said = one.next();
  one.send({ t: 'add', inv: b64(await addRequest(one.asker, link.id, bytes('x'))) }, bytes('x'));
  assert.deepEqual((await said)?.header, { t: 'no', reason: 'puzzle' });
  assert.equal(t.rows.size, 0);
});

test('a solution is taken once: sent again on another connection, it is refused', async () => {
  const { t, link } = await published();
  const one = await letIn(link, seed(71));
  const proof = (await one.solved());
  let said = one.next();
  one.send({ t: 'add', inv: b64(await addRequest(one.asker, link.id, bytes('a'))), puzzle: proof }, bytes('a'));
  assert.equal((await said)?.header.t, 'added');
  one.close();
  const two = await letIn(link, seed(71));
  said = two.next();
  two.send({ t: 'add', inv: b64(await addRequest(two.asker, link.id, bytes('b'))), puzzle: proof }, bytes('b'));
  assert.deepEqual((await said)?.header, { t: 'no', reason: 'puzzle' });
  assert.equal(t.rows.size, 1);
});

test('a solution to an expired challenge is refused', async () => {
  const { t, link } = await published({ formPuzzle: { ttlS: 1 } });
  const one = await letIn(link, seed(72));
  const proof = (await one.solved());
  await wait(2_100);
  const said = one.next();
  one.send({ t: 'add', inv: b64(await addRequest(one.asker, link.id, bytes('x'))), puzzle: proof }, bytes('x'));
  assert.deepEqual((await said)?.header, { t: 'no', reason: 'puzzle' });
  assert.equal(t.rows.size, 0);
});

test('a page solves the challenge given with the questions while the form is filled in, and its answer is taken', async () => {
  const { t, made } = await published();
  const form = await openForm(made.fragment, opts);
  assert.ok(form.puzzle, 'the questions come with a challenge');
  // What ALTCHA's widget hands the page, made here the same way.
  const payload = puzzlePayload(form.puzzle!, (await solvePuzzle(form.puzzle!))!);
  const { entry } = await form.add(bytes('{"Name":"Ana"}'), { puzzle: payload });
  assert.deepEqual([...t.rows.keys()], [entry]);
});

test('a challenge the page has no solution for is given to the page’s own solver (its widget), and the answer taken', async () => {
  const { t, made } = await published();
  const asked: string[] = [];
  const form = await openForm(made.fragment, {
    ...opts,
    solvePuzzle: async (challenge) => {
      asked.push(challenge.parameters.nonce);
      return puzzlePayload(challenge, (await solvePuzzle(challenge))!);
    },
  });
  const { entry } = await form.add(bytes('{"Name":"Ben"}'));
  assert.equal(asked.length, 1, 'the challenge of the connection that sent it');
  assert.deepEqual([...t.rows.keys()], [entry]);
});

test('a slow device’s check goes on between tries: the next one waits for it, and none is begun again', async () => {
  const { t, made } = await published({ formTimings: { requestMs: 300 } });
  let begun = 0;
  const slow = { ms: 2_500 };
  const form = await openForm(made.fragment, {
    ...opts,
    solvePuzzle: async (challenge) => {
      begun++;
      await wait(slow.ms);
      return puzzlePayload(challenge, (await solvePuzzle(challenge))!);
    },
  });
  const { seed: key, entry } = newAnswer();
  const from = Date.now();
  // The member lets the connection go long before the check is done; the try ends with its own time, and says why.
  await assert.rejects(form.add(bytes('slow'), { seed: key, timeoutMs: 1_000 }), fails('checking'));
  await assert.rejects(form.add(bytes('slow'), { seed: key, timeoutMs: 500 }), fails('checking'));
  assert.equal(t.rows.size, 0);
  await form.add(bytes('slow'), { seed: key, timeoutMs: 8_000 });
  assert.equal(begun, 1);
  assert.ok(Date.now() - from < slow.ms * 2, 'one check’s time, not two');
  assert.deepEqual([...t.rows.keys()], [entry]);
  // Taken once: the next answer has a check of its own.
  slow.ms = 0;
  await form.add(bytes('another'));
  assert.equal(begun, 2);
  assert.equal(t.rows.size, 2);
});

test('a page’s widget still working when the answer is sent is waited for', async () => {
  const { t, made } = await published({ formTimings: { requestMs: 200 } });
  let begun = 0;
  const form = await openForm(made.fragment, { ...opts, solvePuzzle: async () => (begun++, undefined) });
  const payload = wait(600).then(async () => puzzlePayload(form.puzzle!, (await solvePuzzle(form.puzzle!))!));
  await assert.rejects(form.add(bytes('early'), { puzzle: payload, timeoutMs: 100 }), fails('checking'));
  await form.add(bytes('early'));
  assert.equal(begun, 0);
  assert.equal(t.rows.size, 1);
});

test('a member that asks for no proof of work (one from before) takes answers as it did, from new pages and old', async () => {
  const { t, made, link } = await published({ formPuzzle: false });
  // A new page: it finds no challenge, and sends none.
  const form = await openForm(made.fragment, opts);
  assert.equal(form.puzzle, null);
  await form.add(bytes('new page'));
  // An old page, by hand: no puzzle field at all.
  const one = await letIn(link, seed(73));
  const said = one.next();
  one.send({ t: 'add', inv: b64(await addRequest(one.asker, link.id, bytes('old page'))) }, bytes('old page'));
  assert.equal((await said)?.header.t, 'added');
  assert.equal(t.rows.size, 2);
});

test('a Viewer makes no form link, and serves none', async () => {
  const t = table();
  const held = await membership(BEN, 'viewer');
  const viewer = await member(BEN, t.host, { membership: () => held });
  await assert.rejects(viewer.makeForm({ path: PATH, view: VIEW, expiresAt: null }), /only someone who can edit/);
  const { made, serving } = await published();
  serving.stop();
  assert.equal(await viewer.serveForm(made), null);
  const silent = await member(BEN, t.host, { forms: undefined });
  assert.equal(await silent.serveForm(made), null, 'nor does a device whose application doesn’t answer for forms');
});

test('the link is made again from its record, by the device that made it', async () => {
  const { ann, made, serving } = await published();
  serving.stop();
  assert.equal(ann.formAgain(made), made.fragment);
  const ben = await member(BEN, table().host);
  assert.equal(ben.formAgain(made), null);
  assert.ok(made.fragment.length < 2_600, `${made.fragment.length} characters`);
});

test('a form link names its own key, never the workspace or a member: nothing in it leads to the workspace’s topic', async () => {
  const { made, link } = await published();
  const root = publicKeyFromDid(didFromSeed(ROOT) as Parameters<typeof publicKeyFromDid>[0]);
  const ann = keyPairFromSeed(ANN).publicKey;
  assert.ok(!b4a.equals(link.host, root), 'not the workspace’s root key');
  assert.ok(!b4a.equals(link.host, ann), 'nor the key of the member who made it');
  // The key the link carries is the one its record keeps the secret half of, and its meeting is committed to it.
  assert.ok(b4a.equals(link.host, keyPairFromSeed(b4a.from(made.host, 'hex')).publicKey));
  assert.equal(made.meet, hostedMeetKey(link.host));
  // Its grant comes from that key alone: no delegation in it is issued by the workspace or a member.
  const issuers = new Set((await Promise.all(containerDecode(made.grant).map(readDelegation))).map((d) => d.issuer));
  assert.deepEqual([...issuers], [didFromPublicKey(link.host)]);
});

test('a flooded link stays slow for itself alone: others are answered, files too', async () => {
  const t = table();
  const ann = await member(ANN, t.host, { waitMs: 10_000 });
  const make = async () => {
    const made = await ann.makeForm({ path: PATH, view: VIEW, expiresAt: null });
    await ann.serveForm(made);
    return made;
  };
  const flooded = [await make(), await make(), await make()];
  const quiet = await make();
  const file = await ann.share({ paths: ['plan.md'], access: 'view', expiresAt: null });
  // Connections that say nothing, as many as they can get, on three links.
  const sockets: WebSocket[] = [];
  let paired = 0;
  for (const { meet } of flooded) {
    for (let i = 0; i < 14; i++) {
      const ws = new WebSocket(`${relay.url}/v1/visit/${meet}`);
      ws.onmessage = (e) => void (e.data === 'paired' && paired++);
      ws.onerror = () => {};
      sockets.push(ws);
    }
  }
  await wait(800);
  assert.ok(paired >= 3 && paired <= 3 * FORM_CONNECTIONS, `${paired} places taken`);
  assert.ok(paired <= 3 + FORM_POOL, 'one for each link, and the four they share');
  const started = Date.now();
  const form = await openForm(quiet.fragment, opts);
  await form.add(bytes('fine'), opts);
  const files = await connect(file.fragment, { timeoutMs: 5_000 });
  files.close();
  assert.ok(Date.now() - started < 3_000, `${Date.now() - started} ms`);
  assert.equal(t.rows.size, 1);
  for (const ws of sockets) ws.close();
});

test('any member that edits can tell the relay a link is off, and then nobody holding its key answers it', async () => {
  const { t, made } = await published();
  const ben = await member(BEN, t.host);
  assert.equal(await ben.turnLinkOff(made), true);
  await assert.rejects(openForm(made.fragment, opts), fails('revoked'));
});

test('one address at the relay’s limit can’t keep visitors off a link by saying hello and stalling', async () => {
  const { link, made } = await published();
  let stop = false;
  const held: Array<{ close(): void }> = [];
  // Two a second: the most the deployed relay takes from one address.
  const attacker = (async () => {
    while (!stop) {
      void letIn(link, null).then((one) => held.push(one), () => {});
      await wait(500);
    }
  })();
  try {
    await wait(16_000);
    for (let i = 0; i < 3; i++) await openForm(made.fragment, { timeoutMs: 6_000 });
  } finally {
    stop = true;
    await attacker;
    for (const one of held) one.close();
  }
});

test('a visitor that sends too much, stalls, or says nothing is let go', async () => {
  const { link, serving } = await published({ formTimings: { helloMs: 300, requestMs: 300, leaveMs: 300 } });
  const silent = await raw(link, link.guestSeed);
  assert.deepEqual((await silent.next())?.header, { t: 'no', reason: 'unavailable' });
  await silent.gone;
  const idle = await letIn(link, null);
  assert.deepEqual((await idle.next())?.header, { t: 'no', reason: 'unavailable' });
  await idle.gone;
  const loud = await raw(link, link.guestSeed);
  const chunk = new Uint8Array(200_000);
  for (let i = 0; i < 5; i++) loud.conn.write(chunk);
  await loud.gone;
  serving.stop();
});

test('the questions come from one member and the answer goes to another, whose own challenge is solved', async () => {
  const { t, ann, made, serving } = await published();
  const form = await openForm(made.fragment, opts);
  const prepared = puzzlePayload(form.puzzle!, (await solvePuzzle(form.puzzle!))!);
  serving.stop();
  await ann.close();
  const ben = await member(BEN, t.host);
  assert.ok(await ben.serveForm(made));
  await form.add(bytes('once'), { ...opts, puzzle: prepared });
  assert.equal(t.rows.size, 1);
});

test('a check that takes longer than a member waits is finished, and the answer taken on the next try', async () => {
  const { t, made } = await published({ formTimings: { requestMs: 300 } });
  let solves = 0;
  const form = await openForm(made.fragment, {
    ...opts,
    solvePuzzle: async (challenge) => {
      solves++;
      await wait(1_200);
      return puzzlePayload(challenge, (await solvePuzzle(challenge))!);
    },
  });
  await form.add(bytes('slow'), { timeoutMs: 30_000 });
  assert.equal(t.rows.size, 1);
  assert.equal(solves, 1, 'worked out once, however many connections it took');
});

// A device with as many visitors as it takes says so, and they wait their turn.

test('more people than a device takes at once are told it is busy, wait their turn, and every answer is added once', async () => {
  const { t, link, made } = await published({ formPuzzle: false });
  // Every place on the link, held by visitors who say hello and then nothing.
  const holding = [];
  for (let i = 0; i < FORM_CONNECTIONS; i++) holding.push(await letIn(link, null));
  const told: boolean[] = [];
  const sending = Array.from({ length: 6 }, async (_, i) => {
    const form = await openForm(made.fragment, { timeoutMs: 1_500, onQueued: (q) => told.push(q) });
    return form.add(bytes(`answer ${i}`), { timeoutMs: 1_500 });
  });
  const all = Promise.all(sending);
  await wait(2_500);
  assert.ok(told.filter(Boolean).length === 6, `${told.length} told, past the time each gives a device that isn't there`);
  assert.equal(t.rows.size, 0);
  for (const one of holding) one.close();
  await all;
  assert.equal(told.filter((q) => !q).length, told.filter(Boolean).length, 'and told once it was let in');
  assert.deepEqual([...t.rows.values()].map((r) => r.text).sort(), Array.from({ length: 6 }, (_, i) => `answer ${i}`));
});

test('a visitor that waits for its turn gives up in the end, saying it was busy, and one with nobody there says so', async () => {
  const { link, made, serving } = await published({ formPuzzle: false });
  const holding = [];
  for (let i = 0; i < FORM_CONNECTIONS; i++) holding.push(await letIn(link, null));
  await assert.rejects(openForm(made.fragment, { timeoutMs: 1_000, queueMs: 1_500 }), fails('busy'));
  for (const one of holding) one.close();
  serving.stop();
  await wait(100);
  await assert.rejects(openForm(made.fragment, { timeoutMs: 1_000 }), fails('offline'));
});

// The second, harder proof of work.

/** A form that asks for it, as an application would say. */
const strict = (t: ReturnType<typeof table>): FormHost => ({ ...t.host, add: async (path, view, entry) => (entry.extra ? t.host.add(path, view, entry) : 'extra') });
const small = { formExtra: { work: { min: 4, max: 6 } }, formPuzzle: { work: { min: 1, max: 2 } } };
const solved = async (challenge: PuzzleChallenge) => puzzlePayload(challenge, (await solvePuzzle(challenge, 2_000))!);

async function asksMore(over: Partial<SharingOptions> = {}) {
  const t = table();
  const ann = await member(ANN, strict(t), { ...small, ...over });
  const made = await ann.makeForm({ path: PATH, view: VIEW, expiresAt: null });
  await ann.serveForm(made);
  return { t, ann, made };
}

test('a form that asks for the second proof refuses an answer without it, whatever sent it, and takes one with it', async () => {
  const { t, made } = await asksMore();
  const form = await openForm(made.fragment, opts);
  const { seed: key, entry } = newAnswer();
  await assert.rejects(form.add(bytes('hello'), { ...opts, seed: key, solveExtra: false }), fails('extra'));
  assert.equal(t.rows.size, 0);
  const extra = await solved(await form.extraPuzzle(entry));
  await form.add(bytes('hello'), { ...opts, seed: key, extra, solveExtra: false });
  assert.equal(t.rows.size, 1);
});

test('its solution is for one answer: another answer sent with it is refused', async () => {
  const { t, made } = await asksMore();
  const form = await openForm(made.fragment, opts);
  const extra = await solved(await form.extraPuzzle(newAnswer().entry));
  await assert.rejects(form.add(bytes('another'), { ...opts, extra, solveExtra: false }), fails('extra'));
  // Nor is the first proof taken in its place.
  const first = await solved(form.puzzle!);
  await assert.rejects(form.add(bytes('another'), { ...opts, extra: first, solveExtra: false }), fails('extra'));
  assert.equal(t.rows.size, 0);
});

test('a visitor that isn’t a page works it out by itself, and any device serving the link takes it', async () => {
  const { t, made } = await asksMore();
  const form = await openForm(made.fragment, opts);
  const { seed: key, entry } = newAnswer();
  const extra = await solved(await form.extraPuzzle(entry));
  // The device that set it goes, and another takes the answer.
  await open.at(-1)!.close();
  const ben = await member(BEN, strict(t), small);
  await ben.serveForm(made);
  await form.add(bytes('to Ben'), { ...opts, seed: key, extra, solveExtra: false });
  await form.add(bytes('by itself'), opts);
  assert.deepEqual([...t.rows.values()].map((r) => r.text).sort(), ['by itself', 'to Ben']);
});
