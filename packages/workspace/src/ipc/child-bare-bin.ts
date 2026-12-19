// Entry point for the Workspace child under the standalone `bare` binary: the
// Mac app carries Bare inside itself and runs this, packed with bare-pack, so
// nobody needs Node installed.
//
// It is `child-bin.ts` (the Node child) with Node's `process` swapped for
// Bare's own modules: stdin and stdout through bare-pipe, the environment
// through bare-os, exit and uncaught errors through the `Bare` global. The
// relay socket and live sharing are the worklet's (worklet-bin.ts), since Bare
// has no global WebSocket. The protocol on the pipes is the same JSON-RPC
// (./protocol.ts).

// First: the web globals Bare leaves to modules (./bare-globals.ts).
import './bare-globals.ts';
import b4a from 'b4a';
import fs from 'fs';
import Pipe from 'bare-pipe';
import os from 'bare-os';

import { BOOTSTRAP_ENV, parseBootstrap } from './bootstrap.ts';
import { WorkspaceChild } from './child.ts';
import { bareRelaySocket } from './bare-relay-socket.ts';
import { sharingHost } from './share-host.ts';
import { RELAYS_ENV, parseRelays } from '../relays.ts';

declare const Bare: {
  exit(code?: number): never;
  on(event: 'uncaughtException' | 'unhandledRejection', cb: (err: unknown) => void): void;
};

const stdin = new Pipe(0);
const stdout = new Pipe(1);
// Not a Pipe: stderr is whatever the app's is, often /dev/null or a file, and
// bare-pipe opens nothing but a pipe ("invalid argument").
const log = (line: string) => {
  try {
    fs.writeSync(2, line);
  } catch {
    // Nowhere to report it.
  }
};
const stackOf = (err: unknown) => (err as Error)?.stack ?? String(err);
const env = (name: string) => (os.hasEnv(name) ? os.getEnv(name) : undefined);

const bootstrap = parseBootstrap(env(BOOTSTRAP_ENV));
if (bootstrap !== undefined) {
  log(`[ws-child] DHT: ${bootstrap.length === 0 ? 'none' : bootstrap.map((n) => `${n.host}:${n.port}`).join(', ')}\n`);
}
const relays = parseRelays(env(RELAYS_ENV), { privateDht: bootstrap !== undefined });
log(`[ws-child] relays: ${relays.length === 0 ? 'none' : relays.join(', ')}\n`);

const child = new WorkspaceChild(
  (s) => {
    stdout.write(s);
  },
  { bootstrap, relays, relaySocket: bareRelaySocket, startSharing: sharingHost({ socket: bareRelaySocket, watch: false }) },
);

stdin.on('data', (chunk: unknown) => {
  child.feed(b4a.toString(chunk as Uint8Array, 'utf8')).catch((err) => {
    log(`[ws-child] feed crashed: ${stackOf(err)}\n`);
  });
});

/** How long a quitting parent's workspaces get to flush before the child exits. */
const CLOSE_ALL_MS = 5_000;

stdin.on('end', () => {
  // As in child-bin.ts: the app quit and closed the pipe, so close every
  // workspace (bounded, since closing can wait on the network) and exit.
  const timeout = new Promise((resolve) => setTimeout(resolve, CLOSE_ALL_MS));
  void Promise.race([child.closeAll(), timeout]).finally(() => Bare.exit(0));
});

Bare.on('uncaughtException', (err) => {
  log(`[ws-child] uncaughtException: ${stackOf(err)}\n`);
  Bare.exit(1);
});
Bare.on('unhandledRejection', (err) => {
  log(`[ws-child] unhandledRejection: ${stackOf(err)}\n`);
  Bare.exit(1);
});
