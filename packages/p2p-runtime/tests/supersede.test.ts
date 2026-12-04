import { test } from 'node:test';
import assert from 'node:assert/strict';
import { supersedeRelayed } from '../src/runtime.node.ts';

const fake = (key: number, relayed: boolean) => {
  const c = { remotePublicKey: new Uint8Array(32).fill(key), relayed, destroyed: false, destroy() { c.destroyed = true; } };
  return c;
};

test('a direct connection ends the relayed one to the same device, and no other', () => {
  const relayedToA = fake(1, true);
  const relayedToB = fake(2, true);
  const directToA = fake(1, false);
  const made = { connections: new Set<unknown>([relayedToA, relayedToB, directToA]) };
  supersedeRelayed(made, directToA);
  assert.equal(relayedToA.destroyed, true);
  assert.equal(relayedToB.destroyed, false);
  assert.equal(directToA.destroyed, false);
});

test('a relayed connection ends nothing', () => {
  const relayedOld = fake(1, true);
  const relayedNew = fake(1, true);
  supersedeRelayed({ connections: new Set<unknown>([relayedOld, relayedNew]) }, relayedNew);
  assert.equal(relayedOld.destroyed, false);
});
