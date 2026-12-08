// Live share from an app (#135): the app asks its P2P child to share one file
// of an open workspace, and a guest's save comes back to the app to save as
// its own edit, with what the guest's edit was made to. Against a real relay
// and the real Node runtime, with the child in process.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import { startSharing as start } from '@workspace.sh/share';
import { startRelayServer } from '../../relay/src/node.ts';
import { WorkspaceChild, type StartSharing } from '../src/ipc/child.ts';
import { Workspace } from '../src/index.ts';
import { connect } from '../src/share/guest.ts';
import { folderFs } from '../src/share/folder.ts';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const text = (h: string | null) => (h === null ? null : Buffer.from(h, 'hex').toString('utf8'));

test('an app shares a file through its child, and saves what each guest wrote as its own edit', async () => {
  const base = mkdtempSync(join(tmpdir(), 'ws-share-child-'));
  const folder = join(base, 'A.workspace'), storage = join(base, 'store');
  const seed = new Uint8Array(32).fill(51);
  const relay = await startRelayServer({ limits: { waitMs: 3_000 }, maxPerAddress: 1000 });
  let child: WorkspaceChild | undefined;
  const guests: { close(): void }[] = [];
  try {
    const made = await Workspace.create({ createRuntime, folder, name: 'A', storage, identitySeed: seed, rootSeed: new Uint8Array(32).fill(52), bootstrap: [] });
    await made.close();
    writeFileSync(join(folder, 'plan.md'), 'v1');

    const sharings: { close(): Promise<void> }[] = [];
    const startSharing: StartSharing = async ({ seed, relay, folder, save }) => {
      const sharing = await start({ seed, relay, fs: folderFs(folder), save, waitMs: 4_000 });
      sharings.push(sharing);
      return sharing;
    };

    // The app: saves a guest's write to the file, and remembers what it was told.
    const saved: { path: string; text: string | null; basedOn: string | null }[] = [];
    const savedBy: string[] = [];
    const replies = new Map<number, { ok: boolean; result?: any; error?: { message: string } }>();
    let id = 0;
    const running: WorkspaceChild = new WorkspaceChild((line) => {
      for (const l of line.split('\n').filter(Boolean)) {
        const m = JSON.parse(l);
        if (typeof m.id === 'number') replies.set(m.id, m);
        else if (m.event === 'shareSave') {
          saved.push({ path: m.path, text: text(m.bytesHex), basedOn: text(m.basedOnHex) });
          savedBy.push(m.handle);
          writeFileSync(m.path, Buffer.from(m.bytesHex, 'hex'));
          queueMicrotask(() => void running.feed(JSON.stringify({ id: ++id, params: { method: 'wsShareSaved', saveId: m.saveId } }) + '\n'));
        }
      }
    }, { bootstrap: [], relays: [relay.url], startSharing });
    child = running;
    const call = async (params: object) => {
      const n = ++id;
      await running.feed(JSON.stringify({ id: n, params }) + '\n');
      return replies.get(n)!;
    };

    const opened = await call({ method: 'wsOpen', folder, storage, identitySeedHex: hex(seed) });
    assert.equal(opened.ok, true, opened.error?.message);
    const handle = opened.result.handle;
    const share = (access: 'view' | 'edit') =>
      call({ method: 'wsShare', handle, folder, identitySeedHex: hex(seed), path: join(folder, 'plan.md'), access, expiresAt: null });

    const one = await share('edit');
    const two = await share('edit');
    const look = await share('view');
    assert.equal(one.ok, true, one.error?.message);
    assert.notEqual(one.result.fragment, two.result.fragment, 'each person gets a link of their own');

    const opts = { timeoutMs: 8_000, reconnectMs: 2_000 };
    const a = await connect(one.result.fragment, opts);
    const b = await connect(two.result.fragment, opts);
    const c = await connect(look.result.fragment, opts);
    guests.push(a, b, c);
    assert.equal(await a.fs.readText('plan.md'), 'v1');
    assert.equal(await b.fs.readText('plan.md'), 'v1');
    assert.equal(await c.fs.readText('plan.md'), 'v1');

    const seenByC = new Promise<string>((resolve) => c.onChanged(resolve));
    await a.fs.writeText('plan.md', 'a’s edit');
    await b.fs.writeText('plan.md', 'b’s edit');
    assert.deepEqual(saved, [
      { path: join(folder, 'plan.md'), text: 'a’s edit', basedOn: 'v1' },
      { path: join(folder, 'plan.md'), text: 'b’s edit', basedOn: 'v1' },
    ]);
    assert.equal(readFileSync(join(folder, 'plan.md'), 'utf8'), 'b’s edit');
    assert.equal(await seenByC, 'plan.md');
    await assert.rejects(c.fs.writeText('plan.md', 'no'), /can only view/);

    // A link turned off stops working; the others go on.
    const closed = new Promise<string>((resolve) => a.onClosed(resolve));
    assert.equal((await call({ method: 'wsShareRevoke', id: one.result.id })).ok, true);
    assert.equal(await closed, 'revoked');
    assert.equal(await b.fs.readText('plan.md'), 'b’s edit');

    // Where the child can't watch the folder (iOS), the app says what changed.
    const heardByB = new Promise<string>((resolve) => b.onChanged(resolve));
    writeFileSync(join(folder, 'plan.md'), 'the sharer’s edit');
    assert.equal((await call({ method: 'wsShareChanged', path: join(folder, 'plan.md') })).ok, true);
    assert.equal(await heardByB, 'plan.md');
    assert.equal(await b.fs.readText('plan.md'), 'the sharer’s edit');

    // A link can cover the file's pictures too.
    mkdirSync(join(folder, 'plan.assets'));
    writeFileSync(join(folder, 'plan.assets', 'dot.png'), Buffer.from([1, 2, 3]));
    const pictured = await call({ method: 'wsShare', handle, folder, identitySeedHex: hex(seed), path: join(folder, 'plan.md'), with: [join(folder, 'plan.assets')], access: 'edit', expiresAt: null });
    assert.equal(pictured.ok, true, pictured.error?.message);
    const e = await connect(pictured.result.fragment, opts);
    guests.push(e);
    assert.deepEqual([...((await e.fs.readBytes('plan.assets/dot.png')) ?? [])], [1, 2, 3]);
    assert.deepEqual([...((await b.fs.readBytes('plan.assets/dot.png')) ?? [])], [1, 2, 3], 'and a link without them covers them anyway');

    // A link covers whatever its document shows, wherever it is, for as long as it lasts.
    mkdirSync(join(folder, 'pics'));
    writeFileSync(join(folder, 'shot.png'), Buffer.from([4]));
    writeFileSync(join(folder, 'pics', 'far.png'), Buffer.from([5]));
    writeFileSync(join(folder, 'secret.png'), Buffer.from([6]));
    writeFileSync(join(folder, 'later.png'), Buffer.from([7]));
    writeFileSync(join(folder, 'plan.md'), '![](shot.png)\n<img src="pics/far.png">');
    assert.equal((await call({ method: 'wsShareChanged', path: join(folder, 'plan.md') })).ok, true);
    assert.deepEqual([...((await c.fs.readBytes('shot.png')) ?? [])], [4]);
    assert.deepEqual([...((await c.fs.readBytes('pics/far.png')) ?? [])], [5]);
    await assert.rejects(c.fs.readBytes('secret.png'), /not part of this share/, 'what it does not show stays unshared');
    await assert.rejects(c.fs.readBytes('later.png'), /not part of this share/);
    writeFileSync(join(folder, 'plan.md'), '![](shot.png)\n<img src="pics/far.png">\n![](later.png)');
    assert.deepEqual([...((await c.fs.readBytes('later.png')) ?? [])], [7], 'a picture added later is covered too');

    // A name that is a folder shares nothing in it.
    mkdirSync(join(folder, 'private'));
    writeFileSync(join(folder, 'private', 'inner.png'), Buffer.from([9]));
    writeFileSync(join(folder, 'plan.md'), '![](shot.png)\n![](later.png)\n![](private)\n<object data="pics"></object>');
    await assert.rejects(c.fs.readBytes('private/inner.png'), /not part of this share/);
    await assert.rejects(c.fs.list('private'), /not part of this share/);
    await assert.rejects(c.fs.readBytes('pics/far.png'), /not part of this share/, 'nor a folder named by an object');

    // An edit link adds pictures to the document's folder for them, and cannot name anything else into the share.
    await b.fs.writeBytes('plan.assets/new.png', new Uint8Array([8]));
    assert.deepEqual([...readFileSync(join(folder, 'plan.assets', 'new.png'))], [8]);
    await b.fs.writeText('plan.md', '![](shot.png)\n![](later.png)\n![](plan.assets/new.png)\nb’s words');
    await assert.rejects(b.fs.writeText('plan.md', '![](secret.png)'), /cannot add what this share does not cover/);
    await assert.rejects(b.fs.readBytes('secret.png'), /not part of this share/);
    await assert.rejects(b.fs.writeBytes('shot.png', new Uint8Array([0])), /not part of this share/, 'what it shows from elsewhere is read only');
    await b.fs.writeText('plan.assets/note.md', '![](../secret.png)');
    await assert.rejects(b.fs.rename('plan.assets/note.md', 'plan.md'), /cannot be replaced/);
    await assert.rejects(b.fs.remove('plan.assets'), /cannot be removed/);
    await assert.rejects(b.fs.readBytes('secret.png'), /not part of this share/);
    writeFileSync(join(folder, 'plan.md'), 'b’s edit');

    // A folder is recorded as a folder, a document stored as one as a file, and the whole workspace is refused.
    mkdirSync(join(folder, 'notes'), { recursive: true });
    writeFileSync(join(folder, 'notes', 'a.md'), 'a');
    mkdirSync(join(folder, 'Draft.textbundle'), { recursive: true });
    writeFileSync(join(folder, 'Draft.textbundle', 'text.md'), 'p');
    const kinds: string[] = [];
    const record = Workspace.prototype.recordShare;
    Workspace.prototype.recordShare = function (this: Workspace, share) {
      kinds.push(`${share.scope.path}:${share.scope.kind}`);
      return record.call(this, share);
    };
    try {
      for (const p of ['notes', 'Draft.textbundle', 'plan.md']) {
        const r = await call({ method: 'wsShare', handle, folder, identitySeedHex: hex(seed), path: join(folder, p), access: 'view', expiresAt: null });
        assert.equal(r.ok, true, r.error?.message);
      }
    } finally {
      Workspace.prototype.recordShare = record;
    }
    assert.deepEqual(kinds, ['notes:folder', 'Draft.textbundle:file', 'plan.md:file']);
    const whole = await call({ method: 'wsShare', handle, folder, identitySeedHex: hex(seed), path: folder + '/', access: 'view', expiresAt: null });
    assert.equal(whole.ok, false);
    assert.match(whole.error!.message, /whole workspace/);

    // Only a file in the workspace's folder.
    const outside = await call({ method: 'wsShare', handle, folder, identitySeedHex: hex(seed), path: join(base, 'other.md'), access: 'view', expiresAt: null });
    assert.equal(outside.ok, false);
    assert.match(outside.error!.message, /is not in/);

    // Opened again (as an app that reloaded does, before the first is closed):
    // guests' saves go to the handle that asked for a link last.
    const again = await call({ method: 'wsOpen', folder, storage, identitySeedHex: hex(seed) });
    assert.equal(again.ok, true, again.error?.message);
    const handle2 = again.result.handle;
    const fresh = await call({ method: 'wsShare', handle: handle2, folder, identitySeedHex: hex(seed), path: join(folder, 'plan.md'), access: 'edit', expiresAt: null });
    assert.equal(fresh.ok, true, fresh.error?.message);
    const d = await connect(fresh.result.fragment, opts);
    guests.push(d);
    await d.fs.writeText('plan.md', 'd’s edit');
    await b.fs.writeText('plan.md', 'b’s second edit');
    assert.deepEqual(savedBy.slice(-2), [handle2, handle2]);

    // That handle closed, the one still open takes them.
    assert.equal((await call({ method: 'wsClose', handle: handle2 })).ok, true);
    await b.fs.writeText('plan.md', 'b’s third edit');
    assert.equal(savedBy.at(-1), handle);

    // Made a TextBundle (or renamed, or moved), the file's links follow it.
    const followed = new Promise<[string, string]>((resolve) => b.onMoved((from, to) => resolve([from, to])));
    mkdirSync(join(folder, 'Plan.textbundle'));
    writeFileSync(join(folder, 'Plan.textbundle', 'text.md'), 'bundled');
    rmSync(join(folder, 'plan.md'));
    assert.equal((await call({ method: 'wsShareMoved', from: join(folder, 'plan.md'), to: join(folder, 'Plan.textbundle') })).ok, true);
    assert.deepEqual(await followed, ['plan.md', 'Plan.textbundle']);
    assert.equal(await b.fs.readText('Plan.textbundle/text.md'), 'bundled');
    assert.equal(await e.fs.readText('Plan.textbundle/text.md'), 'bundled');
    writeFileSync(join(folder, 'plan.md'), 'a new file of the old name');
    await assert.rejects(b.fs.readText('plan.md'), /not part of this share/, 'the old name is no longer shared');
    await b.fs.writeText('Plan.textbundle/text.md', 'b’s edit in the bundle');
    assert.equal(saved.at(-1)?.path, join(folder, 'Plan.textbundle', 'text.md'));


    // The last closed, the sharing stops: its guests see the sharer go offline.
    const gone = new Promise<string>((resolve) => b.onClosed(resolve));
    assert.equal((await call({ method: 'wsClose', handle })).ok, true);
    assert.equal(await gone, 'offline');
  } finally {
    for (const g of guests) g.close();
    await child?.closeAll();
    await relay.close();
    rmSync(base, { recursive: true, force: true });
  }
});
