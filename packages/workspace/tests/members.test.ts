// How each member got in — the record a removal screen identifies people by.

import test from 'node:test';
import assert from 'node:assert/strict';

import { didFromSeed } from '@workspace.sh/p2p-runtime';

import { MemberStore, type MemberRecord } from '../src/members.ts';

const A = didFromSeed(new Uint8Array(32).fill(1));
const B = didFromSeed(new Uint8Array(32).fill(2));

test('records how a device got in, and when', () => {
  const store = new MemberStore();
  store.record(A, { via: 'invite', inviteId: 'i1' }, 1000);
  assert.deepEqual(store.of(A), { did: A, at: 1000, admission: { via: 'invite', inviteId: 'i1' } });
  assert.equal(store.of(B), undefined, 'a device never admitted has no record');
});

test('keeps the FIRST admission, since that is how the person got in', () => {
  // Sharing again with an existing member re-seals their envelope; it does
  // not change how they got in, which is what finding the wrong person needs.
  const store = new MemberStore();
  store.record(A, { via: 'invite', inviteId: 'i1' }, 1000);
  store.record(A, { via: 'share' }, 2000);
  assert.deepEqual(store.of(A)?.admission, { via: 'invite', inviteId: 'i1' });
  assert.equal(store.of(A)?.at, 1000);
});

test('forgets a removed device, so letting it in again records that admission', () => {
  let changes = 0;
  const store = new MemberStore([], () => changes++);
  store.record(A, { via: 'invite', inviteId: 'i1' }, 1000);
  store.forget(A);
  store.record(A, { via: 'invite', inviteId: 'i2' }, 2000);
  assert.deepEqual(store.of(A), { did: A, at: 2000, admission: { via: 'invite', inviteId: 'i2' } });
  store.forget(B);
  assert.equal(changes, 3, 'forgetting a device with no record wrote');
});

test('tells an owner when there is something new to keep, and only then', () => {
  let changes = 0;
  const store = new MemberStore([], () => changes++);
  store.record(A, { via: 'share' });
  store.record(A, { via: 'share' });
  assert.equal(changes, 1, 'a second admission of the same device wrote again');
});

test('survives being written down and read back', () => {
  const store = new MemberStore();
  store.record(A, { via: 'request', claimedName: 'a phone' }, 1000);
  store.record(B, { via: 'share' }, 2000);
  const reopened = new MemberStore(JSON.parse(JSON.stringify(store.toJSON())) as MemberRecord[]);
  assert.deepEqual(reopened.of(A)?.admission, { via: 'request', claimedName: 'a phone' });
  assert.deepEqual(reopened.of(B)?.admission, { via: 'share' });
});
