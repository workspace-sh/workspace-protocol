// A join that waits for someone who isn't there doesn't hold up another on the same device.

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
const inviteOf = (link: string) => decodeInvite(link.slice(link.indexOf('#invite=') + 8));

test('an invite nobody answers, still waiting, does not hold up one that is', { timeout: 150_000 }, async (t) => {
  const nets = await Promise.all([1, 2].map(() => require('hyperdht/testnet.js')(3)));
  const relay = await startTestRelay();
  const base = await mkdtemp(join(tmpdir(), 'ws-dead-join-'));
  const closers: Array<() => Promise<unknown>> = [];
  t.after(async () => {
    for (const c of closers.reverse()) await c().catch(() => {});
    await relay.close();
    for (const n of nets) await n.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: join(base, dir) });
  const make = (n: number) => Workspace.create({ createRuntime: runtimeIn(`a${n}`), folder: join(base, `A${n}`), rootSeed: new Uint8Array(32).fill(100 + n), identitySeed: new Uint8Array(32).fill(110 + n), bootstrap: nets[0].bootstrap, relays: [relay.url] });
  const gone = await make(1);
  const dead = { id: gone.id, link: (await gone.createInvite({ role: 'editor' })).link };
  await gone.close();
  const here = await make(2);
  closers.push(() => here.close());
  const live = (await here.createInvite({ role: 'editor' })).link;

  const stop = new AbortController();
  const ask = (id: string, link: string, dir: string, signal?: AbortSignal) =>
    Workspace.askToJoin({ createRuntime: runtimeIn(dir), link: `workspace://v1/${id}`, folder: join(base, dir + '-f'), identitySeed: new Uint8Array(32).fill(120), name: 'j', invite: inviteOf(link), bootstrap: nets[1].bootstrap, relays: [relay.url], timeoutMs: 60_000, ...(signal ? { signal } : {}) });
  const waiting = ask(dead.id, dead.link, 'j-dead', stop.signal).then(() => 'joined', (e: Error) => e.message);
  await new Promise((r) => setTimeout(r, 6_000));
  const started = Date.now();
  const joined = await ask(here.id, live, 'j-live');
  closers.push(() => joined.close());
  t.diagnostic(`joined in ${Date.now() - started} ms with another still waiting`);
  assert.equal(joined.id, here.id);
  stop.abort();
  assert.notEqual(await waiting, 'joined');
});
