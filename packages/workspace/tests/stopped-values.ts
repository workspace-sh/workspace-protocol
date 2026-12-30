// Run by values-e2e.test.ts: erases a value, or seals it again, and kills
// this process at the step named.
//   node stopped-values.ts <workspace folder> <ref> <clear|again> <step>

import { clearingSteps } from '../../p2p-runtime/src/values-store.ts';
import type { ValueRef } from '../src/index.ts';
import { openDevice, ROOT_SEED } from './helpers-values.ts';

const [folder, given, op, step] = process.argv.slice(2) as [string, string, string, string];
const ref = JSON.parse(given) as ValueRef;
const { ws } = await openDevice({ seed: ROOT_SEED, folder }, true);
await ws.readValues([ref]);
const stop = () => process.kill(process.pid, 'SIGKILL');
clearingSteps.reached = (at) => {
  // `said`: the log has the entry and nothing has been cleared.
  if (at === step || step === 'said') stop();
};
if (step === 'said') {
  // Before even the note that clearing begins.
  const { values } = ws as unknown as { values: { own: { clear: () => Promise<void> } } };
  values.own.clear = async () => stop() as unknown as undefined;
}
if (op === 'clear') await ws.clearValues([ref]);
else await ws.sealValuesAgain([ref], { for: 'editors' });
console.log('not stopped');
