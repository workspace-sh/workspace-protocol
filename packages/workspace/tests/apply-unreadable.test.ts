// A record that can't be read is skipped: whatever any writer puts in the log, the log goes on, the same on
// every device.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import type { CreateRuntimeOptions } from '@workspace.sh/p2p-runtime';
import { didFromSeed } from '@workspace.sh/p2p-runtime';
import { invocationContainer, invoke, principalFromSeed, type Did } from '@workspace.sh/ucan-boundary';

import * as B from '../src/base.ts';
import { Workspace } from '../src/index.ts';

const require = createRequire(import.meta.url);
const ROOT = new Uint8Array(32).fill(61);
const runtimeIn = (dir: string) => (opts: CreateRuntimeOptions) => createRuntime({ ...opts, storage: dir });

async function until(what: string, check: () => Promise<boolean>, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const KINDS: Record<string, string[]> = {
  member: [B.MEMBERS_ADD], key: [B.KEY_MINT, B.KEY_GIVE], grant: [B.SHARE], ungrant: [B.SHARE], group: ['/workspace/manage/groups'],
  relays: [B.SETTINGS_RELAYS], role: [B.MEMBERS_ROLE], remove: [B.MEMBERS_REMOVE], invite: [], uninvite: [B.MEMBERS_UNINVITE], deliver: [],
  device: [], person: [B.ATTRIBUTE], join: [B.JOIN], share: [B.SHARE], unshare: [B.SHARE], form: ['/workspace/forms/publish'],
  'form-entry': ['/workspace/forms/submit'], 'form-taken': ['/workspace/forms/take'], name: [], nothing: [],
};
const FIELDS = ['did', 'path', 'role', 'at', 'invite', 'scoped', 'group', 'op', 'name', 'envelope', 'ungrant', 'allow', 'only', 'id', 'epoch', 'scope', 'sealedBy', 'share', 'access', 'expiresAt', 'guest', 'updatedAt', 'meet', 'grant', 'hostDid', 'hostBoxes', 'revoke', 'writerKey', 'base', 'person', 'parts', 'blobs', 'view', 'form', 'table', 'definition', 'senders', 'sealer', 'entry', 'body', 'box', 'members', 'groups', 'chain', 'cert', 'self', 'membership', 'ucan', 'v'];

// A generator that repeats from its seed, so a failure can be run again.
function random(seed: number) {
  let s = seed >>> 0;
  return (n: number) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return (s >>> 8) % n;
  };
}

function junk(next: (n: number) => number, depth = 0): unknown {
  const did = didFromSeed(new Uint8Array(32).fill(next(200) + 1));
  const texts = ['', 'x', 'did:key:z', 'did:key:z0', 'did:key:zzzzzzzz', did, '../..', 'a/../../b', '/', '.workspace/keys', 'a'.repeat(5000), 'f'.repeat(64), '0'.repeat(64), 'AAAA', '!!!', '{"a":1}', 'view', 'edit', 'form', 'file', 'folder', 'root', 'path', 'group', 'add', 'editor', 'admin', 'x.table', 'B/'];
  const pick = next(depth > 2 ? 6 : 9);
  if (pick === 0) return null;
  if (pick === 1) return next(2) === 0;
  if (pick === 2) return [0, -1, 1, 1.5, 1e308, Number.MAX_SAFE_INTEGER][next(6)];
  if (pick < 6) return texts[next(texts.length)];
  if (pick === 6) return Array.from({ length: next(4) }, () => junk(next, depth + 1));
  const o: Record<string, unknown> = {};
  for (let i = next(6); i > 0; i--) o[[...FIELDS, 'to', 'under', 'kind', 'all', '__proto__', 'toString'][next(FIELDS.length + 6)]!] = junk(next, depth + 1);
  return o;
}

test('no record, however it is made, stops the log', { timeout: 300_000 }, async (t) => {
  const testnet = await require('hyperdht/testnet.js')(3);
  const base = await mkdtemp(join(tmpdir(), 'ws-unreadable-'));
  const owner = await Workspace.create({ createRuntime: runtimeIn(join(base, 'store')), folder: join(base, 'w'), rootSeed: ROOT, bootstrap: testnet.bootstrap });
  t.after(async () => {
    await owner.close().catch(() => {});
    await testnet.destroy();
    await rm(base, { recursive: true, force: true });
  });
  const o = owner as any;
  const root = await principalFromSeed(ROOT);
  const next = random(20261224);
  const signed = async (cmd: string, args: Record<string, unknown>) =>
    Buffer.from(invocationContainer(await invoke({ issuer: root, subject: root.did() as Did, cmd, args, proofs: [], expiration: null }))).toString('base64');

  let written = 0;
  for (let round = 0; round < 40; round++) {
    for (const [kind, cmds] of Object.entries(KINDS)) {
      const record: Record<string, unknown> = { t: kind };
      for (let i = next(6); i > 0; i--) record[FIELDS[next(FIELDS.length)]!] = junk(next);
      // Signed by the Owner where the kind is an invocation, so what it says is read and not only its signature.
      if (cmds.length > 0 && next(4) !== 0) {
        const args: Record<string, unknown> = {};
        for (const f of FIELDS) if (next(3) === 0) args[f] = junk(next);
        if (next(2) === 0) Object.assign(args, { did: didFromSeed(new Uint8Array(32).fill(next(200) + 1)), path: 'B/', role: 'editor', share: 's', updatedAt: 1, access: 'view', scope: junk(next), writerKey: o.base.localWriterKey, base: o.base.key });
        const clean = JSON.parse(JSON.stringify(args)) as Record<string, unknown>;
        record.ucan = await signed(cmds[next(cmds.length)]!, clean).catch(() => 'not an invocation');
      }
      await B.appendManaging(o.base, record as never);
      written++;
    }
  }

  // And, for each kind, a record that would be taken, with one thing in it wrong at a time: what gets furthest.
  const did200 = didFromSeed(new Uint8Array(32).fill(200));
  const hex64 = 'ab'.repeat(32);
  const keyed = { share: 's-good', expiresAt: null, guest: did200, updatedAt: 1, meet: hex64, grant: 'AAAA', hostDid: did200, hostBoxes: [{ to: did200, box: 'AAAA' }] };
  const valid: Array<[string, string, Record<string, unknown>]> = [
    ['share', B.SHARE, { ...keyed, share: 's-form', access: 'form', scope: { kind: 'file', path: 'B/x.table', view: 'v1' } }],
    ['share', B.SHARE, { ...keyed, access: 'view', scope: { kind: 'file', path: 'B/a.md', also: ['B/p.png'] } }],
    ['unshare', B.SHARE, { share: 's-good', updatedAt: 2, revoke: ['AAAA'], path: 'B/a.md' }],
    ['member', B.MEMBERS_ADD, { did: did200, role: 'viewer', invite: 'i', at: 1, path: 'B/', scoped: true }],
    ['role', B.MEMBERS_ROLE, { did: did200, role: 'editor' }],
    ['remove', B.MEMBERS_REMOVE, { did: did200, at: 1 }],
    ['grant', B.SHARE, { did: did200, path: 'B/', role: 'viewer', group: 'g' }],
    ['ungrant', B.SHARE, { did: did200, path: 'B/', ungrant: true, group: 'g' }],
    ['group', '/workspace/manage/groups', { op: 'add', id: 'g', did: did200, name: 'n', role: 'viewer' }],
    ['key', B.KEY_MINT, { id: hex64.slice(0, 32), epoch: 1, scope: { kind: 'path', path: 'B/' }, path: 'B/', sealedBy: [{ to: did200, box: 'AAAA' }] }],
    ['relays', B.SETTINGS_RELAYS, { allow: true, only: [{ url: 'wss://relay.example', kind: 'relay', host: 'h', operator: 'o' }] }],
    ['uninvite', B.MEMBERS_UNINVITE, { invite: 'i', path: 'B/' }],
    ['person', B.ATTRIBUTE, { writerKey: o.base.localWriterKey, base: o.base.key, person: did200, name: 'n', parts: { given: 'g' } }],
    ['join', B.JOIN, { writerKey: o.base.localWriterKey, base: o.base.key, blobs: hex64 }],
  ];
  const wrong: unknown[] = [null, true, -1, 1e308, '', 'x', 'did:key:z0', 'did:key:zzzzzzzz', '../..', 'a/../b', '!!!', 'a'.repeat(5000), [], [null], {}, { to: 'did:key:z0' }];
  const places = (v: unknown, at: (string | number)[] = []): (string | number)[][] =>
    typeof v === 'object' && v !== null ? Object.entries(v).flatMap(([k, inner]) => [[...at, k], ...places(inner, [...at, k])]) : [];
  for (const [kind, cmd, args] of valid) {
    for (const place of places(args)) {
      for (const value of wrong) {
        const changed = JSON.parse(JSON.stringify(args)) as any;
        let into = changed;
        for (const step of place.slice(0, -1)) into = into[step];
        into[place.at(-1)!] = value;
        const ucan = await signed(cmd, changed).catch(() => null);
        if (ucan === null) continue;
        await B.appendManaging(o.base, { t: kind, ucan } as never);
        written++;
      }
    }
  }
  assert.ok(written > 2_000, `${written} records`);
  // Something real, after all of it: the log still takes it.
  const did = didFromSeed(new Uint8Array(32).fill(250));
  await B.admitMember(o.base, { principal: root, membership: null }, owner.rootDid, did, 'viewer');
  await until('the log to take what follows', async () => (await B.systemRecords(o.base)).some((r) => r.t === 'member' && r.did === did));
  // And what reads the records afterwards reads them.
  await owner.linkShares();
  await owner.people();
  await owner.listGroups();
  await owner.holdersOf('B/a.md');
});
