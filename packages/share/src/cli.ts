// Share a folder from the command line, live, until stopped:
//
//   workspace-share <folder> --relay wss://relay.example [--path docs/a.md]…
//                   [--edit] [--for 2h] [--web https://web.example/]
//
// Prints the link, then serves it. Without --path the whole folder is
// shared. The device's identity seed is kept in
// $XDG_DATA_HOME/workspace-share/seed (made on first run), or the file
// SHARE_SEED_FILE names. Changes to the folder are passed on as they happen.

import { mkdir, readFile } from 'node:fs/promises';
import { watch } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import sodium from 'sodium-universal';
import b4a from 'b4a';
import { writeWhole } from '@workspace.sh/p2p-runtime/whole-file';
import { folderFs } from '@workspace.sh/workspace/share/folder';
import { shareUrl } from '@workspace.sh/workspace/share';

import { startSharing } from './host.ts';

function usage(problem?: string): never {
  if (problem) console.error(problem);
  console.error('usage: workspace-share <folder> --relay <wss://…> [--path <p>]… [--edit] [--for <30m|2h|7d>] [--web <url>]');
  process.exit(2);
}

const args = process.argv.slice(2);
let folder: string | null = null;
let relay: string | null = null;
let web: string | null = null;
let edit = false;
let lasts: number | null = null;
const paths: string[] = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === '--relay') relay = args[++i] ?? usage();
  else if (a === '--path') paths.push(args[++i] ?? usage());
  else if (a === '--web') web = args[++i] ?? usage();
  else if (a === '--edit') edit = true;
  else if (a === '--for') {
    const m = /^(\d+)([mhd])$/.exec(args[++i] ?? '');
    if (!m) usage('--for takes a length such as 30m, 2h or 7d');
    lasts = Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as 'm' | 'h' | 'd'];
  } else if (a.startsWith('--')) usage(`unknown option ${a}`);
  else folder = a;
}
if (!folder) usage('which folder?');
if (!relay) usage('which relay? (--relay)');

const seedFile =
  process.env.SHARE_SEED_FILE ?? join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'workspace-share', 'seed');
let seed: Uint8Array;
try {
  seed = new Uint8Array(await readFile(seedFile));
  if (seed.length !== 32) usage(`${seedFile} is not a 32-byte seed`);
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  seed = b4a.alloc(32);
  sodium.randombytes_buf(seed);
  await mkdir(dirname(seedFile), { recursive: true });
  await writeWhole(seedFile, seed, { mode: 0o600, fresh: true });
}

const sharing = await startSharing({ seed, relay, fs: folderFs(folder) });
const share = await sharing.share({
  paths: paths.length > 0 ? paths : [''],
  access: edit ? 'edit' : 'view',
  expiresAt: lasts === null ? null : Date.now() + lasts,
});

console.log(web ? shareUrl(web, share.link) : `#share=${share.fragment}`);
console.error(`Sharing ${edit ? 'to edit' : 'to view'}${lasts ? ', until ' + new Date(share.link.expiresAt!).toLocaleString() : ''}. Stop with Ctrl-C.`);

const watcher = watch(folder, { recursive: true }, (_event, name) => {
  if (typeof name === 'string') sharing.changed(name.split(sep).join('/'));
});

const stop = () => {
  watcher.close();
  void sharing.close().then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
