// Workspaces on real stores, joined by a pipe rather than a network, for the
// tests of values: each device has a storage folder and a workspace folder.

import type { TestContext } from 'node:test';
import { cp, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { didFromSeed, type CreateRuntimeOptions, type Did, type ValuesLog, type ValuesStore } from '@workspace.sh/p2p-runtime';
import { NodeRuntime } from '@workspace.sh/p2p-runtime/node';

import { readBundleFolder, writeBundleFolder, type Envelope } from '@workspace.sh/portable-bootstrap';

import type { Role } from '../src/base.ts';
import { Workspace, type ValueRef, type ValueState } from '../src/index.ts';

export const text = (s: string): Uint8Array => new TextEncoder().encode(s);
export const ROOT_SEED = new Uint8Array(32).fill(91);

export interface Device {
  ws: Workspace;
  runtime: NodeRuntime;
  did: Did;
  seed: Uint8Array;
  storage: string;
  folder: string;
}

const opening = async (seed: Uint8Array, dir: string, open: (opts: { createRuntime: (o: CreateRuntimeOptions) => Promise<NodeRuntime>; folder: string; storage: string }) => Promise<Workspace>): Promise<Device> => {
  let runtime: NodeRuntime | undefined;
  const createRuntime = async (o: CreateRuntimeOptions) => {
    runtime = new NodeRuntime({ ...o, swarm: false });
    await runtime.ready();
    return runtime;
  };
  const storage = `${dir}-store`;
  const ws = await open({ createRuntime, folder: dir, storage });
  return { ws, runtime: runtime!, did: didFromSeed(seed), seed, storage, folder: dir };
};

export async function openDevice(d: { seed: Uint8Array; folder: string }, root = false): Promise<Device> {
  return opening(d.seed, d.folder, (o) => Workspace.open({ ...o, identitySeed: d.seed, ...(root ? { rootSeed: ROOT_SEED } : {}) }));
}

/** An Owner's device, and a way to add members' devices, each from a copy of the Owner's folder as it is then. */
export async function team(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ws-values-'));
  const open = new Set<Device>();
  t.after(async () => {
    for (const d of open) await d.ws.close().catch(() => {});
    // An app's last writes there may still be landing.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const keep = (d: Device) => {
    open.add(d);
    return d;
  };
  const owner = keep(await opening(ROOT_SEED, join(root, 'owner'), (o) => Workspace.create({ ...o, rootSeed: ROOT_SEED })));
  let n = 0;
  return {
    root,
    owner,
    keep,
    /** `path`: admitted to that folder or file alone. */
    async join(name: string, role: Role, path?: string): Promise<Device> {
      const seed = new Uint8Array(32).fill(100 + ++n);
      const did = didFromSeed(seed);
      if (path !== undefined) {
        const envelope = await (owner.ws as unknown as { admitToPathByInvite(did: Did, how: object, path: string, role: Role): Promise<Envelope> }).admitToPathByInvite(did, { via: 'share' }, path, role);
        const bundle = await readBundleFolder(owner.folder);
        await writeBundleFolder({ ...bundle, envelopes: [envelope] }, join(root, name));
        return keep(await openDevice({ seed, folder: join(root, name) }));
      }
      await owner.ws.invite(did, role);
      // Only what a grant and the workspace's own files bring: the log and the values come from a peer.
      for (const part of ['manifest.json', 'attestation.json', 'envelopes']) await cp(join(owner.folder, '.workspace', part), join(root, name, '.workspace', part), { recursive: true });
      return keep(await openDevice({ seed, folder: join(root, name) }));
    },
    /** Close a device and open it again. */
    async reopen(d: Device): Promise<Device> {
      await d.ws.close();
      open.delete(d);
      return keep(await openDevice(d, d === owner));
    },
  };
}

/** Two devices in touch, until what this returns is called. */
export const meet = (a: Device, b: Device): (() => Promise<void>) => a.runtime.__pipeReplicate(b.runtime);

/** The same, where `a` drops out of touch before it lends any values: the other has its log alone. */
export function meetLogOnly(a: Device, b: Device): () => Promise<void> {
  const { values } = a.runtime as unknown as { values: { meet(stream: unknown): void } };
  const lend = values.meet;
  values.meet = () => {};
  const off = meet(a, b);
  values.meet = lend;
  return off;
}

export async function until(what: string, check: () => Promise<boolean> | boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

export const how = async (d: Device, ref: ValueRef): Promise<string> => {
  const [v] = await d.ws.readValues([ref]);
  return v!.state === 'here' ? new TextDecoder().decode(v!.bytes) : `(${(v as ValueState).state})`;
};

/** One of the values logs in `d`'s store. */
export const valuesLog = (d: Device, key: string): Promise<ValuesLog> => (d.ws as unknown as { values: { store: ValuesStore } }).values.store.open(key);

/** The blocks of a value as `d`'s store has them: what to look for on its disk. */
export async function sealedBytes(d: Device, ref: ValueRef): Promise<Uint8Array> {
  const log = await valuesLog(d, ref.log);
  const blocks = await Promise.all(Array.from({ length: ref.count }, (_, i) => log.get(ref.first + i)));
  if (blocks.some((b) => b === null)) throw new Error('that value isn’t here to look at');
  return new Uint8Array(Buffer.concat(blocks as Uint8Array[]));
}

/** Every file of a device's (its stores, the capture store beside them, and its folder) that holds 24 bytes in a row of `value`. */
export async function filesHolding(d: { storage: string; folder: string }, ...values: Uint8Array[]): Promise<string[]> {
  const needles = values.flatMap((v) => Array.from({ length: Math.max(1, Math.floor(v.byteLength / 200)) }, (_, i) => Buffer.from(v.subarray(i * 200, i * 200 + 24))));
  const out: string[] = [];
  for (const dir of [d.storage, `${d.storage}-capture`, d.folder]) {
    for (const e of await readdir(dir, { withFileTypes: true, recursive: true }).catch(() => [])) {
      if (!e.isFile()) continue;
      const bytes = await readFile(join(e.parentPath, e.name)).catch(() => null);
      if (bytes !== null && needles.some((n) => bytes.includes(n))) out.push(join(e.parentPath, e.name));
    }
  }
  return out;
}
