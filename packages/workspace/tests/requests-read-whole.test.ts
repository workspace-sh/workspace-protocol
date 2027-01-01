// The child as the apps start it is given a request cut through the middle of
// a character, and uses the path that was meant.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CHILD = fileURLToPath(new URL('../src/ipc/child-bin.ts', import.meta.url));

test('a request cut inside an accented letter, a Japanese one and an emoji', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ws-whole-'));
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', CHILD], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, WORKSPACE_P2P_BOOTSTRAP: 'none' },
  });
  t.after(async () => {
    const gone = new Promise((resolve) => child.once('exit', resolve));
    child.stdin.end();
    await gone;
    rmSync(dir, { recursive: true, force: true });
  });

  const waiting = new Map<number, (reply: { ok: boolean; error?: { message: string } }) => void>();
  let read = '';
  child.stdout.setEncoding('utf8').on('data', (text: string) => {
    read += text;
    const lines = read.split('\n');
    read = lines.pop()!;
    for (const line of lines.filter(Boolean)) {
      const msg = JSON.parse(line);
      waiting.get(msg.id)?.(msg);
    }
  });

  let id = 0;
  for (const letter of ['é', '京', '🌱']) {
    const folder = join(dir, `Notes ${letter}`);
    const params = { method: 'wsCreate', folder, name: 'Notes', storage: join(dir, `store-${id}`), identitySeedHex: `0${++id}`.repeat(32) };
    const request = Buffer.from(`${JSON.stringify({ id, params })}\n`);
    const cut = request.indexOf(Buffer.from(letter)) + 1;
    const reply = new Promise<{ ok: boolean; error?: { message: string } }>((resolve) => waiting.set(id, resolve));
    child.stdin.write(request.subarray(0, cut));
    // Long enough for the child to read the first part by itself.
    await new Promise((resolve) => setTimeout(resolve, id === 1 ? 3000 : 200));
    child.stdin.write(request.subarray(cut));
    const { ok, error } = await reply;
    assert.ok(ok, error?.message);
    assert.ok(existsSync(folder), `the folder is the one asked for: ${folder}`);
  }
});
