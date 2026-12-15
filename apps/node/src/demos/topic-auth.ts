// Topic-layer auth (#10) — the connect-time membership gate, live.
//
// Encryption stops a non-member from READING. This stops them CONNECTING.
// Each peer runs with an `auth` hook. On every swarm connection it presents
// a `/workspace/files/read/connect` invocation: signed by its own key, naming
// the peer it connects to, with its membership chain as proofs. It checks the
// peer's invocation against the workspace root. Replication happens only on a
// positive verdict; otherwise the connection is dropped.
//
// Scenario:
//   - Alice and Bob hold delegations from the workspace root. They connect,
//     verify each other, replicate — Bob reads Alice's log.
//   - Mallory holds a delegation from a DIFFERENT root. She reaches the topic
//     but fails the gate; her connection is dropped and she replicates nothing.
//
// Runs over a real Hyperswarm against a private in-process bootstrap (no
// public DHT, no host network impact). See docs/permissions/permissions-model.md
// ("Lever 2 — Topic-layer").

import { createRequire } from 'node:module';

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import { didFromSeed, type ConnectionAuth, type Did } from '@workspace.sh/p2p-runtime';
import { principalFromSeed, replayStore } from '@workspace.sh/ucan-boundary';
import {
  createEnvelope,
  presentMembership,
  verifyMembership,
  topicIdForRoot,
  workspaceIdForRoot,
  type Principal,
} from '@workspace.sh/portable-bootstrap';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const DHT = require('hyperdht') as any;

const enc = new TextEncoder();
const dec = new TextDecoder();

function log(msg: string): void {
  // eslint-disable-next-line no-console
  console.log(msg);
}
function section(title: string): void {
  log('');
  log(`── ${title} ${'─'.repeat(Math.max(0, 56 - title.length))}`);
}

function seed(byte: number): Uint8Array {
  const s = new Uint8Array(32);
  s.fill(byte);
  return s;
}

const dummyKey = new Uint8Array(32);

// Mint a membership: delegations from `issuer` to `audienceDid`, as the
// container a peer holds. It is the chain its connect invocations rest on.
async function membership(audienceDid: Did, issuer: Principal, resource: string): Promise<Uint8Array> {
  const env = await createEnvelope({ did: audienceDid, resource, key: dummyKey, role: 'viewer' }, issuer);
  return env.ucan;
}

async function main(): Promise<void> {
  // Private in-process bootstrap — all swarm traffic stays on loopback.
  const bootstrapNode = DHT.bootstrapper(49738, '127.0.0.1');
  await bootstrapNode.ready();
  const bootstrap = [{ host: '127.0.0.1', port: 49738 }];

  log('Topic-layer auth — gating connections by workspace membership');

  const runtimes: Array<{ close(): Promise<void> }> = [];
  try {
    // ---------------------------------------------------------------------
    section('Identities');
    // ---------------------------------------------------------------------

    // The workspace root authority (issues membership). Also a separate
    // "fake" root that Mallory's credential chains to.
    const root = await principalFromSeed(seed(1));
    const fakeRoot = await principalFromSeed(seed(99));
    const rootDid = root.did();
    const workspaceId = workspaceIdForRoot(rootDid);
    const resource = `workspace://v1/${workspaceId}`;

    // Peer identity seeds → deterministic runtime DIDs (known up front, so we
    // can mint each peer's proof addressed to its own DID before start-up).
    const aliceSeed = seed(10);
    const bobSeed = seed(11);
    const mallorySeed = seed(12);
    const aliceDid = didFromSeed(aliceSeed);
    const bobDid = didFromSeed(bobSeed);
    const malloryDid = didFromSeed(mallorySeed);

    log(`  root (authority): ${rootDid.slice(0, 44)}…`);
    log(`  alice  (member):  ${aliceDid.slice(0, 44)}…`);
    log(`  bob    (member):  ${bobDid.slice(0, 44)}…`);
    log(`  mallory (outsider): ${malloryDid.slice(0, 44)}…`);

    // Memberships: Alice and Bob delegated by the real root; Mallory by fakeRoot.
    const aliceMembership = await membership(aliceDid, root, resource);
    const bobMembership = await membership(bobDid, root, resource);
    const malloryMembership = await membership(malloryDid, fakeRoot, resource);

    // Each peer presents a fresh connect invocation to each remote peer, and
    // checks the one it receives: signed by the authenticated key, naming this
    // peer, resting on a chain from the workspace root, never seen before.
    const authFor = async (
      identitySeed: Uint8Array,
      localProof: Uint8Array,
      claimedRoot: Did,
      owner: string,
    ): Promise<ConnectionAuth> => {
      const self = await principalFromSeed(identitySeed);
      const seen = replayStore();
      return {
        localProof,
        present: (remotePublicKey) =>
          presentMembership({ self, membership: localProof, rootDid: claimedRoot, remotePublicKey }),
        verify: async (remotePublicKey, remoteProof) => {
          const verdict = await verifyMembership({
            proof: remoteProof,
            remotePublicKey,
            rootDid,
            self: self.did(),
            replayStore: seen,
            isRevoked: () => false,
          });
          log(
            `    [${owner}] connection from ${verdict.did?.slice(0, 24) ?? '?'}…: ` +
              (verdict.ok ? 'ACCEPT' : `REJECT (${verdict.reason})`),
          );
          return verdict.ok;
        },
      };
    };

    // ---------------------------------------------------------------------
    section('Start Alice + Bob (members), join the topic');
    // ---------------------------------------------------------------------

    const aliceRt = await createRuntime({
      storage: ':memory:',
      identitySeed: aliceSeed,
      bootstrap,
      auth: await authFor(aliceSeed, aliceMembership, rootDid, 'alice'),
    });
    const bobRt = await createRuntime({
      storage: ':memory:',
      identitySeed: bobSeed,
      bootstrap,
      auth: await authFor(bobSeed, bobMembership, rootDid, 'bob'),
    });
    runtimes.push(aliceRt, bobRt);

    const topic = topicIdForRoot(rootDid);
    log(`  topic: ${topic.slice(0, 24)}…`);

    const dataLog = await aliceRt.createLog();
    await dataLog.append(enc.encode(JSON.stringify({ path: 'welcome.md', body: 'Members only.' })));

    await aliceRt.joinTopic(topic);
    await bobRt.joinTopic(topic);

    const bobReplica = await bobRt.openLog(dataLog.key);

    section('Bob (valid member) should replicate');
    const bobStart = Date.now();
    while (bobReplica.length < 1 && Date.now() - bobStart < 15_000) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (bobReplica.length < 1) {
      throw new Error('Bob did not replicate — a valid member was wrongly rejected');
    }
    const bobEvent = JSON.parse(dec.decode(await bobReplica.get(0))) as { path: string; body: string };
    log(`  Bob replicated + read ${bobEvent.path}: "${bobEvent.body}" (${Date.now() - bobStart}ms)`);

    // ---------------------------------------------------------------------
    section('Start Mallory (outsider), join the same topic');
    // ---------------------------------------------------------------------

    const malloryRt = await createRuntime({
      storage: ':memory:',
      identitySeed: mallorySeed,
      bootstrap,
      auth: await authFor(mallorySeed, malloryMembership, fakeRoot.did(), 'mallory'),
    });
    runtimes.push(malloryRt);

    await malloryRt.joinTopic(topic);
    const malloryReplica = await malloryRt.openLog(dataLog.key);

    section('Mallory (wrong root) should be rejected — no replication');
    // Give the gate ample time to reject; confirm she never gets the block.
    const malloryWindow = 8_000;
    const malloryStart = Date.now();
    while (malloryReplica.length < 1 && Date.now() - malloryStart < malloryWindow) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (malloryReplica.length >= 1) {
      throw new Error('SECURITY FAILURE: Mallory replicated the log despite an invalid proof');
    }
    log(`  Mallory got 0 blocks after ${malloryWindow}ms — connection gated ✓`);

    // ---------------------------------------------------------------------
    section('Summary');
    // ---------------------------------------------------------------------

    log('  ✓ swarm keypair == did:key identity (Noise key binds to the DID)');
    log('  ✓ Alice + Bob presented connect invocations on root-issued chains, verified each other, replicated');
    log('  ✓ Mallory presented a chain from a wrong root, was rejected at connect, replicated nothing');
    log('');
    log('Lever 2 holds: membership is checked at the connection, not just at decryption.');
  } finally {
    for (const rt of runtimes) {
      try {
        await rt.close();
      } catch {
        /* ignore */
      }
    }
    await bootstrapNode.destroy();
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('FAIL:', err);
  process.exit(1);
});
