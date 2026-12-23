// Runs the relay as a plain process: `node src/cli.ts`, or the
// `workspace-relay` bin. Settings come from the environment:
//   PORT (default 8787), HOST (default 127.0.0.1; use 0.0.0.0 behind a proxy),
//   RELAY_WAIT_MS, RELAY_SERVE_WAIT_MS, RELAY_SILENCE_MS, RELAY_MAX_WAITING, RELAY_MAX_FRAME_BYTES,
//   RELAY_MAX_MEETING_BYTES, RELAY_MAX_MEETING_MS.
//   RELAY_ADDRESS_HEADER: behind a reverse proxy, the header carrying the client's address (x-forwarded-for),
//     which the proxy must overwrite.
//   RELAY_OFF_FILE (default relay-off.keys): where turned-off form links are kept across restarts.

import { appendFileSync, existsSync, readFileSync } from 'node:fs';

import { limitsFrom } from './core.ts';
import { startRelayServer } from './node.ts';

const addressHeader = process.env.RELAY_ADDRESS_HEADER || undefined;

const offFile = process.env.RELAY_OFF_FILE || 'relay-off.keys';
const off = new Set(existsSync(offFile) ? readFileSync(offFile, 'utf8').split('\n').filter(Boolean) : []);

const relay = await startRelayServer({
  ...(addressHeader ? { addressHeader } : {}),
  off: {
    has: (key) => off.has(key),
    add: (key) => {
      if (off.has(key)) return;
      off.add(key);
      appendFileSync(offFile, `${key}\n`);
    },
  },
  port: Number(process.env.PORT ?? 8787),
  host: process.env.HOST ?? '127.0.0.1',
  limits: limitsFrom(process.env),
});
console.log(`workspace relay listening on ${relay.url}`);

const stop = () => void relay.close().then(() => process.exit(0));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
