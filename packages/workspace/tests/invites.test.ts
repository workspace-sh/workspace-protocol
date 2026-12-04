// The invites an admin has minted, and what happens when one is presented.
//
// Time is injected throughout rather than waited for: every rule worth having
// here is about a moment — before expiry, after it, after a use is spent — and
// a test that sleeps to reach one proves less and takes longer.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_INVITE_USES,
  INVITE_LIFETIME_MS,
  InviteStore,
  type InviteRecord,
} from '../src/invites.ts';

const T0 = 1_700_000_000_000;
const id = (n: number) => String(n).repeat(64).slice(0, 64);

test('a new invite is single-use and lapses after a week', () => {
  const store = new InviteStore();
  const record = store.create({ id: id(1), now: T0 });

  assert.equal(record.usesLeft, DEFAULT_INVITE_USES);
  assert.equal(record.revoked, false);
  assert.equal(record.expiresAt, T0 + INVITE_LIFETIME_MS);
  assert.equal(store.claim(id(1), T0), 'ok');
  // Spent, and it says so rather than pretending it was never real.
  assert.equal(store.claim(id(1), T0), 'used');
});

test('a reusable invite is spent one claim at a time', () => {
  const store = new InviteStore();
  store.create({ id: id(1), uses: 3, now: T0 });
  assert.deepEqual(
    [store.claim(id(1), T0), store.claim(id(1), T0), store.claim(id(1), T0), store.claim(id(1), T0)],
    ['ok', 'ok', 'ok', 'used'],
  );
});

test('each kind of no is its own answer', () => {
  const store = new InviteStore();
  store.create({ id: id(1), now: T0 });
  store.create({ id: id(2), now: T0 });
  store.revoke(id(2));

  assert.equal(store.claim(id(9), T0), 'unknown', 'an invite this device never minted');
  assert.equal(store.claim(id(2), T0), 'revoked');
  assert.equal(store.claim(id(1), T0 + INVITE_LIFETIME_MS + 1), 'expired');
});

test('revoked beats expired beats spent, so an admin is told what they did', () => {
  const store = new InviteStore();
  store.create({ id: id(1), uses: 1, now: T0 });
  store.claim(id(1), T0);
  store.revoke(id(1));
  // Spent AND revoked AND past its expiry: the admin took it back, and that
  // is the answer that survives.
  assert.equal(store.claim(id(1), T0 + INVITE_LIFETIME_MS + 1), 'revoked');
});

test('a spent invite is kept until it expires, so it can still say which no it is', () => {
  const store = new InviteStore();
  store.create({ id: id(1), now: T0 });
  store.claim(id(1), T0);

  assert.equal(store.prune(T0 + 1), 0, 'a spent invite was dropped while still answerable');
  assert.equal(store.claim(id(1), T0 + 1), 'used');

  // Once it lapses it is worth nothing, and `unknown` reads the same as
  // `expired` to the person holding it.
  assert.equal(store.prune(T0 + INVITE_LIFETIME_MS + 1), 1);
  assert.equal(store.claim(id(1), T0 + INVITE_LIFETIME_MS + 1), 'unknown');
});

test('minting is when the lapsed ones are forgotten', () => {
  const store = new InviteStore();
  store.create({ id: id(1), now: T0 });
  assert.equal(store.list(T0).length, 1);

  store.create({ id: id(2), now: T0 + INVITE_LIFETIME_MS + 1 });
  assert.deepEqual(store.list(T0 + INVITE_LIFETIME_MS + 1).map((r) => r.id), [id(2)]);
});

test('the same invite is never recorded twice', () => {
  const store = new InviteStore();
  store.create({ id: id(1), now: T0 });
  assert.throws(() => store.create({ id: id(1), now: T0 }), /already been recorded/);
});

test('revoking says whether it changed anything', () => {
  const store = new InviteStore();
  store.create({ id: id(1), now: T0 });
  assert.equal(store.revoke(id(1)), true);
  assert.equal(store.revoke(id(1)), false, 'revoking twice is not a second change');
  assert.equal(store.revoke(id(9)), false, 'nothing to revoke');
});

test('whether the door is open at all', () => {
  const store = new InviteStore();
  assert.equal(store.hasLive(T0), false);

  store.create({ id: id(1), now: T0 });
  assert.equal(store.hasLive(T0), true);
  // Spent is not live.
  store.claim(id(1), T0);
  assert.equal(store.hasLive(T0), false);

  store.create({ id: id(2), now: T0 });
  assert.equal(store.hasLive(T0), true);
  // Nor is revoked, nor lapsed.
  store.revoke(id(2));
  assert.equal(store.hasLive(T0), false);
  store.create({ id: id(3), now: T0 });
  assert.equal(store.hasLive(T0 + INVITE_LIFETIME_MS + 1), false);
});

test('a listing shows what is still worth showing, newest first, and no secrets', () => {
  const store = new InviteStore();
  store.create({ id: id(1), now: T0, label: 'for a phone' });
  store.create({ id: id(2), now: T0 + 1000 });
  store.create({ id: id(3), now: T0 + 2000 });

  assert.deepEqual(store.list(T0 + 3000).map((r) => r.id), [id(3), id(2), id(1)]);
  assert.equal(store.list(T0 + 3000)[2]!.label, 'for a phone');
  // A record carries an id, which is a hash, and nothing that could mint a link.
  const keys = Object.keys(store.list(T0 + 3000)[0]!).sort();
  assert.deepEqual(keys, ['createdAt', 'expiresAt', 'id', 'revoked', 'usesLeft']);
});

test('a listing cannot be edited through', () => {
  const store = new InviteStore();
  store.create({ id: id(1), uses: 1, now: T0 });
  const listed = store.list(T0)[0]!;
  listed.usesLeft = 99;
  listed.revoked = false;
  assert.equal(store.claim(id(1), T0), 'ok');
  assert.equal(store.claim(id(1), T0), 'used', 'a handed-out record was the real one');
});

test('it survives being written down and read back', () => {
  const store = new InviteStore();
  store.create({ id: id(1), uses: 2, now: T0, label: 'a laptop' });
  store.create({ id: id(2), now: T0 });
  store.claim(id(1), T0);
  store.revoke(id(2));

  const written: InviteRecord[] = JSON.parse(JSON.stringify(store.toJSON()));
  const reopened = new InviteStore(written);

  assert.equal(reopened.claim(id(1), T0), 'ok', 'the remaining use did not survive');
  assert.equal(reopened.claim(id(1), T0), 'used');
  assert.equal(reopened.claim(id(2), T0), 'revoked');
  assert.equal(reopened.list(T0)[0]?.label ?? reopened.list(T0)[1]?.label, 'a laptop');
});

test('an owner that persists is told when there is something to persist', () => {
  let changes = 0;
  const store = new InviteStore([], () => changes++);

  store.create({ id: id(1), now: T0 });
  assert.equal(changes, 1);
  store.claim(id(1), T0);
  assert.equal(changes, 2, 'spending a use changed the store');
  store.revoke(id(1));
  assert.equal(changes, 3);

  const settled = changes;
  store.list(T0);
  store.hasLive(T0);
  store.claim(id(9), T0);
  store.claim(id(1), T0);
  store.revoke(id(1));
  store.prune(T0);
  assert.equal(changes, settled, 'a read, or a no-op, wrote nothing');
});
