// Run by values-store.test.ts: clears a value and kills this process at the step named.
//   node stopped-clearing.ts <storage> <values dir> <base key> <log key> <first> <count> <step>

import { NodeRuntime } from '../../src/runtime.node.ts';
import { clearingSteps } from '../../src/values-store.ts';

const [storage, dir, base, log, first, count, step] = process.argv.slice(2) as [string, string, string, string, string, string, string];
const runtime = new NodeRuntime({ storage, swarm: false });
await runtime.ready();
await runtime.openBase(base, { encryptionKey: new Uint8Array(32).fill(7), apply: async () => {} });
const values = await runtime.openValues(base, { dir, settled: async () => {} });
clearingSteps.reached = (at) => {
  if (at === step) process.kill(process.pid, 'SIGKILL');
};
await (await values.open(log)).clear([{ first: Number(first), count: Number(count) }]);
console.log('not stopped');
