// Who answers a link: only a device holding the link's own key, which the
// relay asks for before letting it wait and the guest's handshake proves
// (docs/network/live-share.md, "Who answers").

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import b4a from 'b4a';
import c from 'compact-encoding';
import Protomux from 'protomux';

import { startRelayServer } from '../../relay/src/node.ts';
import { didFromSeed } from '@workspace.sh/p2p-runtime';
import { keyPairFromSeed } from '@workspace.sh/p2p-runtime/did';
import { meetAt } from '@workspace.sh/p2p-runtime/relay';
import { createEnvelope } from '@workspace.sh/portable-bootstrap';
import { principalFromSeed, type Did } from '@workspace.sh/ucan-boundary';
import { connect, decodeShareLink, ShareUnavailable } from '@workspace.sh/workspace/share';
import { SHARE_PROTOCOL, frame, unframe } from '../../workspace/src/share/wire.ts';

import { startSharing, type RecordedShare } from '../src/host.ts';

const relay = await startRelayServer({ limits: { waitMs: 3_000 }, maxPerAddress: 1000 });
after(() => relay.close());

const nothing = {
  list: async () => [],
  size: async () => null,
  stamp: async () => null,
  readRange: async () => null,
  writeBytes: async () => {},
  mkdir: async () => {},
  rename: async () => {},
  remove: async () => {},
};

/** Someone who knows where a link's guest goes, and tries to answer there without its key. */
async function pose(meet: string, role: 'serve' | 'host', key = new Uint8Array(32).fill(99)): Promise<{ answered(): boolean; close(): void }> {
  let answered = false;
  let conn: { destroy(): void; on(e: string, f: () => void): void } | null = null;
  void meetAt({ url: relay.url, keyPair: keyPairFromSeed(key), key: meet, role, timeoutMs: 3_000 }).then((c) => {
    conn = c;
    answered = c !== null;
    c?.on('error', () => {});
  }, () => {});
  await new Promise((r) => setTimeout(r, 200));
  return { answered: () => answered, close: () => conn?.destroy() };
}

const ROOT = new Uint8Array(32).fill(1);
const MEMBER = new Uint8Array(32).fill(7);
const rootDid = didFromSeed(ROOT) as Did;
const offline = (e: unknown) => e instanceof ShareUnavailable && e.reason === 'offline';
const off = (e: unknown) => e instanceof ShareUnavailable && e.reason === 'revoked';
const real = { ...nothing, size: async () => 4, readRange: async () => new Uint8Array(b4a.from('real')) };

async function sharing(seed = MEMBER, role: 'editor' | 'viewer' = 'editor') {
  const { ucan } = await createEnvelope({ did: didFromSeed(seed), resource: 'workspace://v1/test', key: new Uint8Array(32).fill(9), role }, await principalFromSeed(ROOT));
  const s = await startSharing({ seed, rootDid, membership: () => ucan, relay: relay.url, fs: real });
  after(() => s.close());
  return s;
}

type Made = Awaited<ReturnType<Awaited<ReturnType<typeof sharing>>['share']>>;
const record = (s: Made): RecordedShare => ({ id: s.id, meet: s.meet, host: s.host, guest: s.guest, access: s.link.access!, paths: ['plan.md'], expiresAt: null, grant: s.grant });

test('nobody without the link’s key can answer it', async () => {
  const s = await sharing();
  const share = await s.share({ paths: ['plan.md'], access: 'view', expiresAt: null });
  await s.close();
  for (const role of ['serve', 'host'] as const) {
    const posing = await pose(share.meet, role);
    await assert.rejects(connect(share.fragment, { timeoutMs: 2_000 }), offline, role);
    assert.equal(posing.answered(), false, `${role}: never paired with the guest`);
    posing.close();
  }
});

test('any member holding the key serves a link, its maker offline; a link from the root too', async () => {
  const maker = await sharing();
  const share = await maker.share({ paths: ['plan.md'], access: 'view', expiresAt: null });
  await maker.close();
  const other = await sharing(new Uint8Array(32).fill(6));
  other.serve(record(share));
  const files = await connect(share.fragment, { timeoutMs: 5_000 });
  assert.equal(await files.fs.readText('plan.md'), 'real');
  files.close();

  const root = await startSharing({ seed: ROOT, relay: relay.url, fs: nothing });
  after(() => root.close());
  const own = await root.share({ paths: ['plan.md'], access: 'edit', expiresAt: null });
  (await connect(own.fragment, { timeoutMs: 5_000 })).close();
});

test('turned off is final: whoever still holds the key can’t serve it again', async () => {
  const maker = await sharing();
  const share = await maker.share({ paths: ['plan.md'], access: 'view', expiresAt: null });
  (await connect(share.fragment, { timeoutMs: 5_000 })).close();
  share.revoke();
  await new Promise((r) => setTimeout(r, 500));
  await maker.close();
  const holder = await sharing(new Uint8Array(32).fill(6));
  holder.serve(record(share));
  await assert.rejects(connect(share.fragment, { timeoutMs: 5_000 }), off);
});

test('a link made before links had keys says it no longer works, not that nobody is there', async () => {
  // Version 2, kind 0: the sharing device's key where the link's own is now.
  const bytes = [2, 0, 1, ...new Array(32).fill(1), ...new Array(32).fill(2), ...new Array(16).fill(3)];
  let old = '';
  let value = 0;
  let bits = 0;
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffffff;
    for (bits += 8; bits >= 5; ) old += 'ybndrfg8ejkmcpqxot1uwisza345h769'[(value >>> (bits -= 5)) & 31];
  }
  if (bits > 0) old += 'ybndrfg8ejkmcpqxot1uwisza345h769'[(value << (5 - bits)) & 31];
  await assert.rejects(connect(old, { timeoutMs: 2_000 }), (e: unknown) => off(e) && /no longer works/.test((e as Error).message));
});

test('a Viewer’s device answers a view link it holds, and not an edit link', async () => {
  const maker = await sharing();
  const view = await maker.share({ paths: ['plan.md'], access: 'view', expiresAt: null });
  const edit = await maker.share({ paths: ['plan.md'], access: 'edit', expiresAt: null });
  await maker.close();
  const viewer = await sharing(new Uint8Array(32).fill(8), 'viewer');
  viewer.serve(record(view));
  viewer.serve(record(edit));

  const files = await connect(view.fragment, { timeoutMs: 5_000 });
  assert.equal(await files.fs.readText('plan.md'), 'real');
  files.close();
  await assert.rejects(connect(edit.fragment, { timeoutMs: 3_000 }), offline);
  assert.equal(decodeShareLink(edit.fragment).access, undefined);
});

test('a device waits for a link’s guest only while it has what the link covers', async () => {
  const maker = await sharing();
  const view = await maker.share({ paths: ['plan.md'], access: 'view', expiresAt: null });
  await maker.close();

  let here = false;
  const { ucan } = await createEnvelope({ did: didFromSeed(new Uint8Array(32).fill(6)), resource: 'workspace://v1/test', key: new Uint8Array(32).fill(9), role: 'editor' }, await principalFromSeed(ROOT));
  const other = await startSharing({ seed: new Uint8Array(32).fill(6), rootDid, membership: () => ucan, relay: relay.url, fs: { ...real, list: async () => null, size: async () => (here ? 4 : null) } });
  after(() => other.close());
  other.serve(record(view));
  // Still syncing: nothing is offered, rather than an empty share.
  await assert.rejects(connect(view.fragment, { timeoutMs: 3_000 }), offline);
  here = true;
  const files = await connect(view.fragment, { timeoutMs: 8_000 });
  assert.equal(await files.fs.readText('plan.md'), 'real');
  files.close();
  here = false;
  await new Promise((r) => setTimeout(r, 6_000));
  await assert.rejects(connect(view.fragment, { timeoutMs: 3_000 }), offline, 'and it stops when the file goes');
});
