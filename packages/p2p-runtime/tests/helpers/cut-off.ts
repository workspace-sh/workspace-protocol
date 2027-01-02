// A device that lost its connection as it caught up, for base-offline.test.ts. In a process of its own, as it's killed.
//
//   node cut-off.ts <dir> make [mismatched]   two devices share a base; the second writes three blocks while apart, meets the
//                                             first again, moves to the order it signed, and is killed (SIGKILL) before the
//                                             blocks of that order arrive. Prints the base's key. `mismatched`: and its record
//                                             of what was applied doesn't follow from its blocks, so it has to be put right.
//   node cut-off.ts <dir> <key> [meets]       opens the second device's base again, with nobody there, and prints what it
//                                             says; `meets`: and then the first device comes

import { writeSync } from 'node:fs';
import { join } from 'node:path';

// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore: it has no types
import ApplyState from 'autobase/lib/apply-state.js';
import { NodeRuntime } from '../../src/runtime.node.ts';
import type { BaseOptions, MultiLog } from '../../src/types.ts';

const [dir, what, how] = process.argv.slice(2) as [string, string, string?];
const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
const dec = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b)) as { t: string; key?: string; n?: string };
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** As a workspace's: every block is judged by all the records before it. */
const options: BaseOptions = {
  encryptionKey: new Uint8Array(32).fill(7),
  apply: async (nodes, { data, system }, host) => {
    for (let i = 0; i < system.length; i++) await system.get(i);
    for (const node of nodes) {
      if (node.value === null) continue;
      const v = dec(node.value);
      if (v.t === 'add') await host.addWriter(v.key!, { indexer: false });
      else if (v.t === 'record') await system.append(node.value);
      else await data.append(node.value);
    }
  },
};
const device = async (name: string, n: number) => {
  const r = new NodeRuntime({ storage: join(dir, name), swarm: false, identitySeed: new Uint8Array(32).fill(n) });
  await r.ready();
  return r;
};
const until = async (what: string, check: () => boolean, bases: MultiLog[]) => {
  for (const end = Date.now() + 10_000; !check(); await wait(20)) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    for (const b of bases) await b.update();
  }
};
const held = async (b: MultiLog) => {
  const out: string[] = [];
  for (let i = 0; i < b.length; i++) out.push(dec(await b.get(i)).n!);
  return out;
};
const say = (o: unknown) => writeSync(1, `${JSON.stringify(o)}\n`);

if (what === 'make') {
  const [ra, rb] = [await device('first', 1), await device('second', 2)];
  const a = await ra.createBase(options);
  say(a.key);
  const b = await rb.openBase(a.key, options);
  let part = ra.__pipeReplicate(rb);
  await a.append(enc({ t: 'add', key: b.localWriterKey }));
  await a.append(enc({ t: 'put', n: 'before' }));
  await until('the second device to follow', () => b.writable && b.length === 1, [a, b]);
  await part();
  for (const n of ['mine-1', 'mine-2', 'mine-3']) await b.append(enc({ t: 'put', n }));
  for (let i = 0; i < 40; i++) await a.append(enc({ t: 'record' }));
  await a.append(enc({ t: 'put', n: 'after' }));
  interface Inside {
    keepWhole(): void;
    whole: Map<string, { close(): Promise<void>; length: number; contiguousLength: number }>;
    base: { core: { signedLength: number; get(i: number): Promise<unknown>; core: { state: { length: number } } } };
  }
  const [theirs, inside] = [a, b] as unknown as [Inside, Inside];
  /** From here on, blocks it hears of don't come. */
  const cut = async () => {
    inside.keepWhole = () => {};
    for (const asking of inside.whole.values()) await asking.close();
  };
  if (how !== 'mismatched') await cut();
  const catchup = ApplyState.prototype.catchup;
  ApplyState.prototype.catchup = async function (linearizer: unknown) {
    if (!this.opened) await this.ready();
    if (!this.fastForwarding) return catchup.call(this, linearizer);
    if (how === 'mismatched') {
      // It holds all it moved to. Of what has come since it has the end alone, so what it would put its views right from is
      // not all here.
      while ([...inside.whole.values()].some((c) => c.contiguousLength < c.length)) await wait(5);
      await cut();
      const { length } = this.system.core;
      for (let i = 0; i < 20; i++) await a.append(enc({ t: 'record' }));
      const { core } = inside.base;
      const now = theirs.base.core.signedLength;
      for (const end = Date.now() + 10_000; core.core.state.length < now && Date.now() < end; ) await wait(20);
      for (let i = now - 2; i < now; i++) await core.get(i);
      const { key } = this.system.indexers[0];
      this.localState.insertUpdate({ seq: 0, key, length: 1, batch: 1, systemLength: length, indexers: false });
      await this.localState.flush();
      await this.store.flush();
    }
    process.kill(process.pid, 'SIGKILL');
  };
  part = ra.__pipeReplicate(rb);
  await until('never', () => false, [a, b]);
}

const second = await device('second', 2);
const b = await second.openBase(what, options);
const within = <T>(p: Promise<T>) => Promise.race([p.then(() => true), wait(3_000).then(() => false)]);
say({ updated: await within(b.update()), again: await within(b.update()), length: b.length });
if (how === 'meets') {
  const first = await device('first', 1);
  const a = await first.openBase(what, options);
  first.__pipeReplicate(second);
  await until('both to hold everything', () => a.length === 5 && b.length === 5, [a, b]);
  say([await held(a), await held(b)]);
}
process.exit(0);
