// One writer of a base, in a process of its own, for whole-commits.test.ts.
//
//   node killed-writer.ts <store> write   makes the base, writes a, b and c, and is killed (SIGKILL) as soon
//                                         as anything of c is on the disk; prints the base's key first
//   node killed-writer.ts <store> <key>   opens it again, writes d, and prints what the view holds

import { writeSync } from 'node:fs';
import { NodeRuntime } from '../../src/runtime.node.ts';
import type { BaseOptions } from '../../src/types.ts';

const [storage, what] = process.argv.slice(2) as [string, string];
const enc = (s: string) => new TextEncoder().encode(s);
const options: BaseOptions = {
  encryptionKey: new Uint8Array(32).fill(7),
  apply: async (nodes, { data }) => {
    for (const node of nodes) if (node.value !== null) await data.append(node.value);
  },
};

const runtime = new NodeRuntime({ storage, swarm: false });
await runtime.ready();
if (what === 'write') {
  // By the same name each time it's opened, as a workspace's owner has it.
  const made = await runtime.createBase(options);
  writeSync(1, made.key);
  await made.append(enc('a'));
  await made.append(enc('b'));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const store = (made as any).base._applyState.store;
  const flush = store.flush.bind(store);
  store.flush = async () => {
    await flush();
    process.kill(process.pid, 'SIGKILL');
  };
  await made.append(enc('c'));
  throw new Error('not killed');
}
const base = await runtime.openBase(what, options);
await base.update();
await base.append(enc('d'));
const view: string[] = [];
for (let i = 0; i < base.length; i++) view.push(new TextDecoder().decode(await base.get(i)));
writeSync(1, view.join());
process.exit(0);
