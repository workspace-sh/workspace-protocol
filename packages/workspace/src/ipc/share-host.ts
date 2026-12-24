// Live share's sharing side for a Workspace child: @workspace.sh/share over a
// folder of this device, the same on the macOS child (Node) and the mobile
// worklet (Bare). `fs` and `path` resolve per host through this package's
// imports map.
//
// A change to the folder, from this device or a guest, is passed to every
// guest of the file.

import b4a from 'b4a';
import { watch } from 'fs';
import { sep } from 'path';
import { startSharing as start } from '@workspace.sh/share';
import type { RelaySocketFactory } from '@workspace.sh/p2p-runtime/relay';

import { folderFs } from '../share/folder.ts';
import type { StartSharing } from './child.ts';

/**
 * Sharing for a child, reaching relays through `socket` where the host has no
 * WebSocket. `watch: false` where the folder can't be watched (iOS has no
 * recursive watcher): the app reports changes instead (`wsShareChanged`).
 */
export function sharingHost(opts: { socket?: RelaySocketFactory; watch?: boolean } = {}): StartSharing {
  const { socket, watch: watching = true } = opts;
  return async ({ seed, rootDid, membership, isRevoked, relay, folder, save, online, forms, onLinkOff }) => {
    const sharing = await start({
      ...(online ? { online } : {}),
      seed,
      rootDid,
      membership,
      ...(isRevoked ? { isRevoked } : {}),
      relay,
      fs: folderFs(folder),
      save,
      ...(forms ? { forms } : {}),
      ...(onLinkOff ? { onLinkOff } : {}),
      ...(socket ? { socket } : {}),
    });
    const watcher = watching
      ? watch(folder, { recursive: true }, (_event: string, name: string | Uint8Array | null) => {
          if (name === null) return;
          const path = typeof name === 'string' ? name : b4a.toString(name, 'utf8');
          sharing.changed(path.split(sep).join('/'));
        })
      : null;
    return {
      share: (spec) => sharing.share(spec),
      serve: (recorded) => sharing.serve(recorded),
      linkAgain: (recorded) => sharing.linkAgain(recorded),
      makeForm: (spec) => sharing.makeForm(spec),
      serveForm: (recorded) => sharing.serveForm(recorded),
      formAgain: (recorded) => sharing.formAgain(recorded),
      formRevocations: (recorded) => sharing.formRevocations(recorded),
      turnLinkOff: (recorded) => sharing.turnLinkOff(recorded),
      changed: (path) => sharing.changed(path),
      moved: (from, to) => sharing.moved(from, to),
      async close() {
        watcher?.close();
        await sharing.close();
      },
    };
  };
}
