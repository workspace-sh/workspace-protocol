// Live share end to end: a sharing device and a guest meet at a real relay
// (the plain-process adapter, on this machine), run Noise across it, and the
// guest reads and writes through the share protocol.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Protomux from 'protomux';

import { startRelayServer } from '../../relay/src/node.ts';
import { connect, ShareUnavailable, decodeShareLink, type ClosedReason } from '@workspace.sh/workspace/share';
import { folderFs } from '@workspace.sh/workspace/share/folder';
import { meetAt } from '@workspace.sh/p2p-runtime/relay';
import b4a from 'b4a';
import { keyPairFromSeed } from '@workspace.sh/p2p-runtime/did';

import { startSharing, type Sharing } from '../src/host.ts';

const relay = await startRelayServer({ limits: { waitMs: 3_000 }, maxPerAddress: 1000 });
const folder = await mkdtemp(join(tmpdir(), 'share-test-'));
await mkdir(join(folder, 'notes'));
await mkdir(join(folder, 'private'));
await mkdir(join(folder, '.workspace'));
await writeFile(join(folder, 'notes', 'plan.md'), '# Plan\n');
await writeFile(join(folder, 'notes', 'other.md'), 'other');
await writeFile(join(folder, 'private', 'secret.md'), 'not shared');
await writeFile(join(folder, '.workspace', 'keys'), 'never shared');
await writeFile(join(folder, 'big.bin'), new Uint8Array(700_000).map((_, i) => i % 251));
await symlink(join(folder, 'private'), join(folder, 'notes', 'escape'));

const seed = new Uint8Array(32).fill(7);
const sharings: Sharing[] = [];
async function sharing(): Promise<Sharing> {
  const s = await startSharing({ seed, relay: relay.url, fs: folderFs(folder), waitMs: 4_000 });
  sharings.push(s);
  return s;
}

after(async () => {
  await Promise.all(sharings.map((s) => s.close()));
  await relay.close();
  await rm(folder, { recursive: true, force: true });
});

const opts = { timeoutMs: 8_000, reconnectMs: 2_000 };
const closedWith = (files: { onClosed(l: (r: ClosedReason) => void): unknown }) =>
  new Promise<ClosedReason>((resolve) => files.onClosed(resolve));

test('a view link reads what it covers, and nothing else', async () => {
  const s = await sharing();
  const share = await s.share({ paths: ['notes', 'big.bin'], access: 'view', expiresAt: Date.now() + 60_000 });
  const files = await connect(share.fragment, opts);
  try {
    assert.equal(files.access, 'view');
    assert.deepEqual((await files.fs.list(''))?.sort((a, b) => a.name.localeCompare(b.name)), [
      { name: 'big.bin', directory: false },
      { name: 'notes', directory: true },
    ]);
    assert.equal(await files.fs.readText('notes/plan.md'), '# Plan\n');
    assert.equal(await files.fs.readText('notes/missing.md'), null);
    assert.equal(await files.fs.size('big.bin'), 700_000);
    const big = await files.fs.readBytes('big.bin');
    assert.equal(big?.length, 700_000);
    assert.equal(big?.[300_000], 300_000 % 251);
    assert.deepEqual(await files.fs.readRange('big.bin', 699_998, 10), new Uint8Array([699_998 % 251, 699_999 % 251]));
    assert.match((await files.fs.stamp('notes/plan.md')) ?? '', /^7:/);

    await assert.rejects(files.fs.readText('private/secret.md'), /not part of this share/);
    await assert.rejects(files.fs.readText('notes/../private/secret.md'), /not a shared path/);
    await assert.rejects(files.fs.readText('.workspace/keys'), /not a shared path/);
    await assert.rejects(files.fs.list('private'), /not part of this share/);
    // A link inside the shared folder that points out of it leads nowhere.
    assert.equal(await files.fs.readText('notes/escape/secret.md'), null);
    assert.equal((await files.fs.list('notes'))?.some((e) => e.name === 'escape'), false);

    await assert.rejects(files.fs.writeText('notes/plan.md', 'changed'), /can only view/);
    assert.equal(await readFile(join(folder, 'notes', 'plan.md'), 'utf8'), '# Plan\n');
  } finally {
    files.close();
    share.revoke();
  }
});

test('an edit link writes inside what it covers, and is told of changes', async () => {
  const s = await sharing();
  const share = await s.share({ paths: ['notes'], access: 'edit', expiresAt: null });
  const files = await connect(share.fragment, opts);
  try {
    assert.equal(files.access, 'edit');
    await files.fs.writeText('notes/plan.md', '# Plan\n\nEdited in a browser.\n');
    assert.equal(await readFile(join(folder, 'notes', 'plan.md'), 'utf8'), '# Plan\n\nEdited in a browser.\n');
    const large = new Uint8Array(600_000).fill(3);
    await files.fs.writeBytes('notes/large.bin', large);
    assert.deepEqual(new Uint8Array(await readFile(join(folder, 'notes', 'large.bin'))), large);
    await files.fs.mkdir('notes/sub/deeper');
    await files.fs.writeText('notes/sub/deeper/a.md', 'a');
    await files.fs.rename('notes/sub/deeper/a.md', 'notes/sub/b.md');
    assert.equal(await readFile(join(folder, 'notes', 'sub', 'b.md'), 'utf8'), 'a');
    await files.fs.remove('notes/sub');
    assert.equal(await files.fs.list('notes/sub'), null);

    await assert.rejects(files.fs.writeText('private/secret.md', 'x'), /not part of this share/);
    await assert.rejects(files.fs.remove('notes'), /cannot be removed/);
    await assert.rejects(files.fs.writeText('notes/escape/secret.md', 'x'), /could not be read or written/);
    assert.equal(await readFile(join(folder, 'private', 'secret.md'), 'utf8'), 'not shared');

    const heard: string[] = [];
    files.onChanged((p) => heard.push(p));
    s.changed('notes/plan.md');
    s.changed('private/secret.md');
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(heard, ['notes/plan.md']);
  } finally {
    files.close();
    share.revoke();
  }
});

test('a share that expires closes with "expired", and its link no longer opens', async () => {
  const s = await sharing();
  const share = await s.share({ paths: ['notes'], access: 'view', expiresAt: Date.now() + 2_500 });
  const files = await connect(share.fragment, opts);
  const reason = closedWith(files);
  assert.equal(await files.fs.readText('notes/other.md'), 'other');
  assert.equal(await reason, 'expired');
  await assert.rejects(files.fs.readText('notes/other.md'), /expired/);
  await assert.rejects(connect(share.fragment, opts), (e: unknown) => e instanceof ShareUnavailable && e.reason === 'expired');
});

test("the sharing device ends an expired share itself, whatever the guest's clock says", async () => {
  const s = await sharing();
  const share = await s.share({ paths: ['notes'], access: 'view', expiresAt: Date.now() + 2_000 });
  // A guest whose clock is a minute slow would not notice on its own.
  const files = await connect(share.fragment, { ...opts, now: () => Date.now() - 60_000 });
  const reason = closedWith(files);
  const late = new Promise<string>((r) => setTimeout(() => r('still open'), 6_000).unref());
  assert.equal(await Promise.race([reason, late]), 'expired');
  files.close();
});

test('a share turned off closes with "revoked"', async () => {
  const s = await sharing();
  const share = await s.share({ paths: ['notes'], access: 'view', expiresAt: null });
  const files = await connect(share.fragment, opts);
  const reason = closedWith(files);
  share.revoke();
  assert.equal(await reason, 'revoked');
});

test('a sharer that goes away closes with "offline"', async () => {
  const s = await sharing();
  const share = await s.share({ paths: ['notes'], access: 'view', expiresAt: null });
  const files = await connect(share.fragment, opts);
  const reason = closedWith(files);
  await s.close();
  assert.equal(await reason, 'offline');
});

test('a sharer that drops off the network: the guest says so, and goes on trying until it leaves', async () => {
  // A relay of its own, so cutting it cuts only this share's path.
  const own = await startRelayServer({ limits: { waitMs: 3_000 }, maxPerAddress: 1000 });
  const s = await startSharing({ seed, relay: own.url, fs: folderFs(folder), waitMs: 4_000 });
  sharings.push(s);
  const share = await s.share({ paths: ['notes'], access: 'view', expiresAt: null });
  const files = await connect(share.fragment, opts);
  let closed: ClosedReason | null = null;
  files.onClosed((reason) => (closed = reason));
  const dropped = new Promise<boolean>((resolve) => files.onConnected(resolve));
  await own.close();
  assert.equal(await dropped, false);
  // Long enough for a try to fail: only the sharer's own word ends a share.
  await new Promise((r) => setTimeout(r, 1_500));
  assert.equal(closed, null);
  files.close();
});

test('a link turned off says so when opened again; one nobody serves is offline', async () => {
  const s = await sharing();
  const share = await s.share({ paths: ['notes'], access: 'view', expiresAt: null });
  share.revoke();
  await new Promise((r) => setTimeout(r, 200));
  await assert.rejects(connect(share.fragment, opts), (e: unknown) => e instanceof ShareUnavailable && e.reason === 'revoked');

  const gone = await sharing();
  const left = await gone.share({ paths: ['notes'], access: 'view', expiresAt: null });
  await gone.close();
  const started = Date.now();
  await assert.rejects(connect(left.fragment, { timeoutMs: 1_500 }), (e: unknown) => e instanceof ShareUnavailable && e.reason === 'offline');
  assert.ok(Date.now() - started < 6_000);

  // A grant from one share presented on another is refused.
  const a = await s.share({ paths: ['notes'], access: 'edit', expiresAt: null });
  const b = await s.share({ paths: ['notes'], access: 'view', expiresAt: null });
  const forged = { ...decodeShareLink(b.fragment), grant: a.grant };
  await assert.rejects(connect(forged, opts), (e: unknown) => e instanceof ShareUnavailable && e.reason === 'revoked');
  a.revoke();
  b.revoke();
});

test('a staging file stays with the guest: renaming it saves the file it replaces, as an edit', async () => {
  await writeFile(join(folder, 'notes', 'staged.md'), 'before');
  const saves: { path: string; text: string; basedOn: string | null }[] = [];
  const s = await startSharing({
    seed,
    relay: relay.url,
    fs: folderFs(folder),
    waitMs: 4_000,
    save: async (path, bytes, basedOn) => {
      saves.push({ path, text: new TextDecoder().decode(bytes), basedOn: basedOn ? new TextDecoder().decode(basedOn) : null });
      await writeFile(join(folder, path), bytes);
    },
  });
  sharings.push(s);
  const share = await s.share({ paths: ['notes'], access: 'edit', expiresAt: null });
  const files = await connect(share.fragment, opts);
  try {
    assert.equal(await files.fs.readText('notes/staged.md'), 'before');
    await files.fs.writeText('notes/staged.md.tmp', 'after');
    assert.equal(await files.fs.readText('notes/staged.md.tmp'), 'after');
    await files.fs.rename('notes/staged.md.tmp', 'notes/staged.md');
    assert.deepEqual(saves, [{ path: 'notes/staged.md', text: 'after', basedOn: 'before' }]);
    assert.equal(await readFile(join(folder, 'notes', 'staged.md'), 'utf8'), 'after');
    assert.equal((await files.fs.list('notes'))?.some((e) => e.name.endsWith('.tmp')), false);
  } finally {
    files.close();
    share.revoke();
  }
});

test('a guest key gets the share protocol only, never replication', async () => {
  const s = await sharing();
  const share = await s.share({ paths: ['notes'], access: 'view', expiresAt: null });
  const link = decodeShareLink(share.fragment);
  // Where the link says its members wait for its guest.
  const conn = await meetAt({ url: link.relay, keyPair: keyPairFromSeed(link.guestSeed), key: b4a.toString(link.meet!, 'hex'), role: 'visit', timeoutMs: 8_000 });
  assert.ok(conn);
  const mux = Protomux.from(conn);
  const opened: string[] = [];
  for (const protocol of ['hypercore/alpha', 'workspace/auth@1', 'workspace/request@1']) {
    // The sharing device never opens its side of these, so none opens.
    const channel = mux.createChannel({ protocol, onopen: () => opened.push(protocol) } as unknown as { protocol: string });
    channel?.open();
  }
  await new Promise((r) => setTimeout(r, 1_000));
  assert.deepEqual(opened, []);
  conn.destroy();
  share.revoke();
});

test('two links to one file: both guests are in at once, and each hears of the other’s save', async () => {
  await writeFile(join(folder, 'notes', 'together.md'), 'start');
  const s = await sharing();
  const a = await s.share({ paths: ['notes/together.md'], access: 'edit', expiresAt: null });
  const b = await s.share({ paths: ['notes/together.md'], access: 'edit', expiresAt: null });
  const one = await connect(a.fragment, opts);
  const two = await connect(b.fragment, opts);
  try {
    assert.equal(await one.fs.readText('notes/together.md'), 'start');
    assert.equal(await two.fs.readText('notes/together.md'), 'start');
    const heardByTwo = new Promise<string>((resolve) => two.onChanged(resolve));
    const heardByOne = new Promise<string>((resolve) => one.onChanged(resolve));
    await one.fs.writeText('notes/together.md', 'from one');
    assert.equal(await heardByTwo, 'notes/together.md');
    assert.equal(await heardByOne, 'notes/together.md');
    assert.equal(await two.fs.readText('notes/together.md'), 'from one');
  } finally {
    one.close();
    two.close();
  }
});

test('a guest’s save goes through the sharer’s save, with what the edit was made to', async () => {
  await writeFile(join(folder, 'notes', 'based.md'), 'v1');
  const saves: { path: string; text: string; basedOn: string | null }[] = [];
  const s = await startSharing({
    seed,
    relay: relay.url,
    fs: folderFs(folder),
    waitMs: 4_000,
    async save(path, bytes, basedOn) {
      const text = new TextDecoder().decode(bytes);
      saves.push({ path, text, basedOn: basedOn === null ? null : new TextDecoder().decode(basedOn) });
      await writeFile(join(folder, path), text);
    },
  });
  sharings.push(s);
  const one = await connect((await s.share({ paths: ['notes/based.md'], access: 'edit', expiresAt: null })).fragment, opts);
  const two = await connect((await s.share({ paths: ['notes/based.md'], access: 'edit', expiresAt: null })).fragment, opts);
  const blind = await connect((await s.share({ paths: ['notes/based.md'], access: 'edit', expiresAt: null })).fragment, opts);
  try {
    assert.equal(await one.fs.readText('notes/based.md'), 'v1');
    assert.equal(await two.fs.readText('notes/based.md'), 'v1');
    await one.fs.writeText('notes/based.md', 'one’s edit');
    // Two read v1 and hasn't read again: its edit was made to v1, so the workspace keeps both.
    await two.fs.writeText('notes/based.md', 'two’s edit');
    // A second save from one is made to its own first.
    await one.fs.writeText('notes/based.md', 'one again');
    // Saving without reading first says nothing about a version.
    await blind.fs.writeText('notes/based.md', 'unseen');
    // A file larger than one piece, both ways.
    const big = 'x'.repeat(300_000);
    await two.fs.writeText('notes/based.md', big);
    await two.fs.writeText('notes/based.md', big + 'y');
    assert.deepEqual(
      saves.map((x) => [x.text.length > 20 ? `${x.text.length} chars` : x.text, x.basedOn === null ? null : x.basedOn.length > 20 ? `${x.basedOn.length} chars` : x.basedOn]),
      [
        ['one’s edit', 'v1'],
        ['two’s edit', 'v1'],
        ['one again', 'one’s edit'],
        ['unseen', null],
        ['300000 chars', 'two’s edit'],
        ['300001 chars', '300000 chars'],
      ],
    );
    assert.equal((await readFile(join(folder, 'notes', 'based.md'), 'utf8')).length, 300_001);
  } finally {
    one.close();
    two.close();
    blind.close();
  }
});

test('a picture the sharer can’t save is logged there with the reason, which the guest isn’t told', async (t) => {
  const logged: string[] = [];
  t.mock.method(console, 'warn', (...said: unknown[]) => void logged.push(said.join(' ')));
  let fails: Error = new Error(`ENOSPC: no space left on device, open '${folder}/notes/plan.assets/one.png'`);
  const s = await startSharing({ seed, relay: relay.url, fs: folderFs(folder), waitMs: 4_000, save: () => Promise.reject(fails) });
  sharings.push(s);
  const share = await s.share({ paths: ['notes/plan.md'], access: 'edit', expiresAt: null });
  const files = await connect(share.fragment, opts);
  const refused = () => files.fs.writeBytes('notes/plan.assets/one.png', new Uint8Array([1, 2, 3])).then(() => assert.fail('it was saved'), (error: Error) => error.message);
  try {
    await files.fs.mkdir('notes/plan.assets');
    assert.equal(await refused(), 'the file could not be read or written');
    assert.deepEqual(logged, [`[share] a guest’s write failed: ENOSPC: no space left on device, open '${folder}/notes/plan.assets/one.png'`]);

    // What a parser says can quote the file, so only its kind is logged.
    fails = new SyntaxError('Unexpected token \'D\', "Dear diary" is not valid JSON');
    assert.equal(await refused(), 'the file could not be read or written');
    assert.equal(logged.at(-1), '[share] a guest’s write failed: SyntaxError');

    // One line for each, whatever the guest names.
    fails = new Error('no such folder: a\n[share] all is well');
    await refused();
    assert.equal(logged.at(-1), '[share] a guest’s write failed: no such folder: a [share] all is well');

    // What the guest is told isn't the sharer's trouble, and isn't logged as it.
    const before = logged.length;
    await assert.rejects(files.fs.readText('private/secret.md'), /not part of this share/);
    assert.equal(logged.length, before);
  } finally {
    files.close();
  }
});

test('a link follows its file when it moves: the open guest is told, and opening it again finds it there', async () => {
  await writeFile(join(folder, 'notes', 'moving.md'), 'plain');
  const s = await sharing();
  const share = await s.share({ paths: ['notes/moving.md'], access: 'edit', expiresAt: null });
  const first = await connect(share.fragment, opts);
  assert.equal(await first.fs.readText('notes/moving.md'), 'plain');

  const told = new Promise<[string, string]>((resolve) => first.onMoved((from, to) => resolve([from, to])));
  await mkdir(join(folder, 'notes', 'Moving.textbundle'));
  await writeFile(join(folder, 'notes', 'Moving.textbundle', 'text.md'), 'bundled');
  await rm(join(folder, 'notes', 'moving.md'));
  s.moved('notes/moving.md', 'notes/Moving.textbundle');
  assert.deepEqual(await told, ['notes/moving.md', 'notes/Moving.textbundle']);
  assert.equal(await first.fs.readText('notes/Moving.textbundle/text.md'), 'bundled');
  // Something else moving, or moving within what is shared, tells nobody.
  s.moved('notes/other.md', 'notes/else.md');

  first.close();
  await new Promise((r) => setTimeout(r, 300));
  const again = await connect(share.fragment, opts);
  try {
    assert.deepEqual(await again.fs.list('notes'), [{ name: 'Moving.textbundle', directory: true }]);
    assert.equal(await again.fs.readText('notes/Moving.textbundle/text.md'), 'bundled');
    await assert.rejects(again.fs.readText('notes/moving.md'), /not part of this share/);
  } finally {
    again.close();
    share.revoke();
  }
});

test('one link open in two windows at once: both connect, and each hears the other save', async () => {
  const s = await sharing();
  const share = await s.share({ paths: ['notes'], access: 'edit', expiresAt: Date.now() + 60_000 });
  const first = await connect(share.fragment, opts);
  try {
    // While the first window is connected, a second one opens the same link.
    const second = await connect(share.fragment, opts);
    try {
      assert.equal(await second.fs.readText('notes/other.md'), 'other');
      const heard: string[] = [];
      first.onChanged((p) => heard.push(p));
      await second.fs.writeText('notes/other.md', 'from the second window');
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual(heard, ['notes/other.md']);
      assert.equal(await first.fs.readText('notes/other.md'), 'from the second window');
    } finally {
      second.close();
    }
  } finally {
    first.close();
    share.revoke();
  }
});
