// A reply is read whole however it's cut on the way: in pieces, several at
// once, or through the middle of a character.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { encode, LineDecoder } from '../src/ipc/framing.ts';
import { BareTransport, type BareWorklet } from '../src/ipc/transport.ios.ts';

const MESSAGES = [
  { id: 1, result: { name: 'Café 東京 🌱', text: 'one\ntwo' } },
  { id: 2, result: {} },
  { id: 3, result: { entries: Array.from({ length: 50 }, (_, i) => `${i} é`) } },
];

async function transport(): Promise<{ give: (data: Uint8Array) => void; got: unknown[] }> {
  let give: (data: Uint8Array) => void = () => {};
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
}

for (const size of [1, 2, 3, 7, 64, 100_000]) {
  test(`the phone's transport reads replies cut every ${size} bytes`, async () => {
    const { give, got } = await transport();
    const bytes = new TextEncoder().encode(MESSAGES.map(encode).join(''));
    for (let at = 0; at < bytes.length; at += size) give(bytes.slice(at, at + size));
    assert.deepEqual(got, MESSAGES);
  });

  test(`the line decoder reads messages cut every ${size} characters`, () => {
    const decoder = new LineDecoder();
    const text = MESSAGES.map(encode).join('');
    const got: unknown[] = [];
    for (let at = 0; at < text.length; at += size) got.push(...decoder.feed(text.slice(at, at + size)));
    assert.deepEqual(got, MESSAGES);
  });
}

test('a line that is not a message is passed over, and the next one read', async () => {
  const { give, got } = await transport();
  give(new TextEncoder().encode(`not json\n\n${encode(MESSAGES[0])}`));
  assert.deepEqual(got, [MESSAGES[0]]);
});
