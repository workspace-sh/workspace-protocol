// A form link's grant and the requests under it, as UCAN 1.0
// (docs/network/live-share.md, "Forms"): which keys may ask for what, and that
// nothing else passes.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  chainFor,
  checkInvocation,
  containerDecode,
  containerEncode,
  delegate,
  invocationContainer,
  invoke,
  principalFromSeed,
  readChains,
  readDelegation,
  replayStore,
  type Delegated,
  type Did,
  type Policy,
  type Principal,
} from '@workspace.sh/ucan-boundary';

import {
  SHARE_ADD,
  SHARE_FORM,
  addRequest,
  asLink,
  asVisitor,
  formChecker,
  formRequest,
  formRoot,
  helloOf,
  issueFormGrant,
  type FormAsker,
} from '../src/share/form-grant.ts';
import { checkGuestRequest, guestRequest, issueGuestGrant } from '../src/share/grant.ts';
import { KNOWN_RELAYS, connect, decodeFormLink, decodeShareLink, encodeFormLink, formMeetOf, isFormLink, shareUrl } from '../src/share/index.ts';
import { answerIdOf } from '../src/share/answer.ts';
import { keyPairFromSeed, publicKeyFromDid } from '@workspace.sh/p2p-runtime';

const seed = (n: number) => new Uint8Array(32).fill(n);
const SHARE = 's1';

const ANSWER = new Uint8Array([1, 2, 3]);
const policy: Policy = [['==', '.share', SHARE]];

async function setup(over: { expiresAt?: number | null; cmds?: string[] } = {}) {
  const root = await principalFromSeed(seed(1));
  const member = await principalFromSeed(seed(2));
  const link = await principalFromSeed(seed(3));
  const held = await Promise.all(
    (over.cmds ?? ['/workspace/files']).map((cmd) => delegate({ issuer: root, audience: member.did(), subject: root.did(), cmd })),
  );
  const expiresAt = over.expiresAt === undefined ? null : over.expiresAt;
  const membership = containerEncode(held.map((d) => d.bytes), 'bytes');
  // The link's own key (workspace-protocol#213): the root of the form's grant. `ws` is the workspace's.
  const host = await principalFromSeed(seed(4));
  const grant = await issueFormGrant({ member, membership, rootDid: root.did(), host, guest: link.did(), share: SHARE, expiresAt });
  const record = { rootDid: host.did(), share: SHARE, guest: link.did(), grant, expiresAt };
  return { root: host, ws: root, member, link, membership, grant, record, guestSeed: seed(3) };
}

/** The answer the visitors here send: named by their key. */
const ENTRY = answerIdOf(keyPairFromSeed(seed(7)).publicKey);
const visitorOf = (s: { grant: Uint8Array; guestSeed: Uint8Array }, n = 7) => asVisitor({ grant: s.grant, guestSeed: s.guestSeed, visitorSeed: seed(n), share: SHARE });

/** An invocation put together by hand, as someone with the link and their own code could. */
const forged = async (key: Principal, proofs: readonly Delegated[], args: Record<string, unknown>, cmd = SHARE_ADD) =>
  invocationContainer(await invoke({ issuer: key, subject: proofs[0]!.subject as Did, cmd, args, proofs, ttl: 60 }));

test('a grant gives two commands and no more, whichever way the member holds them', async () => {
  for (const cmds of [['/workspace'], ['/workspace/files'], ['/workspace/files/read', '/workspace/files/edit', '/workspace/files/share']]) {
    const s = await setup({ cmds });
    const given = (await Promise.all(containerDecode(s.grant).map(readDelegation))).filter((d) => d.audience === s.link.did());
    assert.deepEqual(given.map((d) => d.cmd).sort(), [SHARE_ADD, SHARE_FORM]);
    for (const d of given) assert.deepEqual(d.policy, policy);
    assert.equal(await formRoot(s.grant, s.guestSeed), s.root.did());
    const chains = await readChains(s.grant);
    for (const cmd of ['/workspace/files/read', '/workspace/files/edit', '/workspace/files/share', '/workspace/files/edit/join']) {
      assert.equal(chainFor(chains, cmd), undefined, `${cmd} is not proven`);
    }
    assert.ok(chains.flat().every((d) => d.cmd !== '/workspace/files/share'), 'nor is a delegation the link has no use for passed on');
  }
});

test('who can’t add answers can’t make a form link: a Viewer, or someone who manages people only', async () => {
  for (const cmds of [['/workspace/files/read'], ['/workspace/manage'], ['/workspace/files/read', '/workspace/files/share']]) {
    await assert.rejects(setup({ cmds }), /only someone who can edit/);
  }
  // One who signs it anyway, with other code, has made a chain no member takes.
  const root = await principalFromSeed(seed(1));
  const viewer = await principalFromSeed(seed(2));
  const link = await principalFromSeed(seed(3));
  const held = await delegate({ issuer: root, audience: viewer.did(), subject: root.did(), cmd: '/workspace/files/read' });
  const made = await delegate({ issuer: viewer, audience: link.did(), subject: root.did(), cmd: SHARE_ADD, policy });
  const grant = containerEncode([held.bytes, made.bytes], 'bytes');
  const checker = await formChecker({ rootDid: root.did(), share: SHARE, guest: link.did(), grant, expiresAt: null });
  const visitor = await principalFromSeed(seed(7));
  const hop = await delegate({ issuer: link, audience: visitor.did(), subject: root.did(), cmd: SHARE_ADD, policy });
  const said = await checker.hello(containerEncode([held.bytes, made.bytes, hop.bytes], 'bytes'), visitor.did());
  assert.equal(said.ok, false);
});

test('the link’s key asks for the questions, a visitor’s adds, and not the other way round', async () => {
  const s = await setup();
  const checker = await formChecker(s.record);
  const link = await asLink(s.grant, s.guestSeed);
  const visitor = await visitorOf(s);
  assert.deepEqual(await checker.hello(helloOf(link), link.key.did()), { ok: true, op: 'form' });
  assert.deepEqual(await checker.hello(helloOf(visitor), visitor.key.did()), { ok: true, op: 'add' });
  assert.deepEqual(await checker.form(await formRequest(link, SHARE), link.key.did()), { ok: true });
  assert.deepEqual(await checker.add(await addRequest(visitor, SHARE, ANSWER), visitor.key.did(), ANSWER), { ok: true, entry: ENTRY });

  // The link's key holds the command to add, but everybody has that key: an answer needs its own signer.
  const own = (await readChains(s.grant)).find((c) => c.at(-1)!.cmd === SHARE_ADD)!;
  const args = { share: SHARE, entry: ENTRY, digest: await digestOf(ANSWER) };
  const direct = await checker.add(await forged(link.key, own, args), link.key.did(), ANSWER);
  assert.match(direct.ok ? '' : direct.error, /signed by a key the link delegated to/);
});

test('refused: a visitor’s delegation used by another key, widened, or passed one hop further', async () => {
  const s = await setup();
  const checker = await formChecker(s.record);
  const visitor = await visitorOf(s);
  const thief = await principalFromSeed(seed(8));
  const args = { share: SHARE, entry: ENTRY, digest: await digestOf(ANSWER) };
  const refused = async (name: string, asker: FormAsker, container: Uint8Array) => {
    const peer = asker.key.did();
    const hello = await checker.hello(helloOf(asker), peer);
    const add = await checker.add(container, peer, ANSWER);
    assert.deepEqual([hello.ok, add.ok], [false, false], name);
    assert.deepEqual([hello.ok ? '' : hello.reason, add.ok ? '' : add.reason], ['refused', 'refused'], name);
  };

  // Copied off the wire: the request and its chain name the visitor, not whoever is connected.
  await refused('reused', { key: thief, chain: visitor.chain }, await addRequest(visitor, SHARE, ANSWER));

  const above = visitor.chain.slice(0, -1);
  const hop = async (key: Principal, over: { cmd?: string; policy?: Policy }) =>
    delegate({ issuer: s.link, audience: key.did(), subject: s.root.did(), cmd: SHARE_ADD, policy, ...over });
  for (const [name, over] of [
    ['a wider command', { cmd: '/workspace/files/edit' }],
    ['another command', { cmd: SHARE_FORM }],
    ['no policy', { policy: [] }],
    ['another share', { policy: [['==', '.share', 's2']] }],
    ['a policy with more in it', { policy: [...policy, ['like', '.entry', '*']] }],
  ] as [string, { cmd?: string; policy?: Policy }][]) {
    const chain = [...above, await hop(thief, over)];
    // The library won't even sign a request some of these don't cover: the checks are made on one that does.
    const request = await forged(thief, [...above, await hop(thief, {})], args);
    const inv = containerDecode(request).find((t) => !containerDecode(helloOf({ key: thief, chain: [...above] })).some((d) => Buffer.compare(d, t) === 0))!;
    await refused(name, { key: thief, chain }, containerEncode([inv, ...chain.map((d) => d.bytes)], 'bytes'));
  }

  const further = await delegate({ issuer: visitor.key, audience: thief.did(), subject: s.root.did(), cmd: SHARE_ADD, policy });
  const long = [...visitor.chain, further];
  await refused('one hop further', { key: thief, chain: long }, await forged(thief, long, args));
  // UCAN itself allows it: the limit is this protocol's own.
  const plain = await checkInvocation(await forged(thief, long, args), { audience: s.root.did(), subject: s.root.did(), cmd: SHARE_ADD });
  assert.equal(plain.ok, true);
});

test('refused: other bytes than were signed, another share, an unreadable entry, more arguments, and a replay', async () => {
  const s = await setup();
  const checker = await formChecker(s.record);
  const visitor = await visitorOf(s);
  const peer = visitor.key.did();
  const digest = await digestOf(ANSWER);
  const why = async (container: Uint8Array, bytes = ANSWER) => {
    const said = await checker.add(container, peer, bytes);
    return said.ok ? 'ok' : `${said.reason}: ${said.error}`;
  };
  assert.match(await why(await addRequest(visitor, SHARE, ANSWER), new Uint8Array([1, 2, 4])), /refused: the answer is not the one/);
  assert.match(await why(await forged(visitor.key, visitor.chain, { share: SHARE, entry: ENTRY })), /refused/);
  assert.match(await why(await forged(visitor.key, visitor.chain, { share: SHARE, entry: ENTRY, digest, path: 'x.table' })), /refused: not the arguments/);
  for (const entry of ['short', '../../../etc/passwd', 'x'.repeat(65), 7, 'a b c d e f g h i j']) {
    assert.match(await why(await forged(visitor.key, visitor.chain, { share: SHARE, entry, digest })), /refused: the entry/, String(entry));
  }
  assert.match(await why(await forged(visitor.key, visitor.chain, { share: SHARE, entry: answerIdOf(keyPairFromSeed(seed(8)).publicKey), digest })), /refused: the entry’s id is not its signer’s/, 'somebody else’s');
  await assert.rejects(addRequest(visitor, 's2', ANSWER), /invalid arguments/i, 'the library won’t sign one for another share');
  const other = await formChecker({ ...s.record, share: 's2' });
  assert.equal((await other.add(await addRequest(visitor, SHARE, ANSWER), peer, ANSWER)).ok, false);

  const once = await addRequest(visitor, SHARE, ANSWER);
  assert.equal(await why(once), 'ok');
  assert.match(await why(once), /^refused/);
  // Trying again is a new invocation of the same entry: the application knows it has it.
  assert.equal(await why(await addRequest(visitor, SHARE, ANSWER)), 'ok');
});

test('time: the link’s end is "expired", a visitor’s wrong clock is "clock"', async () => {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const s = await setup({ expiresAt: now + 3_600_000 });
  const checker = await formChecker(s.record);
  const visitor = await visitorOf(s);
  const reason = async (at: number, request: Promise<Uint8Array>) => {
    const said = await checker.add(await request, visitor.key.did(), ANSWER, at);
    return said.ok ? 'ok' : said.reason;
  };
  const request = (at?: number) => addRequest(visitor, SHARE, ANSWER, at);
  assert.equal(await reason(now, request()), 'ok');
  assert.equal(await reason(now + 3_600_000, request()), 'expired');
  assert.equal(await checker.over(now + 3_600_000), 'expired');
  assert.equal(await reason(now + 300_000, request()), 'clock', 'five minutes behind');
  assert.equal(await reason(now - 300_000, request()), 'clock', 'five minutes ahead');
});

test('revoked: either of the link key’s two delegations stops all of it', async () => {
  const s = await setup();
  const tokens = await Promise.all(containerDecode(s.grant).map(readDelegation));
  // Two, both from the link's own key: no member's chain is in a form link's grant (workspace-protocol#213).
  assert.equal(tokens.length, 2);
  assert.ok(tokens.every((d) => d.issuer === s.root.did()));
  for (const gone of tokens) {
    const checker = await formChecker(s.record, { isRevoked: (cid) => cid === gone.cid });
    const link = await asLink(s.grant, s.guestSeed);
    const visitor = await visitorOf(s);
    assert.equal(await checker.over(), 'revoked');
    for (const asker of [link, visitor]) {
      const said = await checker.hello(helloOf(asker), asker.key.did());
      if (!said.ok) assert.equal(said.reason, 'revoked');
    }
    const added = await checker.add(await addRequest(visitor, SHARE, ANSWER), visitor.key.did(), ANSWER);
    if (!added.ok) assert.equal(added.reason, 'revoked');
  }
});

test('view and edit grants against the two commands: an edit grant covers adding, a view grant only seeing', async () => {
  const s = await setup();
  for (const [access, covers] of [
    ['view', { [SHARE_FORM]: true, [SHARE_ADD]: false }],
    ['edit', { [SHARE_FORM]: true, [SHARE_ADD]: true }],
  ] as ['view' | 'edit', Record<string, boolean>][]) {
    const grant = await issueGuestGrant({ member: s.member, membership: s.membership, rootDid: s.ws.did(), guest: s.link.did(), share: SHARE, access, expiresAt: null });
    const chains = await readChains(grant);
    for (const [cmd, held] of Object.entries(covers)) {
      const chain = chainFor(chains, cmd);
      assert.equal(chain !== undefined, held, `${access} ${cmd}`);
      if (chain === undefined) continue;
      const checked = await checkInvocation(await forged(s.link, chain, { share: SHARE }, cmd), { audience: s.ws.did(), subject: s.ws.did(), cmd });
      assert.equal(checked.ok, true, `${access} ${cmd}: ${checked.ok ? '' : checked.error}`);
    }
    // A form link's member takes neither: they aren't proofs its record holds.
    const checker = await formChecker(s.record);
    const chain = chainFor(chains, SHARE_FORM)!;
    assert.equal((await checker.hello(containerEncode(chain.map((d) => d.bytes), 'bytes'), s.link.did())).ok, false);
  }
  // And a form grant is no use where files are served: nothing in it proves reading or writing.
  for (const op of ['list', 'read', 'write', 'rename']) {
    await assert.rejects(guestRequest({ grant: s.grant, guestSeed: s.guestSeed, share: SHARE, op, path: 'a.table' }), /does not allow|can only view/);
    const chain = (await readChains(s.grant)).find((c) => c.at(-1)!.cmd === (op === 'list' || op === 'read' ? SHARE_FORM : SHARE_ADD))!;
    const asked = await forged(s.link, chain, { share: SHARE, path: 'a.table' }, chain.at(-1)!.cmd);
    const said = await checkGuestRequest(asked, { rootDid: s.ws.did(), guest: s.link.did(), share: SHARE, op, path: 'a.table', replayStore: replayStore() });
    assert.equal(said.ok, false, op);
  }
});

test('a delegation that isn’t the record’s is refused before its policy is evaluated', async () => {
  const s = await setup();
  const checker = await formChecker(s.record);
  const visitor = await principalFromSeed(seed(7));
  const pattern = `${'*a'.repeat(12)}b`;
  const extra = await delegate({ issuer: s.link, audience: visitor.did(), subject: s.root.did(), cmd: SHARE_ADD, policy: [...policy, ['like', '.entry', pattern]] });
  // Their own root, too, which needs nobody's link.
  const self = await delegate({ issuer: visitor, audience: visitor.did(), subject: visitor.did(), cmd: SHARE_ADD, policy: [['like', '.entry', pattern]] });
  const good = await visitorOf(s);
  const inv = containerDecode(await forged(good.key, good.chain, { share: SHARE, entry: 'a'.repeat(5_000), digest: await digestOf(ANSWER) }))
    .find((t) => !good.chain.some((d) => Buffer.compare(d.bytes, t) === 0))!;
  for (const bad of [extra, self]) {
    const started = performance.now();
    const container = containerEncode([inv, ...good.chain.map((d) => d.bytes), bad.bytes], 'bytes');
    const said = await checker.add(container, visitor.did(), ANSWER);
    const hello = await checker.hello(containerEncode([...good.chain.slice(0, -1).map((d) => d.bytes), bad.bytes], 'bytes'), visitor.did());
    assert.deepEqual([said.ok, hello.ok], [false, false]);
    assert.ok(performance.now() - started < 500, `${performance.now() - started} ms`);
  }
});

test('the link holds no path, name, view or device, and each opener refuses the other’s links', async () => {
  const s = await setup();
  const host = publicKeyFromDid(s.root.did() as Parameters<typeof publicKeyFromDid>[0]);
  const link = { relay: 'wss://relay.example.com', host, guestSeed: s.guestSeed, id: 'f'.repeat(32), meet: formMeetOf(host) };
  const value = encodeFormLink(link);
  // The relay's address written out, the link's own key, the seed and the id: 172 characters here, 133 on a relay every app knows.
  assert.equal(value.length, 172);
  assert.equal(encodeFormLink({ ...link, relay: KNOWN_RELAYS[0]! }).length, 133);
  const url = shareUrl('https://example.com/open', link);
  assert.equal(url, `https://example.com/open#share=${value}`);
  for (const text of [value, `#share=${value}`, url]) {
    const back = decodeFormLink(text);
    assert.deepEqual([...back.host], [...host]);
    assert.deepEqual({ ...back, host: [], guestSeed: [...back.guestSeed], meet: [...back.meet] }, { ...link, host: [], guestSeed: [...link.guestSeed], meet: [...link.meet] });
    assert.equal(isFormLink(text), true);
  }
  assert.throws(() => decodeShareLink(value), /opens a form/);
  await assert.rejects(connect(value), /opens a form/);
  // The address the apps give a form is `#form=`; one kept only for `#share=` opened nothing in the app.
  for (const text of [`#form=${value}`, `https://example.org/#form=${value}`, `https://example.org/#x=1&form=${value}`]) assert.deepEqual(decodeFormLink(text), decodeFormLink(value));
  assert.equal(isFormLink('#share=nonsense'), false);
  assert.equal(isFormLink('#form=nonsense'), false);
  for (const bad of ['', '#share=e30', 'bnVsbA']) assert.throws(() => decodeFormLink(bad));
});

async function digestOf(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
}
