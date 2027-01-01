// A message is read whole however it's cut on the way: in pieces, several at
// once, or through the middle of a character.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Child } from '../src/ipc/child.ts';
import { encode, LineDecoder } from '../src/ipc/framing.ts';
import { BareTransport, type BareWorklet } from '../src/ipc/transport.ios.ts';

const PATH = 'Café/東京 🌱/Ünï.md';
const MESSAGES = [
  { id: 1, params: { method: 'write', path: PATH, hex: 'ab'.repeat(200), text: 'one\ntwo' } },
  { id: 2, params: {} },
  { id: 3, params: { paths: [PATH, `${PATH} 2`, '🌱'] } },
];
const BYTES = new TextEncoder().encode(MESSAGES.map(encode).join(''));

type Reader = { give: (data: Uint8Array) => void; got: unknown[] };

const READERS: Record<string, () => Promise<Reader>> = {
  'the line decoder': async () => {
    const decoder = new LineDecoder();
    const got: unknown[] = [];
    return { give: (data) => void got.push(...decoder.feed(data)), got };
  },
  'the phone’s transport': async () => {
    let give: Reader['give'] = () => {};
    const worklet: BareWorklet = {
      start() {},
      terminate() {},
      IPC: {
        write() {},
        on(event: string, cb: (data: Uint8Array) => void) {
          if (event === 'data') give = cb;
        },
      } as BareWorklet['IPC'],
    };
    const t = new BareTransport({ worklet });
    const got: unknown[] = [];
    t.onMessage((msg) => got.push(msg));
    await t.start(null);
    return { give, got };
  },
};

for (const [name, reader] of Object.entries(READERS)) {
  test(`${name}: cut in two at every byte`, async () => {
    for (let at = 1; at < BYTES.length; at++) {
      const { give, got } = await reader();
      give(BYTES.slice(0, at));
      give(BYTES.slice(at));
      assert.deepEqual(got, MESSAGES, `cut at byte ${at}`);
    }
  });

  test(`${name}: in pieces of every size`, async () => {
    for (const size of [1, 2, 3, 5, 7, 64, BYTES.length]) {
      const { give, got } = await reader();
      for (let at = 0; at < BYTES.length; at += size) give(BYTES.slice(at, at + size));
      assert.deepEqual(got, MESSAGES, `pieces of ${size}`);
    }
  });

  test(`${name}: a line that is not a message is passed over, and nothing of it is logged`, async (t) => {
    const logged = t.mock.method(console, 'error', () => {});
    const { give, got } = await reader();
    give(new TextEncoder().encode(`my diary\n\n${encode(MESSAGES[1])}`));
    assert.deepEqual(got, [MESSAGES[1]]);
    assert.equal(logged.mock.callCount(), 1);
    assert.doesNotMatch(String(logged.mock.calls[0]!.arguments[0]), /diary/);
  });
}

test('a listener that fails does not keep the messages after it from being read', async (t) => {
  t.mock.method(console, 'error', () => {});
  let give: Reader['give'] = () => {};
  const transport = new BareTransport({
    worklet: {
      start() {},
      terminate() {},
      IPC: { write() {}, on: (event: string, cb: never) => void (event === 'data' && (give = cb)) } as BareWorklet['IPC'],
    },
  });
  const got: unknown[] = [];
  transport.onMessage(() => {
    throw new Error('no');
  });
  transport.onMessage((msg) => got.push(msg));
  await transport.start(null);
  give(BYTES);
  assert.deepEqual(got, MESSAGES);
});

test('the child reads a request cut through a character', async () => {
  const replies: string[] = [];
  const child = new Child((s) => void replies.push(s), () => Promise.reject(new Error('no runtime here')));
  const request = new TextEncoder().encode(encode({ id: '🌱é', params: { method: 'nothing' } }));
  for (let at = 1; at < request.length; at++) {
    replies.length = 0;
    await child.feed(request.slice(0, at));
    await child.feed(request.slice(at));
    assert.equal((JSON.parse(replies.join('')) as { id: string }).id, '🌱é', `cut at byte ${at}`);
  }
});
