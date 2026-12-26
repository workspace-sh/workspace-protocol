// A first join from an invite where neither device can look anything up: each is on a DHT of its own, so only
// the relay joins them. The inviter waits there under the invite's key, and the joiner goes to it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import type { CreateRuntimeOptions } from '@workspace.sh/p2p-runtime';
import { decodeInvite } from '@workspace.sh/portable-bootstrap';
import { Workspace } from '../src/index.ts';
import { startTestRelay } from '../../p2p-runtime/tests/helpers/test-relay.ts';

const require = createRequire(import.meta.url);
const text = (b: Uint8Array) => new TextDecoder().decode(b);

test('an invite is claimed through the relay alone, twice, and what is written after arrives', { timeout: 180_000 }, async (t) => {
  const nets = await Promise.all([1, 2, 3].map(() => require('hyperdht/testnet.js')(3)));
  const relay = await startTestRelay();
  const base = await mkdtemp(join(tmpdir(), 'ws-invite-relay-'));
  const closers: Array<() => Promise<unknown>> = [];
  t.after(async () => {
    for (const c of closers.reverse()) await c().catch(() => {});
    await relay.close();
    for (const n of nets) await n.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: join(base, dir) });
  const a = await Workspace.create({ createRuntime: runtimeIn('a'), folder: join(base, 'A'), rootSeed: new Uint8Array(32).fill(91), identitySeed: new Uint8Array(32).fill(92), bootstrap: nets[0].bootstrap, relays: [relay.url] });
  closers.push(() => a.close());
  await a.write(new TextEncoder().encode(JSON.stringify({ v: 2, text: 'before anyone joined' })), { paths: ['x.md'] });

  const joinAs = async (n: number) => {
    const link = (await a.createInvite({ role: 'editor' })).link;
    const started = Date.now();
    const w = await Workspace.askToJoin({
      createRuntime: runtimeIn(`j${n}`), link: `workspace://v1/${a.id}`, folder: join(base, `J${n}`), identitySeed: new Uint8Array(32).fill(92 + n),
      name: `j${n}`, invite: decodeInvite(link.slice(link.indexOf('#invite=') + 8)), bootstrap: nets[n].bootstrap, relays: [relay.url], timeoutMs: 60_000,
    });
    closers.push(() => w.close());
    t.diagnostic(`joined in ${Date.now() - started} ms`);
    return w;
  };
  const has = async (w: Workspace, what: string) => {
    for (const end = Date.now() + 60_000; !(await w.entries()).some((e) => text(e).includes(what)); ) {
      assert.ok(Date.now() < end, `${what} arrives`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const b = await joinAs(1);
  await has(b, 'before anyone joined');
  const c = await joinAs(2);
  await a.write(new TextEncoder().encode(JSON.stringify({ v: 2, text: 'after both joined' })), { paths: ['x.md'] });
  await has(b, 'after both joined');
  await has(c, 'after both joined');
});

test('joined and closed at once, as the apps do, it is opened again and gets everything', { timeout: 120_000 }, async (t) => {
  const nets = await Promise.all([1, 2].map(() => require('hyperdht/testnet.js')(3)));
  const relay = await startTestRelay();
  const base = await mkdtemp(join(tmpdir(), 'ws-invite-reopen-'));
  const closers: Array<() => Promise<unknown>> = [];
  t.after(async () => {
    for (const c of closers.reverse()) await c().catch(() => {});
    await relay.close();
    for (const n of nets) await n.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const at = (dir: string) => ({ createRuntime: (opts: CreateRuntimeOptions) => createRuntime(opts), storage: join(base, dir), relays: [relay.url] });
  const a = await Workspace.create({ ...at('a'), folder: join(base, 'A'), rootSeed: new Uint8Array(32).fill(94), identitySeed: new Uint8Array(32).fill(95), bootstrap: nets[0].bootstrap });
  closers.push(() => a.close());
  await a.write(new TextEncoder().encode(JSON.stringify({ v: 2, text: 'already there' })), { paths: ['x.md'] });
  const link = (await a.createInvite({ role: 'editor' })).link;
  const b = { ...at('b'), folder: join(base, 'B'), identitySeed: new Uint8Array(32).fill(96), bootstrap: nets[1].bootstrap };
  await (await Workspace.askToJoin({ ...b, link: `workspace://v1/${a.id}`, name: 'b', invite: decodeInvite(link.slice(link.indexOf('#invite=') + 8)), timeoutMs: 60_000 })).close();

  const again = await Workspace.open(b);
  closers.push(() => again.close());
  for (const end = Date.now() + 60_000; !(await again.entries()).some((e) => text(e).includes('already there')); ) {
    assert.ok(Date.now() < end, 'what was already there arrives');
    await new Promise((r) => setTimeout(r, 100));
  }
});

test('met directly and through the relay at once, a device is let in, and the one use is spent once', { timeout: 180_000 }, async (t) => {
  const net = await require('hyperdht/testnet.js')(3);
  const relay = await startTestRelay();
  const base = await mkdtemp(join(tmpdir(), 'ws-invite-both-'));
  const closers: Array<() => Promise<unknown>> = [];
  t.after(async () => {
    for (const c of closers.reverse()) await c().catch(() => {});
    await relay.close();
    await net.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const on = (dir: string) => ({ createRuntime: (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: join(base, dir) }), bootstrap: net.bootstrap, relays: [relay.url] });
  const a = await Workspace.create({ ...on('a'), folder: join(base, 'A'), rootSeed: new Uint8Array(32).fill(71), identitySeed: new Uint8Array(32).fill(72) });
  closers.push(() => a.close());
  for (let n = 1; n <= 4; n++) {
    const link = (await a.createInvite({ role: 'editor' })).link;
    const ask = (dir: string, seed: number) =>
      Workspace.askToJoin({ ...on(dir), link: `workspace://v1/${a.id}`, folder: join(base, dir), identitySeed: new Uint8Array(32).fill(seed), name: dir, invite: decodeInvite(link.slice(link.indexOf('#invite=') + 8)), timeoutMs: 60_000 });
    const joined = await ask(`J${n}`, 72 + n);
    closers.push(() => joined.close());
    if (n === 4) await assert.rejects(ask('Other', 99), /already been used/, 'another device can’t use it');
  }
  assert.equal((await a.listMembers()).filter((m) => m.did !== a.did).length, 4, 'each once');
});
