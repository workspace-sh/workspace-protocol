// A phone's app left for another: the worklet stops in time, and carries on (#236).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRuntime, resumeRuntimes, suspendRuntimes } from '@workspace.sh/p2p-runtime/node';
import type { CreateRuntimeOptions } from '@workspace.sh/p2p-runtime';
import { decodeInvite } from '@workspace.sh/portable-bootstrap';
import { Workspace } from '../src/index.ts';
import { suspendWithHost } from '../src/ipc/suspension.ts';

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function host(suspending: () => Promise<void> = async () => {}) {
  const did: string[] = [];
  const heard: Record<string, (linger: number) => void> = {};
  suspendWithHost(
    { on: (event: string, cb: (linger: number) => void) => void (heard[event] = cb), idle: () => void did.push('idle') } as never,
    { suspend: async () => { did.push('suspend'); await suspending(); did.push('suspended'); }, resume: async () => void did.push('resume') },
    { toStopMs: 1000, stopWithinMs: 60 },
  );
  return { did, suspend: (linger: number) => heard.suspend!(linger), resume: () => heard.resume!(0) };
}

test('left, it stops and only then goes idle; back, it carries on', async () => {
  const h = host();
  h.suspend(0);
  await wait(10);
  assert.deepEqual(h.did, ['suspend', 'suspended', 'idle']);
  h.resume();
  await wait(10);
  assert.equal(h.did.at(-1), 'resume');
});
test('what the system allows beyond the time to stop goes to changes on their way out, and being back meanwhile stops nothing', async () => {
  const h = host();
  h.suspend(1100);
  await wait(30);
  assert.deepEqual(h.did, []);
  h.resume();
  await wait(150);
  assert.ok(!/suspend|idle/.test(h.did.join()));
});
test('stopping that never finishes still goes idle in time, or the system ends the app', async () => {
  const h = host(() => new Promise(() => {}));
  h.suspend(0);
  await wait(100);
  assert.deepEqual(h.did, ['suspend', 'idle']);
});
test('back before it has stopped, it carries on and never goes idle', async () => {
  const h = host(() => wait(30));
  h.suspend(0);
  await wait(5);
  h.resume();
  await wait(60);
  assert.deepEqual(h.did, ['suspend', 'suspended', 'resume']);
});

test('workspaces suspended and resumed still share: a write asked for meanwhile, and one after', { timeout: 180_000 }, async (t) => {
  const testnet = await createRequire(import.meta.url)('hyperdht/testnet.js')(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-suspend-'));
  const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: join(base, dir) });
  const bootstrap = testnet.bootstrap;
  const a = await Workspace.create({ createRuntime: runtimeIn('a-store'), folder: join(base, 'a'), rootSeed: new Uint8Array(32).fill(61), bootstrap });
  const link = (await a.createInvite({ role: 'editor' })).link;
  const b = await Workspace.askToJoin({
    createRuntime: runtimeIn('b-store'), link: `workspace://v1/${a.id}`, folder: join(base, 'b'), identitySeed: new Uint8Array(32).fill(62),
    name: 'b', invite: decodeInvite(link.slice(link.indexOf('#invite=') + 8)), bootstrap, timeoutMs: 60_000,
  });
  t.after(async () => {
    await b.close();
    await a.close();
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const has = async (text: string) => (await b.entries()).some((e) => new TextDecoder().decode(e).includes(text));
  const arrives = async (text: string) => {
    for (const end = Date.now() + 60_000; !(await has(text)); await wait(100)) assert.ok(Date.now() < end, `${text} arrives`);
  };
  const write = (text: string) => a.write(new TextEncoder().encode(JSON.stringify({ v: 2, text })), { paths: ['x.md'] });
  await write('before');
  await arrives('before');

  const started = Date.now();
  await suspendRuntimes();
  assert.ok(Date.now() - started < 10_000, 'well inside what iOS allows');
  assert.equal((await Promise.race([a.status(), wait(500).then(() => null)]))?.peers ?? 0, 0, 'no connection is left open');
  let landed = false;
  const meanwhile = write('meanwhile').then(() => (landed = true));
  await wait(300);
  assert.equal(landed, false, 'a store let go of takes no write');

  await resumeRuntimes();
  await meanwhile;
  await write('after');
  await arrives('meanwhile');
  await arrives('after');
});
