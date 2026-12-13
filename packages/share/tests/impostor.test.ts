// Who answers a link: anyone who knows its meeting key can wait at the relay
// under it, so what the guest checks of the device it met is all that stands
// between it and a stranger (docs/network/live-share.md, "Who answers").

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
import { containerDecode, containerEncode, principalFromSeed, readDelegation, type Did } from '@workspace.sh/ucan-boundary';
import { connect, decodeShareLink, ShareUnavailable } from '@workspace.sh/workspace/share';
import { SHARE_PROTOCOL, frame, unframe } from '../../workspace/src/share/wire.ts';

import { startSharing } from '../src/host.ts';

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

/** The relay's operator, say: it knows where the link's guest meets a member, and nothing else of the link. */
async function pose(meet: string, key = new Uint8Array(32).fill(99), proof: Uint8Array | null = null): Promise<{ close(): void }> {
  const conn = await meetAt({ url: relay.url, keyPair: keyPairFromSeed(key), key: meet, role: 'serve' });
  conn.on('error', () => {});
  const channel = Protomux.from(conn).createChannel({ protocol: SHARE_PROTOCOL })!;
  const message = channel.addMessage({
    encoding: c.raw,
    onmessage: (bytes: Uint8Array) => {
      const { header } = unframe(bytes);
      if (header.t === 'hello') message.send(frame({ t: 'ready', access: 'view', expiresAt: null }, proof));
      else message.send(frame({ t: 'res', n: header.n, result: { size: 6 } }, b4a.from('forged')));
    },
  });
  channel.open();
  return { close: () => conn.destroy() };
}

const ROOT = new Uint8Array(32).fill(1);
const MEMBER = new Uint8Array(32).fill(7);
const rootDid = didFromSeed(ROOT) as Did;
const offline = (e: unknown) => e instanceof ShareUnavailable && e.reason === 'offline';

async function sharing(role: 'editor' | 'viewer' = 'editor') {
  const { ucan } = await createEnvelope({ did: didFromSeed(MEMBER), resource: 'workspace://v1/test', key: new Uint8Array(32).fill(9), role }, await principalFromSeed(ROOT));
  const s = await startSharing({ seed: MEMBER, rootDid, membership: () => ucan, relay: relay.url, fs: { ...nothing, size: async () => 4, readRange: async () => new Uint8Array(b4a.from('real')) } });
  after(() => s.close());
  return s;
}

test('a stranger who knows the meeting key is taken for a member, unless the guest asks for proof', async () => {
  const s = await sharing();
  const share = await s.share({ paths: ['plan.md'], access: 'view', expiresAt: null });
  await s.close();

  // What a link's guest does today: it takes whoever answers.
  const first = pose(share.meet);
  const files = await connect(share.fragment, { timeoutMs: 5_000 });
  assert.equal(await files.fs.readText('plan.md'), 'forged');
  files.close();
  (await first).close();

  const { grant } = decodeShareLink(share.fragment);
  const members = (await Promise.all(containerDecode(grant).map(readDelegation))).filter((d) => d.issuer === rootDid);
  for (const [name, proof] of [
    ['nothing', null],
    ['the link’s grant', grant],
    ['the chain of the member who made the link', containerEncode(members.map((d) => d.bytes), 'bytes')],
  ] as [string, Uint8Array | null][]) {
    const posing = pose(share.meet, undefined, proof);
    await assert.rejects(connect(share.fragment, { timeoutMs: 5_000, requireMember: true }), offline, name);
    (await posing).close();
  }
});

test('a member proves itself to a guest that asks, for a view link and an edit link', async () => {
  const s = await sharing();
  for (const access of ['view', 'edit'] as const) {
    const share = await s.share({ paths: ['plan.md'], access, expiresAt: null });
    const files = await connect(share.fragment, { timeoutMs: 5_000, requireMember: true });
    assert.equal(await files.fs.readText('plan.md'), 'real');
    files.close();
    share.revoke();
  }
  // The root itself needs no chain: its key is the one the grant names.
  const root = await startSharing({ seed: ROOT, relay: relay.url, fs: nothing });
  after(() => root.close());
  const share = await root.share({ paths: ['plan.md'], access: 'edit', expiresAt: null });
  (await connect(share.fragment, { timeoutMs: 5_000, requireMember: true })).close();
});
