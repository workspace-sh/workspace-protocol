// Relays (`src/relays.ts`): which a device uses, how each is described, and
// which are shown as Workspace's own.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import b4a from 'b4a';
// @ts-ignore -- no types
import sodium from 'sodium-universal';
import { didFromPublicKey } from '@workspace.sh/p2p-runtime';

import {
  WORKSPACE_RELAYS,
  WORKSPACE_RELAY_DIRECTORY,
  parseRelays,
  relayLabel,
  relaysFor,
  relaysEnvFor,
  relayProblem,
  type SignedRelay,
} from '../src/relays.ts';
import { isWorkspaceRelay, relayMessage } from '../src/relay-signature.ts';

function signer() {
  const publicKey = b4a.alloc(32);
  const secretKey = b4a.alloc(64);
  sodium.crypto_sign_keypair(publicKey, secretKey);
  const sign = (r: Omit<SignedRelay, 'signature'>): SignedRelay => {
    const sig = b4a.alloc(64);
    sodium.crypto_sign_detached(sig, relayMessage(r), secretKey);
    return { ...r, signature: b4a.toString(sig, 'hex') };
  };
  return { did: didFromPublicKey(publicKey), sign };
}

const cf = { url: 'wss://relay.example', kind: 'serverless' as const, host: 'Cloudflare', operator: 'Workspace' };

test("unset is Workspace's own relays, or none on a private DHT", () => {
  assert.deepEqual(parseRelays(undefined), [...WORKSPACE_RELAYS]);
  assert.ok(WORKSPACE_RELAYS.every((u) => u.startsWith('wss://')));
  assert.deepEqual(parseRelays(undefined, { privateDht: true }), []);
});

test('"none" and empty turn relaying off; a list is used as given, in order', () => {
  assert.deepEqual(parseRelays('none'), []);
  assert.deepEqual(parseRelays(''), []);
  assert.deepEqual(parseRelays('wss://a.example, ws://127.0.0.1:8787', { privateDht: true }), ['wss://a.example', 'ws://127.0.0.1:8787']);
});

test('anything but a ws:// or wss:// URL is refused', () => {
  assert.throws(() => parseRelays('https://a.example'), /WORKSPACE_RELAYS/);
  assert.throws(() => parseRelays('relay.example'), /WORKSPACE_RELAYS/);
});

test('every listed relay states its kind, host and operator', () => {
  for (const r of WORKSPACE_RELAY_DIRECTORY) {
    assert.ok(r.kind === 'serverless' || r.kind === 'server');
    assert.ok(r.host.length > 0 && r.operator.length > 0);
  }
  assert.equal(relayLabel(cf), 'Serverless · Cloudflare');
  assert.equal(relayLabel({ ...cf, kind: 'server', host: 'DigitalOcean' }), 'Server · DigitalOcean');
});

test("only a valid signature from the signer marks a relay as Workspace's", () => {
  const ws = signer();
  const other = signer();
  const signed = ws.sign(cf);
  assert.equal(isWorkspaceRelay(signed, ws.did), true);
  // Someone else's key, no key, or no signature: not Workspace's.
  assert.equal(isWorkspaceRelay(other.sign(cf), ws.did), false);
  assert.equal(isWorkspaceRelay(signed, null), false);
  assert.equal(isWorkspaceRelay({ ...cf, signature: null }, ws.did), false);
  // Any field changed after signing breaks it, the host and the URL included.
  assert.equal(isWorkspaceRelay({ ...signed, host: 'Somewhere else' }, ws.did), false);
  assert.equal(isWorkspaceRelay({ ...signed, url: 'wss://evil.example' }, ws.did), false);
  assert.equal(isWorkspaceRelay({ ...signed, kind: 'server' }, ws.did), false);
  assert.equal(isWorkspaceRelay({ ...signed, signature: 'zz' }, ws.did), false);
});

test("a device's choices: all off, one off, and its own added after Workspace's", () => {
  const dir = [cf, { ...cf, url: 'wss://two.example', kind: 'server' as const, host: 'DigitalOcean' }];
  assert.deepEqual(relaysFor({ enabled: true, off: [], custom: [] }, dir), ['wss://relay.example', 'wss://two.example']);
  assert.deepEqual(relaysFor({ enabled: false, off: [], custom: [] }, dir), []);
  assert.deepEqual(relaysFor({ enabled: true, off: ['wss://relay.example'], custom: [] }, dir), ['wss://two.example']);
  const mine = { url: 'wss://home.example', kind: 'server' as const, host: 'Home server', operator: 'Me' };
  assert.deepEqual(relaysFor({ enabled: true, off: [], custom: [mine, cf] }, dir), ['wss://relay.example', 'wss://two.example', 'wss://home.example']);
  assert.deepEqual(relaysFor(undefined, dir), ['wss://relay.example', 'wss://two.example']);
});

test('a relay a person adds needs a wss:// address and says how it runs, who hosts it and who runs it', () => {
  const ok = { url: 'wss://relay.example.org', kind: 'server' as const, host: 'Hetzner', operator: 'Sam' };
  assert.equal(relayProblem(ok), null);
  assert.equal(relayProblem({ ...ok, url: 'ws://127.0.0.1:8787' }), null);
  assert.match(relayProblem({ ...ok, url: 'ws://relay.example.org' })!, /wss:\/\//);
  assert.match(relayProblem({ ...ok, url: 'https://relay.example.org' })!, /wss:\/\//);
  assert.match(relayProblem({ ...ok, url: 'relay' })!, /isn’t a web address/);
  assert.match(relayProblem({ ...ok, url: 'wss://user:pw@example.org' })!, /password/);
  assert.match(relayProblem({ ...ok, host: ' ' })!, /hosts/);
  assert.match(relayProblem({ ...ok, operator: '' })!, /runs the relay/);
});

test('a device left at the default sets no WORKSPACE_RELAYS; any choice names its relays, or none', () => {
  const custom = [{ url: 'wss://mine.example', kind: 'server' as const, host: 'Home', operator: 'Me' }];
  assert.equal(relaysEnvFor({ enabled: true, off: [], custom: [] }), undefined);
  assert.equal(relaysEnvFor({ enabled: false, off: [], custom }), 'none');
  assert.equal(relaysEnvFor({ enabled: true, off: [...WORKSPACE_RELAYS], custom: [] }), 'none');
  assert.equal(relaysEnvFor({ enabled: true, off: [], custom }), [...WORKSPACE_RELAYS, 'wss://mine.example'].join(','));
  assert.equal(relaysEnvFor({ enabled: true, off: [...WORKSPACE_RELAYS], custom }), 'wss://mine.example');
});
