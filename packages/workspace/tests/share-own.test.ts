// Live share outside a workspace (#186 § 7): a file in a plain folder,
// shared by link from the device that holds it, as its own root, with no log.
// Against a real relay and the real Node runtime, with the child in process.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startSharing as start } from '@workspace.sh/share';
import { startRelayServer } from '../../relay/src/node.ts';
import { WorkspaceChild, type StartSharing } from '../src/ipc/child.ts';
import { connect } from '../src/share/guest.ts';
import { folderFs } from '../src/share/folder.ts';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

test('a file in no workspace is shared by link from this device, and served only while it is', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'ws-share-own-'));
  const seed = new Uint8Array(32).fill(61);
  const relay = await startRelayServer({ limits: { waitMs: 3_000 }, maxPerAddress: 1000 });
  const guests: { close(): void }[] = [];
  let child: WorkspaceChild | undefined;
  try {
    writeFileSync(join(folder, 'notes.md'), 'v1');
    writeFileSync(join(folder, 'private.md'), 'not shared');

    const asked: { rootDid?: string; membership: boolean; save: boolean }[] = [];
    const startSharing: StartSharing = async ({ seed, rootDid, membership, relay, folder, save }) => {
      asked.push({ ...(rootDid ? { rootDid } : {}), membership: membership !== undefined, save: save !== undefined });
      return start({ seed, ...(rootDid ? { rootDid } : {}), ...(membership ? { membership } : {}), relay, fs: folderFs(folder), ...(save ? { save } : {}), waitMs: 4_000 });
    };
    const replies = new Map<number, { ok: boolean; result?: any; error?: { message: string } }>();
    let id = 0;
    const running = new WorkspaceChild((line) => {
      for (const l of line.split('\n').filter(Boolean)) {
        const m = JSON.parse(l);
        if (typeof m.id === 'number') replies.set(m.id, m);
      }
    }, { bootstrap: [], relays: [relay.url], startSharing });
    child = running;
    const call = async (params: object) => {
      const n = ++id;
      await running.feed(JSON.stringify({ id: n, params }) + '\n');
      return replies.get(n)!;
    };

    // No workspace is opened: the link is made straight from the folder.
    const share = (access: 'view' | 'edit') =>
      call({ method: 'ownShare', folder, identitySeedHex: hex(seed), path: join(folder, 'notes.md'), access, expiresAt: null });
    const edit = await share('edit');
    const view = await share('view');
    assert.equal(edit.ok, true, edit.error?.message);
    assert.equal(view.ok, true, view.error?.message);
    assert.deepEqual(asked, [{ membership: false, save: false }], 'one sharing, rooted at this device, with nothing to save through');

    const opts = { timeoutMs: 8_000, reconnectMs: 2_000 };
    const a = await connect(edit.result.fragment, opts);
    const b = await connect(view.result.fragment, opts);
    guests.push(a, b);
    assert.equal(await a.fs.readText('notes.md'), 'v1');
    await assert.rejects(a.fs.readText('private.md'), /not part of this share/, 'only what the link names');

    // A guest's save is written to the file as it is: there's no log to append it to.
    await a.fs.writeText('notes.md', 'a’s edit');
    assert.equal(readFileSync(join(folder, 'notes.md'), 'utf8'), 'a’s edit');
    await assert.rejects(b.fs.writeText('notes.md', 'no'), /can only view/);

    // The folder itself is never what a link names.
    const whole = await call({ method: 'ownShare', folder, identitySeedHex: hex(seed), path: `${folder}/`, access: 'view', expiresAt: null });
    assert.equal(whole.ok, false);

    // Turned off here, it stops working; the other link goes on.
    const closed = new Promise<string>((resolve) => a.onClosed(resolve));
    assert.equal((await call({ method: 'wsShareRevoke', id: edit.result.id })).ok, true);
    assert.equal(await closed, 'revoked');
    assert.equal(await b.fs.readText('notes.md'), 'a’s edit');
  } finally {
    for (const g of guests) g.close();
    await child?.closeAll();
    await relay.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
