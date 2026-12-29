// A device that may no longer edit stops answering a form's link once it
// knows, as the apps run it: a visitor is told nobody is there, never that an
// answer was added when it reached no table (docs/network/live-share.md,
// "Who answers"). And its stopping leaves the link on for everyone else.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import type { CreateRuntimeOptions } from '@workspace.sh/p2p-runtime';
import { startRelayServer } from '../../relay/src/node.ts';
import { Workspace } from '../src/index.ts';
import { RemoteWorkspace } from '../src/ipc/remote-base.ts';
import { InProcessTransport } from '../src/ipc/remote.in-process.ts';
import { sharingHost } from '../src/ipc/share-host.ts';
import { openForm, type FormUnavailable } from '../src/share/form.ts';
import type { FormHost } from '../src/share/form-wire.ts';

const require = createRequire(import.meta.url);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const seed = (n: number) => new Uint8Array(32).fill(n);
const ROOT = seed(71);
const A = seed(72);
const B = seed(73);
const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: dir });
const until = async (what: string, check: () => boolean | Promise<boolean>, ms = 60_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
};
const fails = (reason: string) => (e: unknown) => {
  assert.equal((e as FormUnavailable).reason, reason, String(e));
  return true;
};

for (const [what, lose] of [
  ['removed', (a: RemoteWorkspace, b: RemoteWorkspace) => a.revokeMember(b.did)],
  ['made a Viewer', (a: RemoteWorkspace, b: RemoteWorkspace) => a.setMemberRole(b.did, 'viewer')],
] as const) {
  test(`a device ${what} takes no more of a form's answers, and the link stays on`, { timeout: 240_000 }, async (t) => {
    const testnet = await require('hyperdht/testnet.js')(4);
    const bootstrap = testnet.bootstrap;
    const relay = await startRelayServer({ limits: { waitMs: 10_000 }, maxPerAddress: 1000 });
    const base = await mkdtemp(join(tmpdir(), 'ws-share-removed-'));
    const transports = new Set<InProcessTransport>();
    t.after(async () => {
      for (const x of transports) await x.close().catch(() => {});
      await relay.close();
      await testnet.destroy();
      await rm(base, { recursive: true, force: true });
    });
    const { decodeInvite } = await import('@workspace.sh/portable-bootstrap');
    const made = await Workspace.create({ createRuntime: runtimeIn(join(base, 'a-store')), folder: join(base, 'A'), rootSeed: ROOT, identitySeed: A, bootstrap });
    const invite = (await made.createInvite()).link;
    const joined = await Workspace.askToJoin({
      createRuntime: runtimeIn(join(base, 'b-store')),
      link: `workspace://v1/${made.id}`,
      folder: join(base, 'B'),
      identitySeed: B,
      name: 'B',
      invite: decodeInvite(invite.slice(invite.indexOf('#invite=') + '#invite='.length)),
      bootstrap,
      timeoutMs: 60_000,
    });
    await joined.close();
    await made.close();

    const open = async (name: string, identity: Uint8Array, root?: Uint8Array) => {
      const transport = new InProcessTransport({ bootstrap, relays: [relay.url], startSharing: sharingHost({ watch: false }) } as never);
      transports.add(transport);
      const folder = join(base, name);
      const ws = await RemoteWorkspace.fromTransport(transport, {
        method: 'wsOpen',
        folder,
        storage: join(base, `${name.toLowerCase()}-store`),
        identitySeedHex: hex(identity),
        ...(root ? { rootSeedHex: hex(root) } : {}),
        bootstrap,
      });
      return { ws, opened: { folder, identitySeedHex: hex(identity) } };
    };
    const app = (): { took: string[]; host: FormHost } => {
      const took: string[] = [];
      return {
        took,
        host: {
          form: async () => new TextEncoder().encode('{"q":1}'),
          add: async (_path, _view, entry) => (took.push(new TextDecoder().decode(entry.bytes)), 'added'),
          own: async () => false,
        },
      };
    };

    const a = await open('A', A, ROOT);
    const b = await open('B', B);
    const link = await a.ws.shareForm({ ...a.opened, path: join(base, 'A', 'Intake.table'), view: 'view-1', expiresAt: null });
    await until('B to have the link', async () => (await b.ws.linkShares()).some((l) => l.id === link.id));
    const appB = app();
    await b.ws.answerForms(b.opened, appB.host);
    const form = await openForm(link.fragment, { timeoutMs: 30_000 });
    await form.add(new TextEncoder().encode('before'), { timeoutMs: 30_000 });
    assert.deepEqual(appB.took, ['before']);

    await lose(a.ws, b.ws);
    await until('B to know', async () => {
      const status = await b.ws.status();
      return status.accessRevokedAt !== undefined || status.role === 'viewer';
    });
    // Removed, it lets a visitor go at once. It looks at which links are its to answer every 15 s.
    if (what === 'removed') await assert.rejects(form.add(new TextEncoder().encode('after'), { timeoutMs: 5_000 }), fails('offline'));
    await new Promise((r) => setTimeout(r, 17_000));
    await assert.rejects(openForm(link.fragment, { timeoutMs: 4_000 }), fails('offline'));
    assert.deepEqual(appB.took, ['before']);

    // The link itself is on: A answers it.
    const appA = app();
    await a.ws.answerForms(a.opened, appA.host);
    await form.add(new TextEncoder().encode('to A'), { timeoutMs: 30_000 });
    assert.deepEqual(appA.took, ['to A']);
    assert.deepEqual(appB.took, ['before']);
  });
}
