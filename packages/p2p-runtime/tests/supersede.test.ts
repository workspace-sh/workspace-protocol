import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { onceHeard, supersedeRelayed } from '../src/runtime.node.ts';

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

test('a connection counts once something has arrived over it, not when it opens', async () => {
  const rawStream = new EventEmitter();
  const conn = { rawStream, rawBytesRead: 0 };
  let heard = 0;
  onceHeard(conn, () => void heard++);
  // The stream listens after, as it does on the device that was connected to.
  let arriving = 0;
  rawStream.on('data', () => void (conn.rawBytesRead += arriving));
  // The end of the handshake: bytes, but nothing from the other device yet.
  rawStream.emit('data');
  await Promise.resolve();
  assert.equal(heard, 0);
  arriving = 17;
  rawStream.emit('data');
  rawStream.emit('data');
  await Promise.resolve();
  assert.equal(heard, 1);
  assert.equal(rawStream.listenerCount('data'), 1);
});
