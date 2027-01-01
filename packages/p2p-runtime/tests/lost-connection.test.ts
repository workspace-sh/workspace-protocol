// A device in touch with two others loses one of them, and goes on hearing
// what is written over the other.
//
// A log that grows tells each peer how long it is now, after a look at its own
// tree. Up to hypercore 11.40.4, a peer's own news coming in during that look
// had it tell that peer nothing, then or later. The peer gives more only from
// the length it was told, so the log stopped there once its other connection
// had gone. The look is held here until the news is in, so this is the order
// every time.

import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// @ts-expect-error hypercore has no type declarations
import Hypercore from 'hypercore';

interface Peer {
  remoteLength: number;
  _canUpgrade(length: number, fork: number): Promise<boolean>;
}
interface Log {
  key: Uint8Array;
  length: number;
  core: { replicator: { peers: Peer[] } };
  ready(): Promise<void>;
  close(): Promise<void>;
  append(data: Uint8Array): Promise<unknown>;
  download(range: { start: number; end: number }): unknown;
  replicate(initiator: boolean): NodeJS.ReadWriteStream & { destroy(): void };
}
const Core = Hypercore as unknown as new (dir: string, key?: Uint8Array) => Log;

async function until(what: string, check: () => boolean): Promise<void> {
  const end = Date.now() + 5_000;
  while (!check()) {
    assert.ok(Date.now() < end, `timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function logs(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lost-connection-'));
  const offs: Array<() => void> = [];
  const all: Log[] = [];
  t.after(async () => {
    for (const off of offs) off();
    for (const log of all) await log.close();
    await rm(dir, { recursive: true, force: true });
  });
  const open = async (name: string, key?: Uint8Array) => {
    const log = new Core(join(dir, name), key);
    await log.ready();
    all.push(log);
    if (key) log.download({ start: 0, end: -1 });
    return log;
  };
  const connect = (a: Log, b: Log) => {
    const [x, y] = [a.replicate(true), b.replicate(false)];
    for (const s of [x, y]) s.on('error', () => {});
    x.pipe(y).pipe(x);
    const off = () => [x, y].forEach((s) => s.destroy());
    offs.push(off);
    return off;
  };
  const writer = await open('writer');
  return { writer, other: await open('other', writer.key), reader: await open('reader', writer.key), connect };
}

test('a log that loses one of its two connections still gets what is written, over the other', { timeout: 30_000 }, async (t) => {
  const { writer, other, reader, connect } = await logs(t);
  const write = () => writer.append(new Uint8Array([writer.length]));
  await write();
  connect(reader, other);
  await until('the other to be met', () => reader.core.replicator.peers.length === 1);
  const toOther = reader.core.replicator.peers[0]!;
  const lose = connect(writer, reader);
  await until('both to have the first', () => reader.length === 1 && other.length === 1);
  await until('each to know the other has it', () => reader.core.replicator.peers.every((p) => p.remoteLength === 1));

  // The reader is to get the next one first, and the other's news of it to come while the reader looks at its tree.
  let held = 0;
  let letGo = false;
  const look = toOther._canUpgrade.bind(toOther);
  toOther._canUpgrade = async (length, fork) => {
    const can = await look(length, fork);
    if (length < reader.length && !letGo) {
      held++;
      await until('the other’s news', () => letGo || toOther.remoteLength > length);
    }
    return can;
  };
  await write();
  await until('the look to be held', () => held > 0);
  connect(writer, other);
  await until('the other to have it, and its news to be in', () => other.length === 2 && toOther.remoteLength === 2);
  letGo = true;
  lose();

  for (const length of [3, 4]) {
    await write();
    await until(`the other to have ${length}`, () => other.length === length);
    await until(`the reader to have ${length}, from the other`, () => reader.length === length);
  }
});
