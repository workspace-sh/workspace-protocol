// Devices that were in a workspace before their logs were named from the
// store as well as the identity: a creator and two members, each with files of
// its own, closed as that left them and opened again.

import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { didFromSeed, type CreateRuntimeOptions } from '@workspace.sh/p2p-runtime';
import { NodeRuntime } from '@workspace.sh/p2p-runtime/node';

import { Workspace, type BlobRef } from '../src/index.ts';

const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
const ROOT = new Uint8Array(32).fill(81);

interface Device {
  name: string;
  seed: Uint8Array;
  ws: Workspace;
  runtime: NodeRuntime;
}

/** Devices on real stores, joined by pipes, whose files go through the log as an app's do. */
async function rig(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'ws-updated-'));
  const all: Device[] = [];
  const pipes: Array<() => Promise<void>> = [];
  const apart = async () => {
    for (const off of pipes.splice(0)) await off();
  };
  t.after(async () => {
    await apart();
    for (const d of all) await d.ws.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const folder = (name: string) => join(dir, name);
  const store = (name: string) => join(dir, `${name}-store`);
  /** Those running as before the logs were named so. */
  const before = new Set<string>();
  const open = async (name: string, seed: Uint8Array, made = true): Promise<Device> => {
    let runtime: NodeRuntime | undefined;
    const createRuntime = async (o: CreateRuntimeOptions) => {
      runtime = new NodeRuntime({ ...o, storage: store(name), swarm: false });
      await runtime.ready();
      if (before.has(name)) {
        // As these stores were made: logs named from the identity alone, which an empty name is, and nothing kept to say so.
        (runtime as unknown as { storeName: string }).storeName = '';
        await rm(join(store(name), 'store-name'));
      }
      return runtime;
    };
    const at = { createRuntime, folder: folder(name) };
    const root = name === 'creator' ? { rootSeed: ROOT } : {};
    const ws = made ? await Workspace.open({ ...at, ...root, identitySeed: seed }) : await Workspace.create({ ...at, rootSeed: ROOT });
    const d = { name, seed, ws, runtime: runtime! };
    all.push(d);
    return d;
  };
  const join_ = async (creator: Device, name: string, n: number): Promise<Device> => {
    const seed = new Uint8Array(32).fill(n);
    await creator.ws.invite(didFromSeed(seed), 'editor');
    for (const part of ['manifest.json', 'attestation.json', 'envelopes']) await cp(join(folder('creator'), '.workspace', part), join(folder(name), '.workspace', part), { recursive: true });
    return open(name, seed);
  };
  const reopen = async (d: Device): Promise<Device> => {
    await d.ws.close();
    all.splice(all.indexOf(d), 1);
    return open(d.name, d.seed);
  };
  const put = async (d: Device, path: string, content: string) => {
    await mkdir(dirname(join(folder(d.name), path)), { recursive: true });
    await writeFile(join(folder(d.name), path), content);
  };
  const files = async (d: Device) => {
    const live = new Map<string, BlobRef>();
    const seen: Record<string, string[]> = {};
    for (const e of (await d.ws.entries()).map((b) => JSON.parse(new TextDecoder().decode(b)) as { op: string; path: string; blob: BlobRef })) {
      if (e.op !== 'file') continue;
      live.set(e.path, e.blob);
      (seen[e.path] ??= []).push(e.blob.id);
    }
    return { live, seen };
  };
  const pass = async (d: Device) => {
    const { live, seen } = await files(d);
    const { added } = await d.ws.syncFiles({ live: [...live].map(([path, ref]) => ({ path, ref })), seen, textExtensions: [] });
    for (const f of added) await d.ws.write(enc({ op: 'file', path: f.path, blob: f.ref }), { paths: [f.path] });
  };
  /** Everyone in touch until each has every one of these, in its folder and out of its own store. */
  const level = async (devices: Device[], want: Record<string, string>) => {
    for (const [i, a] of devices.entries()) for (const b of devices.slice(i + 1)) pipes.push(a.runtime.__pipeReplicate(b.runtime));
    const end = Date.now() + 20_000;
    const lacks = async (d: Device) => {
      const out: string[] = [];
      for (const [path, content] of Object.entries(want)) if ((await readFile(join(folder(d.name), path), 'utf8').catch(() => null)) !== content) out.push(path);
      return out;
    };
    for (;;) {
      for (const d of devices) await pass(d);
      const left = await Promise.all(devices.map(lacks));
      if (left.every((l) => l.length === 0)) return;
      assert.ok(Date.now() < end, devices.map((d, i) => `${d.name} lacks ${left[i]!.join() || 'nothing'}`).join('; '));
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  /** Each reads every one from what it holds itself, with nobody in touch. */
  const alone = async (devices: Device[], want: Record<string, string>) => {
    await apart();
    for (const d of devices) {
      const { live } = await files(d);
      for (const [path, content] of Object.entries(want)) {
        const read = await Promise.race([d.ws.readBlob(live.get(path)!), new Promise<null>((r) => setTimeout(() => r(null), 3_000))]);
        assert.equal(read && new TextDecoder().decode(read), content, `${path}, read by ${d.name} alone`);
      }
    }
  };
  const writer = async (d: Device) => {
    for (let i = 0; !d.ws.writable; i++) {
      assert.ok(i < 200, `${d.name} may write`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const until = async (what: string, check: () => Promise<boolean>) => {
    for (let i = 0; !(await check()); i++) {
      assert.ok(i < 200, what);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const meet = (a: Device, b: Device) => void pipes.push(a.runtime.__pipeReplicate(b.runtime));
  const records = (d: Device) => (d.ws as unknown as { base: { systemLength: number } }).base.systemLength;
  return { before, until, meet, records, store, open, join: join_, reopen, put, files, level, alone, apart, writer, all };
}

const AGAIN: ReadonlyArray<[string, readonly string[]]> = [
  ['every device updated', ['creator', 'ann', 'ben']],
  ['one member updated, the others not', ['ben']],
  ['the creator updated, the members not', ['creator']],
];

for (const [title, updated] of AGAIN) {
  test(`files from before, and new ones after, with ${title}`, { timeout: 180_000 }, async (t) => {
    const r = await rig(t);
    for (const name of ['creator', 'ann', 'ben']) r.before.add(name);
    let creator = await r.open('creator', ROOT, false);
    let ann = await r.join(creator, 'ann', 82);
    let ben = await r.join(creator, 'ben', 83);
    const old = { 'creator.png': 'the creator’s', 'ann.png': 'Ann’s', 'ann-2.png': 'Ann’s other', 'ben.png': 'Ben’s', 'ben-2.png': 'Ben’s other' };
    await r.level([creator, ann, ben], {});
    for (const d of [ann, ben]) await r.writer(d);
    for (const [path, content] of Object.entries(old)) await r.put({ creator, ann, ben }[path.replace(/(-2)?\.png$/, '')]!, path, content);
    await r.level([creator, ann, ben], old);
    await r.apart();
    const keys = [creator, ann, ben].map((d) => d.ws.supportsBlobs && (d.ws as unknown as { blobLog: { key: string }; base: { localWriterKey: string } }));
    const logs = keys.map((k) => k && [k.base.localWriterKey, k.blobLog.key]);

    for (const name of updated) r.before.delete(name);
    [creator, ann, ben] = [await r.reopen(creator), await r.reopen(ann), await r.reopen(ben)];
    for (const d of [creator, ann, ben]) assert.equal(existsSync(join(r.store(d.name), 'store-name')), updated.includes(d.name));
    assert.deepEqual([creator, ann, ben].map((d) => d.ws as unknown as { blobLog: { key: string }; base: { localWriterKey: string } }).map((k) => [k.base.localWriterKey, k.blobLog.key]), logs, 'each goes on with the logs it has');
    await r.alone([creator, ann, ben], old);

    // Each adds one, and changes one from before.
    const now = { ...old, 'creator-3.png': 'the creator’s new', 'ann-3.png': 'Ann’s new', 'ann-2.png': 'Ann’s other, changed', 'ben-3.png': 'Ben’s new', 'ben-2.png': 'Ben’s other, changed' };
    for (const [d, own] of [[creator, ['creator-3.png']], [ann, ['ann-3.png', 'ann-2.png']], [ben, ['ben-3.png', 'ben-2.png']]] as const) for (const path of own) await r.put(d, path, now[path as keyof typeof now]);
    await r.level([creator, ann, ben], now);
    await r.alone([creator, ann, ben], now);

    // Someone new, who meets one of them alone: whichever it is has everything to give.
    const cara = await r.join(creator, 'cara', 84);
    r.meet(creator, ben);
    await r.until('Ben to hear of her', async () => r.records(ben) === r.records(creator));
    await r.apart();
    await r.level([cara, ben], now);
    await r.alone([cara, ben], now);
    [creator, ann, ben] = [await r.reopen(creator), await r.reopen(ann), await r.reopen(ben)];
    const back = await r.reopen(cara);
    await r.alone([creator, ann, ben, back], now);
    await r.level([back, ann], now);
  });
}
