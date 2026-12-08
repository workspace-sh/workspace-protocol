// A guest keeps its share across a dropped connection, however long it is
// down. A page left in the background, a phone asleep or a moment without
// signal ends a connection; none of them ends the share. Before, the guest
// tried once and then said the sharer was offline for good, and only a
// reload brought the page back.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import { startSharing as start } from '@workspace.sh/share';
import { startRelayServer } from '../../relay/src/node.ts';
import { WorkspaceChild, type StartSharing } from '../src/ipc/child.ts';
import { Workspace } from '../src/index.ts';
import { connect } from '../src/share/guest.ts';
import { folderFs } from '../src/share/folder.ts';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
const until = async (what: string, check: () => boolean | Promise<boolean>, ms = 30_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};

test('a guest comes back after the connection is gone for a while, and hears what changed', { timeout: 120_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), 'ws-share-reconnect-'));
  const folder = join(base, 'A.workspace'), storage = join(base, 'store');
  const seed = new Uint8Array(32).fill(71);
  const port = await freePort();
  let relay = await startRelayServer({ port, limits: { waitMs: 3_000 }, maxPerAddress: 1000 });
  let child: WorkspaceChild | undefined;
  const guests: { close(): void }[] = [];
  try {
    const made = await Workspace.create({ createRuntime, folder, name: 'A', storage, identitySeed: seed, rootSeed: new Uint8Array(32).fill(72), bootstrap: [] });
    await made.close();
    writeFileSync(join(folder, 'Readme.md'), 'before');

    const startSharing: StartSharing = async ({ seed, relay, folder, save }) => start({ seed, relay, fs: folderFs(folder), save, waitMs: 4_000 });
    const replies = new Map<number, { ok: boolean; result?: any; error?: { message: string } }>();
    let id = 0;
    const running: WorkspaceChild = new WorkspaceChild((line) => {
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
    const opened = await call({ method: 'wsOpen', folder, storage, identitySeedHex: hex(seed) });
    assert.equal(opened.ok, true, opened.error?.message);
    const shared = await call({ method: 'wsShare', handle: opened.result.handle, folder, identitySeedHex: hex(seed), path: join(folder, 'Readme.md'), access: 'view', expiresAt: null });
    assert.equal(shared.ok, true, shared.error?.message);

    // A short reconnect window, so the old behaviour would have given up long before the relay is back.
    const guest = await connect(shared.result.fragment, { timeoutMs: 8_000, reconnectMs: 1_000 });
    guests.push(guest);
    assert.equal(await guest.fs.readText('Readme.md'), 'before');
    const states: boolean[] = [];
    guest.onConnected((up) => states.push(up));
    let closed: string | null = null;
    guest.onClosed((why) => (closed = why));
    const heard: string[] = [];
    guest.onChanged((path) => heard.push(path));

    // The connection goes, for several times the window.
    await relay.close();
    await new Promise((r) => setTimeout(r, 7_000));
    assert.equal(closed, null, 'the share is not given up while the sharer may still be there');
    assert.ok(states.includes(false), 'the page is told it is reconnecting');

    // Back, at the same address; the sharer edits.
    relay = await startRelayServer({ port, limits: { waitMs: 3_000 }, maxPerAddress: 1000 });
    guest.reconnectNow();
    await until('the guest to be back', () => states.at(-1) === true, 60_000);
    assert.ok(heard.includes('Readme.md'), 'what it had read is told as changed, since anything could have changed');

    writeFileSync(join(folder, 'Readme.md'), 'after');
    assert.equal((await call({ method: 'wsShareChanged', path: join(folder, 'Readme.md') })).ok, true);
    await until('the edit to be heard', () => heard.filter((p) => p === 'Readme.md').length >= 2);
    assert.equal(await guest.fs.readText('Readme.md'), 'after');
  } finally {
    for (const g of guests) g.close();
    await child?.closeAll();
    await relay.close();
    rmSync(base, { recursive: true, force: true });
  }
});
