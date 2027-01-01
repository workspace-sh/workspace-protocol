// A link's pictures as people really have them: several megabytes, with
// spaces in their names, read by the guest and added by the guest, through a
// real relay (the relay passes at most a megabyte at a time).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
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

test('a guest reads a large picture with spaces in its name, and adds one of its own', { timeout: 120_000 }, async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'ws-share-large-'));
  const folder = join(base, 'A.workspace'), storage = join(base, 'store');
  const seed = new Uint8Array(32).fill(61);
  const relay = await startRelayServer({ limits: { waitMs: 3_000 }, maxPerAddress: 1000 });
  let child: WorkspaceChild | undefined;
  const guests: { close(): void }[] = [];
  try {
    const made = await Workspace.create({ createRuntime, folder, name: 'A', storage, identitySeed: seed, rootSeed: new Uint8Array(32).fill(62), bootstrap: [] });
    await made.close();
    writeFileSync(join(folder, 'Readme.md'), '![Shot](<Readme.assets/Screenshot 2026-07-09 at 19.33.30.png>)');
    mkdirSync(join(folder, 'Readme.assets'));
    const big = randomBytes(5_285_950);
    writeFileSync(join(folder, 'Readme.assets', 'Screenshot 2026-07-09 at 19.33.30.png'), big);

    const startSharing: StartSharing = async ({ seed, relay, folder, save }) => start({ seed, relay, fs: folderFs(folder), save, waitMs: 4_000 });
    const replies = new Map<number, { ok: boolean; result?: any; error?: { message: string } }>();
    let id = 0;
    /** Why the app won't save, when it won't. */
    let wont: string | undefined;
    const running: WorkspaceChild = new WorkspaceChild((line) => {
      for (const l of line.split('\n').filter(Boolean)) {
        const m = JSON.parse(l);
        if (typeof m.id === 'number') replies.set(m.id, m);
        else if (m.event === 'shareSave') {
          if (wont === undefined) writeFileSync(m.path, Buffer.from(m.bytesHex, 'hex'));
          queueMicrotask(() => void running.feed(JSON.stringify({ id: ++id, params: { method: 'wsShareSaved', saveId: m.saveId, ...(wont === undefined ? {} : { error: wont }) } }) + '\n'));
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
    const shared = await call({
      method: 'wsShare', handle: opened.result.handle, folder, identitySeedHex: hex(seed),
      path: join(folder, 'Readme.md'), with: [join(folder, 'Readme.assets')], access: 'edit', expiresAt: null,
    });
    assert.equal(shared.ok, true, shared.error?.message);

    const guest = await connect(shared.result.fragment, { timeoutMs: 8_000, reconnectMs: 2_000 });
    guests.push(guest);
    const read = await guest.fs.readBytes('Readme.assets/Screenshot 2026-07-09 at 19.33.30.png');
    assert.equal(read?.length, big.length, 'the whole picture arrives');
    assert.ok(Buffer.from(read!).equals(big), 'as it is');

    const mine = randomBytes(2_387_279);
    await guest.fs.writeBytes('Readme.assets/IMG_3465.png', mine);
    assert.ok(readFileSync(join(folder, 'Readme.assets', 'IMG_3465.png')).equals(mine), 'the guest’s picture is kept by the sharer');
    const back = await guest.fs.readBytes('Readme.assets/IMG_3465.png');
    assert.equal(back?.length, mine.length, 'and the guest can read it back');

    // One the app won't save: its reason is logged here, and the guest hears only that it wasn't.
    const logged: string[] = [];
    t.mock.method(console, 'warn', (...said: unknown[]) => void logged.push(said.join(' ')));
    wont = `${folder} can’t be written to`;
    await assert.rejects(guest.fs.writeBytes('Readme.assets/IMG_3466.png', mine), { message: 'the file could not be read or written' });
    assert.deepEqual(logged, [`[share] a guest’s write failed: ${folder} can’t be written to`]);
  } finally {
    for (const g of guests) g.close();
    await child?.closeAll();
    await relay.close();
    rmSync(base, { recursive: true, force: true });
  }
});
