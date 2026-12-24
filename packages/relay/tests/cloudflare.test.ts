// Runs the shared suite against the Cloudflare adapter in wrangler's local
// runtime (workerd). No Cloudflare account is needed.

import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLOSE, PROTOCOL_VERSION } from '../src/core.ts';
import { TEST_LIMITS, relaySuite } from './suite.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

async function startLocal(extra: Record<string, string | number> = {}) {
  const port = await freePort();
  const vars: Record<string, string | number> = {
    ...extra,
    RELAY_WAIT_MS: TEST_LIMITS.waitMs,
    RELAY_SERVE_WAIT_MS: TEST_LIMITS.serveWaitMs,
    RELAY_MAX_FRAME_BYTES: TEST_LIMITS.maxFrameBytes,
    RELAY_MAX_MEETING_BYTES: TEST_LIMITS.maxMeetingBytes,
    RELAY_MAX_MEETING_MS: TEST_LIMITS.maxMeetingMs,
    RELAY_SILENCE_MS: TEST_LIMITS.silenceMs,
  };
  const args = ['wrangler', 'dev', '--ip', '127.0.0.1', '--port', String(port), '--show-interactive-dev-session=false'];
  for (const [k, v] of Object.entries(vars)) args.push('--var', `${k}:${v}`);
  const child = spawn('npx', args, {
    cwd: root,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      if ((await fetch(`${base}/health`)).ok) break;
    } catch {
      // not up yet
    }
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`wrangler dev did not start:\n${log}`);
    await new Promise((r) => setTimeout(r, 300));
  }

  return {
    url: `ws://127.0.0.1:${port}`,
    close: async () => {
      if (child.pid) process.kill(-child.pid, 'SIGTERM');
    },
  };
}

// The suite opens many connections from one address, so the cap is off for it
// and tried on its own below.
relaySuite('Cloudflare (local)', () => startLocal({ RELAY_ADDRESS_CAP: 'off' }));

test('one address connecting too often is turned away with 4006, before any meeting', async () => {
  const relay = await startLocal();
  try {
    // 300 a minute are let through; well past that, some are turned away.
    const codes = await Promise.all(
      Array.from({ length: 400 }, (_, i) =>
        new Promise<number>((resolve) => {
          const ws = new WebSocket(`${relay.url}/v${PROTOCOL_VERSION}/pair/${(i + 1).toString(16).padStart(64, '0')}`);
          ws.onclose = (e) => resolve(e.code);
          ws.onopen = () => setTimeout(() => ws.close(1000), 200);
        }),
      ),
    );
    const busy = codes.filter((c) => c === CLOSE.BUSY).length;
    assert.ok(busy >= 1, `none of ${codes.length} was turned away`);
    assert.ok(codes.length - busy >= 250, `only ${codes.length - busy} were let through`);
  } finally {
    await relay.close();
  }
});
