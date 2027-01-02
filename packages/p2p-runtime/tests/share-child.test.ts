// One child for everything that shares it, ended with the last use.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { shareChild, type Transport } from '../src/ipc/index.ts';

function fakes() {
  const made: Array<Transport & { say(msg: unknown): void; die(): void }> = [];
  const spawn = () => {
    let closed = false;
    const hear = new Set<(msg: unknown) => void>();
    const exits = new Set<(code: number | null) => void>();
    const die = () => {
      closed = true;
      for (const cb of exits) cb(0);
    };
    const child = {
      send: () => {},
      onMessage: (cb: (msg: unknown) => void) => (hear.add(cb), () => void hear.delete(cb)),
      onExit: (cb: (code: number | null) => void) => (exits.add(cb), () => void exits.delete(cb)),
      get closed() {
        return closed;
      },
      close: async () => die(),
      say: (msg: unknown) => hear.forEach((cb) => cb(msg)),
      die,
    };
    made.push(child);
    return child;
  };
  return { made, spawn };
}

test('two uses are one child, which ends with the last of them', async () => {
  const { made, spawn } = fakes();
  const how = { scriptPath: '/share-child-test/one' };
  const a = shareChild(how, spawn);
  const b = shareChild(how, spawn);
  assert.equal(made.length, 1);
  const heard: string[] = [];
  a.onMessage((m) => heard.push(`a ${m}`));
  b.onMessage((m) => heard.push(`b ${m}`));

  await a.close();
  await a.close();
  assert.equal(a.closed, true);
  assert.equal(b.closed, false);
  assert.equal(made[0]!.closed, false);
  made[0]!.say('hello');
  assert.deepEqual(heard, ['b hello'], 'a closed use hears nothing more');

  await b.close();
  assert.equal(made[0]!.closed, true);
  await shareChild(how, spawn).close();
  assert.equal(made.length, 2);
});

test('a child that has exited is not used again, and its uses do not end the next one', async () => {
  const { made, spawn } = fakes();
  const how = { scriptPath: '/share-child-test/two' };
  const a = shareChild(how, spawn);
  made[0]!.die();
  assert.equal(a.closed, true);
  const b = shareChild(how, spawn);
  assert.equal(made.length, 2);
  await a.close();
  assert.equal(b.closed, false);
  const c = shareChild(how, spawn);
  assert.equal(made.length, 2);
  await b.close();
  await c.close();
  assert.equal(made[1]!.closed, true);
});

test('another script has a child of its own', async () => {
  const { made, spawn } = fakes();
  const a = shareChild({ scriptPath: '/share-child-test/three' }, spawn);
  const b = shareChild({ scriptPath: '/share-child-test/four' }, spawn);
  assert.equal(made.length, 2);
  await a.close();
  await b.close();
});
