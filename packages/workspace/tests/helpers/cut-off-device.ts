// A joined device that lost its connection as it caught up, for open-offline.test.ts. In a process of its own, as it's killed.
//
//   node cut-off-device.ts <dir> make          an Owner and a device share a workspace. Apart, the device writes three entries
//                                              and the Owner lets many people be invited; they meet, the device moves to the
//                                              order the Owner signed, and is killed (SIGKILL) before its blocks arrive
//   node cut-off-device.ts <dir> open <who>    opens the folder of `device` or `owner` with no network, and says how that went
//   node cut-off-device.ts <dir> meet          opens both with one, and says what each log holds once they're the same

import { writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import type { CreateRuntimeOptions } from '@workspace.sh/p2p-runtime';
import { decodeInvite } from '@workspace.sh/portable-bootstrap';
import { Workspace } from '../../src/index.ts';

// The runtime's own copy of each, as it's that one this changes, and this package has neither.
const ofRuntime = createRequire(import.meta.resolve('@workspace.sh/p2p-runtime/node'));
const ApplyState = ofRuntime('autobase/lib/apply-state.js');

const [dir, what, who] = process.argv.slice(2) as [string, string, string?];
const say = (o: unknown) => writeSync(1, `${JSON.stringify(o)}\n`);
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const until = async (what: string, check: () => boolean | Promise<boolean>) => {
  for (const end = Date.now() + 30_000; !(await check()); await wait(50)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
};
const within = <T>(p: Promise<T>, ms = 4_000): Promise<T | null> => Promise.race([p, wait(ms).then(() => null)]);
const write = (ws: Workspace, v: string) => ws.write(new TextEncoder().encode(v), { paths: ['a.md'] });
const log = async (ws: Workspace) => (await ws.entries()).map((b) => new TextDecoder().decode(b));

type Bootstrap = NonNullable<CreateRuntimeOptions['bootstrap']>;
const at = (name: 'owner' | 'device', bootstrap?: Bootstrap) => ({
  createRuntime: (o: CreateRuntimeOptions) => createRuntime({ ...o, storage: join(dir, `${name}-store`), ...(bootstrap ? {} : { swarm: false }) }),
  folder: join(dir, name),
  storage: join(dir, `${name}-store`),
  identitySeed: new Uint8Array(32).fill(name === 'owner' ? 63 : 64),
  ...(name === 'owner' ? { rootSeed: new Uint8Array(32).fill(61) } : {}),
  ...(bootstrap ? { bootstrap } : {}),
});
const network = async (): Promise<Bootstrap> => (await ofRuntime('hyperdht/testnet.js')(3)).bootstrap;

if (what === 'make') {
  const bootstrap = await network();
  const owner = await Workspace.create(at('owner', bootstrap) as Parameters<typeof Workspace.create>[0]);
  await write(owner, 'before');
  const { link } = await owner.createInvite({ role: 'editor' });
  const joined = await Workspace.askToJoin({ ...at('device', bootstrap), link: `workspace://v1/${owner.id}`, name: 'A device', invite: decodeInvite(link.slice(link.indexOf('#invite=') + 8)), timeoutMs: 30_000 });
  await until('the device to write', () => joined.writable);
  await until('both to have met', async () => (await log(joined)).includes('before'));
  await joined.close();
  const apart = await Workspace.open(at('device'));
  for (const v of ['mine-1', 'mine-2', 'mine-3']) await write(apart, v);
  await apart.close();
  for (let i = 0; i < 40; i++) await owner.createInvite({ role: 'editor' });
  await write(owner, 'after');
  ApplyState.prototype.catchup = new Proxy(ApplyState.prototype.catchup, {
    async apply(catchup, self, args) {
      if (!self.opened) await self.ready();
      if (self.fastForwarding) process.kill(process.pid, 'SIGKILL');
      return catchup.apply(self, args);
    },
  });
  const device = await Workspace.open(at('device', bootstrap));
  // What it hears of on meeting the Owner isn't fetched in time.
  const { base } = device as unknown as { base: { keepWhole(): void; whole: Map<string, { close(): Promise<void> }> } };
  base.keepWhole = () => {};
  await Promise.all([...base.whole.values()].map((asking) => asking.close()));
  await until('never', () => false);
}

if (what === 'open') {
  const began = Date.now();
  const ws = await within(Workspace.open(at(who as 'owner' | 'device')));
  if (ws === null) say({ opened: false });
  else {
    const known = ws as unknown as { base: { systemHeld: number; systemLength: number } };
    say({ opened: true, writable: ws.status().writable, behind: known.base.systemHeld < known.base.systemLength, closed: (await within(ws.close().then(() => true))) ?? false });
  }
}

if (what === 'meet') {
  const bootstrap = await network();
  const [owner, device] = [await Workspace.open(at('owner', bootstrap)), await Workspace.open(at('device', bootstrap))];
  await until('both logs to be the same', async () => owner.length === 5 && device.length === 5);
  say([await log(owner), await log(device)]);
}
process.exit(0);
