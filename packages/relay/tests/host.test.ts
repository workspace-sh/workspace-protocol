// Hosted meetings (a form's public link): only a device holding the key the
// meeting key commits to may host, and a plain serve never meets a visitor.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';

import { checkHostProof, CLOSE, HOST_MEET_CONTEXT, HOST_OFF_CONTEXT, HOST_PROOF_CONTEXT, lobbyName } from '../src/core.ts';
import { startRelayServer } from '../src/node.ts';
import { TEST_LIMITS } from './suite.ts';

const hex = (b: ArrayBuffer | Uint8Array) => Buffer.from(b instanceof Uint8Array ? b : new Uint8Array(b)).toString('hex');

async function hostKey() {
  const pair = (await webcrypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const pub = new Uint8Array(await webcrypto.subtle.exportKey('raw', pair.publicKey));
  const meet = hex(await webcrypto.subtle.digest('SHA-256', Buffer.concat([Buffer.from(HOST_MEET_CONTEXT), pub])));
  const proof = async (key = meet, ts = Math.floor(Date.now() / 1000), context = HOST_PROOF_CONTEXT) => {
    const sig = await webcrypto.subtle.sign('Ed25519', pair.privateKey, Buffer.from(`${context}${key}\0${ts}`));
    return new URLSearchParams({ pub: hex(pub), ts: String(ts), sig: hex(sig) });
  };
  return { meet, proof };
}

describe('host proof', () => {
  it('holds only for the meeting its key commits to, signed by that key, now', async () => {
    const a = await hostKey();
    const b = await hostKey();
    const now = Date.now();
    assert.equal(await checkHostProof(await a.proof(), a.meet, now), true);
    // Another key's meeting, or another meeting's signature.
    assert.equal(await checkHostProof(await a.proof(), b.meet, now), false);
    assert.equal(await checkHostProof(await b.proof(a.meet), a.meet, now), false);
    // Signed long ago, or for the future.
    assert.equal(await checkHostProof(await a.proof(a.meet, Math.floor(now / 1000) - 600), a.meet, now), false);
    // Nothing, or something malformed.
    assert.equal(await checkHostProof(new URLSearchParams(), a.meet, now), false);
    const bent = await a.proof();
    bent.set('sig', '00'.repeat(64));
    assert.equal(await checkHostProof(bent, a.meet, now), false);
    assert.equal(lobbyName({ key: a.meet, hosted: true }), `hosted:${a.meet}`);
  });
});

describe('relay: hosted meetings', () => {
  const opened = (url: string) =>
    new Promise<WebSocket | null>((r) => {
      const w = new WebSocket(url);
      w.binaryType = 'arraybuffer';
      w.addEventListener('open', () => r(w));
      w.addEventListener('close', () => r(null));
      w.addEventListener('error', () => r(null));
    });
  const pairedOf = (w: WebSocket, ms = 500) =>
    new Promise<boolean>((r) => {
      const t = setTimeout(() => r(false), ms);
      w.addEventListener('message', (e) => {
        if (e.data === 'paired') {
          clearTimeout(t);
          r(true);
        }
      });
    });

  it('turns away a host without proof, and pairs a visitor only with one that has it', async () => {
    const relay = await startRelayServer({ limits: TEST_LIMITS, maxPerAddress: 1000 });
    const h = await hostKey();
    try {
      // Someone with only the link can't host its meeting.
      assert.equal(await opened(`${relay.url}/v1/host/${h.meet}`), null);
      // A plain serve under the same key is placed, but never meets a visitor.
      const squatter = (await opened(`${relay.url}/v1/serve/${h.meet}`))!;
      assert.ok(squatter);
      const host = (await opened(`${relay.url}/v1/host/${h.meet}?${await h.proof()}`))!;
      assert.ok(host);
      const hostPaired = pairedOf(host);
      const squatterPaired = pairedOf(squatter);
      const visitor = (await opened(`${relay.url}/v1/visit/${h.meet}`))!;
      assert.ok(visitor);
      assert.equal(await hostPaired, true);
      assert.equal(await squatterPaired, false);
      for (const w of [squatter, host, visitor]) w.close();
    } finally {
      await relay.close();
    }
  });
});

describe('relay: turned off', () => {
  const closeCode = (url: string) =>
    new Promise<number>((r) => {
      const w = new WebSocket(url);
      const t = setTimeout(() => r(0), 500);
      w.addEventListener('close', (e) => (clearTimeout(t), r(e.code)));
    });

  it('turns a meeting off for good, only for who holds its key', async () => {
    const relay = await startRelayServer({ limits: TEST_LIMITS, maxPerAddress: 1000 });
    try {
      const h = await hostKey();
      const host = `${relay.url}/v1/host/${h.meet}?${await h.proof()}`;
      // A hosting proof doesn't turn anything off.
      assert.notEqual(await closeCode(`${relay.url}/v1/off/${h.meet}?${await h.proof()}`), CLOSE.OFF);
      const off = `${relay.url}/v1/off/${h.meet}?${await h.proof(h.meet, Math.floor(Date.now() / 1000), HOST_OFF_CONTEXT)}`;
      assert.equal(await closeCode(off), CLOSE.OFF);
      assert.equal(await closeCode(host), CLOSE.OFF);
      assert.equal(await closeCode(`${relay.url}/v1/visit/${h.meet}`), CLOSE.OFF);
    } finally {
      await relay.close();
    }
  });

  it('takes only so many turn-offs a minute from one address', async () => {
    const relay = await startRelayServer({ limits: TEST_LIMITS, maxPerAddress: 1000 });
    try {
      let refused = 0;
      for (let i = 0; i < 40; i++) {
        const h = await hostKey();
        if ((await closeCode(`${relay.url}/v1/off/${h.meet}?${await h.proof(h.meet, Math.floor(Date.now() / 1000), HOST_OFF_CONTEXT)}`)) !== CLOSE.OFF) refused++;
      }
      assert.equal(refused, 10);
    } finally {
      await relay.close();
    }
  });
});
