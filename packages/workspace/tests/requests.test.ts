// Asking to join, and answering: the exchange with a stranger on one end.
//
// A fake channel stands in for the transport, so these are about WHEN things
// happen — what is sent, what is refused, and what a request can never reach
// without the step before it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { decodeRequestMessage, encodeRequestMessage, commitmentFor } from '@workspace.sh/portable-bootstrap';
import { didFromSeed, publicKeyFromDid, type Did, type RequestChannel } from '@workspace.sh/p2p-runtime';

import { Ask, MAX_PENDING, RequestInbox, type PendingRequest, type RequestEnded } from '../src/requests.ts';
import type { Admission } from '../src/members.ts';

const ROOT = didFromSeed(new Uint8Array(32).fill(1));
const ADMIN = didFromSeed(new Uint8Array(32).fill(2));
const JOINER = didFromSeed(new Uint8Array(32).fill(3));

/** A channel that records what was sent and lets a test feed what arrives. */
function fakeChannel(remote: Did) {
  const sent: Uint8Array[] = [];
  const listeners: Array<(bytes: Uint8Array) => void> = [];
  const closers: Array<() => void> = [];
  let closed = false;
  const channel: RequestChannel = {
    remotePublicKey: publicKeyFromDid(remote),
    send: (bytes) => {
      sent.push(bytes);
    },
    onMessage: (cb) => listeners.push(cb),
    onClose: (cb) => closers.push(cb),
    close: () => {
      if (closed) return;
      closed = true;
      for (const cb of closers) cb();
    },
  };
  return {
    channel,
    sent,
    get closed() {
      return closed;
    },
    deliver: (bytes: Uint8Array) => {
      for (const cb of listeners) cb(bytes);
    },
    decodeSent: () => sent.map((bytes) => decodeRequestMessage(bytes)),
  };
}

function inboxFor(onRequest: (r: PendingRequest) => void, onEnded: (id: string, why: RequestEnded) => void = () => {}) {
  const grants: Did[] = [];
  const admissions: Admission[] = [];
  const inbox = new RequestInbox(
    {
      rootDid: ROOT,
      did: ADMIN,
      randomNonce: () => new Uint8Array(32).fill(7),
      grantFor: async (did, admission) => {
        grants.push(did);
        admissions.push(admission);
        return { ucan: new Uint8Array([1, 2, 3]), wrappedKey: new Uint8Array([4]) };
      },
    },
    { onRequest, onEnded },
  );
  return { inbox, grants, admissions };
}

/** Drive one request to the point where it is waiting to be answered. */
function askFrom(inbox: RequestInbox, who: Did, name = 'a phone', nonce = randomBytes(32)) {
  const wire = fakeChannel(who);
  inbox.receive(wire.channel);
  wire.deliver(encodeRequestMessage({ kind: 'ask', name, commitment: commitmentFor(nonce) }));
  wire.deliver(encodeRequestMessage({ kind: 'reveal', nonce }));
  return wire;
}

test('a request becomes a row only after the nonce it committed to is revealed', () => {
  const seen: PendingRequest[] = [];
  const { inbox } = inboxFor((r) => seen.push(r));
  const wire = fakeChannel(JOINER);
  inbox.receive(wire.channel);

  const nonce = randomBytes(32);
  wire.deliver(encodeRequestMessage({ kind: 'ask', name: 'a phone', commitment: commitmentFor(nonce) }));
  // The admin answers with its nonce, and nothing is offered to a person yet:
  // a request with no revealed nonce has no code to compare.
  assert.deepEqual(wire.decodeSent().map((m) => m.kind), ['nonce']);
  assert.equal(seen.length, 0);
  assert.deepEqual(inbox.list(), []);

  wire.deliver(encodeRequestMessage({ kind: 'reveal', nonce }));
  assert.equal(seen.length, 1);
  assert.match(seen[0]!.code, /^\d{6}$/);
  assert.equal(seen[0]!.name, 'a phone');
  assert.equal(inbox.list().length, 1);
});

test('a nonce that is not the one committed to ends the request', () => {
  const seen: PendingRequest[] = [];
  const { inbox } = inboxFor((r) => seen.push(r));
  const wire = fakeChannel(JOINER);
  inbox.receive(wire.channel);

  wire.deliver(encodeRequestMessage({ kind: 'ask', name: 'a phone', commitment: commitmentFor(randomBytes(32)) }));
  // Substituting a nonce after seeing the admin's is exactly what someone in
  // the middle would do to make two screens agree.
  wire.deliver(encodeRequestMessage({ kind: 'reveal', nonce: randomBytes(32) }));
  assert.equal(seen.length, 0);
  assert.equal(wire.closed, true);
});

test('both sides show the same six digits', () => {
  const seen: PendingRequest[] = [];
  const { inbox } = inboxFor((r) => seen.push(r));
  const adminWire = fakeChannel(JOINER);
  inbox.receive(adminWire.channel);

  // The asking side, driven by the messages the admin actually sent.
  const joinerWire = fakeChannel(ADMIN);
  let code: string | null = null;
  const stages: string[] = [];
  new Ask({
    channel: joinerWire.channel,
    name: 'a phone',
    nonce: new Uint8Array(32).fill(9),
    rootDid: ROOT,
    selfDid: JOINER,
    callbacks: { onStage: (s) => stages.push(s), onCode: (c) => (code = c), onGrant: () => {} },
  });
  // Ask → admin, admin's nonce → ask, reveal → admin.
  adminWire.deliver(joinerWire.sent[0]!);
  joinerWire.deliver(adminWire.sent[0]!);
  adminWire.deliver(joinerWire.sent[1]!);

  assert.equal(seen.length, 1);
  assert.equal(code, seen[0]!.code, 'the two screens would show different codes');
  assert.deepEqual(stages, ['waiting-for-admin', 'asked']);
});

test('accept is the only thing that seals a grant', async () => {
  const seen: PendingRequest[] = [];
  const ended: Array<[string, RequestEnded]> = [];
  const { inbox, grants } = inboxFor((r) => seen.push(r), (id, why) => ended.push([id, why]));
  const wire = askFrom(inbox, JOINER);

  // Looking at it grants nothing.
  assert.equal(grants.length, 0);
  inbox.decline(seen[0]!.id);
  assert.equal(grants.length, 0, 'declining sealed a grant');
  assert.deepEqual(ended, [[seen[0]!.id, 'declined']]);
  assert.equal(wire.closed, true);
  // And the asking device is told nothing beyond the channel ending.
  assert.deepEqual(wire.decodeSent().map((m) => m.kind), ['nonce']);

  const second = askFrom(inbox, didFromSeed(new Uint8Array(32).fill(4)));
  await inbox.accept(inbox.list()[0]!.id);
  assert.equal(grants.length, 1);
  assert.deepEqual(second.decodeSent().map((m) => m.kind), ['nonce', 'grant']);
  assert.equal(ended.at(-1)?.[1], 'accepted');
});

test('one request per device, and an inbox that cannot be filled', () => {
  const seen: PendingRequest[] = [];
  const { inbox } = inboxFor((r) => seen.push(r));
  askFrom(inbox, JOINER);

  // A second channel from a device already waiting is refused rather than
  // replacing the row someone may be reading a code from.
  const again = fakeChannel(JOINER);
  inbox.receive(again.channel);
  assert.equal(again.closed, true);
  assert.equal(inbox.list().length, 1);

  for (let i = 0; i < MAX_PENDING + 5; i++) {
    askFrom(inbox, didFromSeed(new Uint8Array(32).fill(20 + i)));
  }
  assert.equal(inbox.list().length, MAX_PENDING, `an inbox held ${inbox.list().length}`);
});

test('a device that disappears keeps its id, so its row can come back', () => {
  const seen: PendingRequest[] = [];
  const ended: Array<[string, RequestEnded]> = [];
  const { inbox } = inboxFor((r) => seen.push(r), (id, why) => ended.push([id, why]));
  const wire = askFrom(inbox, JOINER);

  wire.channel.close();
  assert.deepEqual(ended, [[seen[0]!.id, 'gone']]);

  // The same device returning is the same id: a view revives its row rather
  // than showing two rows and two codes for one person.
  askFrom(inbox, JOINER);
  assert.equal(seen.length, 2);
  assert.equal(seen[1]!.id, seen[0]!.id);
});

test('the asking side hears its channel close without a grant', () => {
  const wire = fakeChannel(ADMIN);
  let closed = 0;
  new Ask({
    channel: wire.channel,
    name: 'a phone',
    nonce: new Uint8Array(32).fill(9),
    rootDid: ROOT,
    selfDid: JOINER,
    callbacks: { onStage: () => {}, onCode: () => {}, onGrant: () => {}, onClosed: () => closed++ },
  });
  wire.channel.close();
  assert.equal(closed, 1);

  // Not fired a second time once a grant has actually arrived — a decline
  // that happens to race a grant must not read as "declined after all".
  const granted = fakeChannel(ADMIN);
  let closedAfterGrant = 0;
  new Ask({
    channel: granted.channel,
    name: 'a phone',
    nonce: new Uint8Array(32).fill(9),
    rootDid: ROOT,
    selfDid: JOINER,
    callbacks: {
      onStage: () => {},
      onCode: () => {},
      onGrant: () => {},
      onClosed: () => closedAfterGrant++,
    },
  });
  granted.deliver(encodeRequestMessage({ kind: 'grant', ucan: new Uint8Array([1]), wrappedKey: new Uint8Array([2]) }));
  granted.channel.close();
  assert.equal(closedAfterGrant, 0);
});

test('a stranger talking out of turn is dropped', () => {
  const seen: PendingRequest[] = [];
  const { inbox } = inboxFor((r) => seen.push(r));

  // A grant message from the asking side, which only an admin sends.
  const pushy = fakeChannel(JOINER);
  inbox.receive(pushy.channel);
  pushy.deliver(encodeRequestMessage({ kind: 'grant', ucan: new Uint8Array([1]), wrappedKey: new Uint8Array([2]) }));
  assert.equal(pushy.closed, true);
  assert.equal(seen.length, 0);

  // And bytes that are not a request message at all.
  const noise = fakeChannel(didFromSeed(new Uint8Array(32).fill(5)));
  inbox.receive(noise.channel);
  noise.deliver(new Uint8Array([9, 9, 9]));
  assert.equal(noise.closed, true);
  assert.equal(seen.length, 0);
});

test('accepting a request records it as a request, with the name the asker typed as their claim', async () => {
  const seen: PendingRequest[] = [];
  const { inbox, admissions } = inboxFor((r) => seen.push(r));
  askFrom(inbox, JOINER, "Sam’s iPhone");
  await inbox.accept(seen[0]!.id);
  assert.deepEqual(admissions, [{ via: 'request', claimedName: "Sam’s iPhone" }]);
});
