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

/** Sharing for a child, reaching relays through `socket` where the host has no WebSocket. */
export function sharingHost(socket?: RelaySocketFactory): StartSharing {
  return async ({ seed, relay, folder, save }) => {
    const sharing = await start({ seed, relay, fs: folderFs(folder), save, ...(socket ? { socket } : {}) });
    const watcher = watch(folder, { recursive: true }, (_event: string, name: string | Uint8Array | null) => {
      if (name === null) return;
      const path = typeof name === 'string' ? name : b4a.toString(name, 'utf8');
      sharing.changed(path.split(sep).join('/'));
    });
    return {
      share: (spec) => sharing.share(spec),
      async close() {
        watcher.close();
        await sharing.close();
      },
    };
  };
}
