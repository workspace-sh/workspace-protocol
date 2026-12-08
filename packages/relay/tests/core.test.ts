import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLOSE, addEvent, emptyTotals, expiredDays, meetingEvent, newSide, outcomeOfClose } from '../src/core.ts';

test('a side that met reports how long it waited and was connected, and its bytes', () => {
  const side = { ...newSide(1000), pairedAt: 4000, bytes: 512 };
  assert.deepEqual(meetingEvent(side, 'left', 10_000), { outcome: 'left', met: true, waitedMs: 3000, connectedMs: 6000, bytes: 512 });
});

test('a side nobody met waited until it ended, and was never connected', () => {
  assert.deepEqual(meetingEvent(newSide(1000), 'no_peer', 61_000), { outcome: 'no_peer', met: false, waitedMs: 60_000, connectedMs: 0, bytes: 0 });
});

test("the relay's own closes map to outcomes", () => {
  assert.equal(outcomeOfClose(CLOSE.NO_PEER), 'no_peer');
  assert.equal(outcomeOfClose(CLOSE.SILENT), 'silent');
  assert.equal(outcomeOfClose(CLOSE.LIMIT), 'limit');
  assert.equal(outcomeOfClose(CLOSE.PEER_LEFT), 'peer_left');
  assert.equal(outcomeOfClose(CLOSE.PROTOCOL), 'protocol');
});


test('totals keep only sums: counts by outcome, sides that met, time and bytes', () => {
  let t = emptyTotals();
  t = addEvent(t, { outcome: 'left', met: true, waitedMs: 100, connectedMs: 5000, bytes: 300 });
  t = addEvent(t, { outcome: 'peer_left', met: true, waitedMs: 50, connectedMs: 5000, bytes: 200 });
  t = addEvent(t, { outcome: 'no_peer', met: false, waitedMs: 60_000, connectedMs: 0, bytes: 0 });
  assert.deepEqual(t, { outcomes: { left: 1, peer_left: 1, no_peer: 1 }, met: 2, waitedMs: 60_150, connectedMs: 10_000, bytes: 500 });
});

test('days older than the keep window are the ones deleted', () => {
  const now = Date.parse('2026-11-20T12:00:00Z');
  assert.deepEqual(expiredDays(['2026-10-20', '2026-10-21', '2026-11-20'], now), ['2026-10-20']);
});

import { DEFAULT_LIMITS, limitsFrom, meetingFrom, place, type Present } from '../src/core.ts';

const MAX_WAITING = DEFAULT_LIMITS.maxWaiting;

test('a path names its key and how the connection takes part', () => {
  const key = 'a'.repeat(64);
  assert.deepEqual(meetingFrom(`/v1/pair/${key}`), { key, role: 'pair' });
  assert.deepEqual(meetingFrom(`/v1/serve/${key}`), { key, role: 'serve' });
  assert.deepEqual(meetingFrom(`/v1/reach/${key}`), { key, role: 'reach' });
  assert.equal(meetingFrom(`/v1/watch/${key}`), null);
  assert.equal(meetingFrom('/v1/serve/short'), null);
});

const at = (role: Present['role'], meeting: string, paired: boolean, joinedAt: number): Present => ({ role, meeting, paired, joinedAt });

test('placing: one that reaches meets the longest-waiting server, and servers never meet each other', () => {
  const two = [at('serve', 'm2', false, 20), at('serve', 'm1', false, 10)];
  assert.deepEqual(place(two, 'reach', 'new'), { ok: true, meeting: 'm1', pairs: true });
  assert.deepEqual(place(two, 'serve', 'new'), { ok: true, meeting: 'new', pairs: false });
  // A server already paired is not met again.
  assert.deepEqual(place([at('serve', 'm1', true, 10), at('reach', 'm1', true, 11)], 'reach', 'new'), {
    ok: true,
    meeting: 'new',
    pairs: false,
  });
  // One waiting to reach is met by the next server.
  assert.deepEqual(place([at('reach', 'r1', false, 5)], 'serve', 'new'), { ok: true, meeting: 'r1', pairs: true });
});

test('placing: pairing and serving are apart, and waiting is bounded', () => {
  assert.deepEqual(place([at('pair', 'pair', false, 1)], 'serve', 'new'), { ok: true, meeting: 'new', pairs: false });
  assert.deepEqual(place([at('serve', 'm1', false, 1)], 'pair', 'new'), { ok: true, meeting: 'pair', pairs: false });
  const full = Array.from({ length: MAX_WAITING }, (_, i) => at('serve', `m${i}`, false, i));
  assert.equal(place(full, 'serve', 'new').ok, false);
  assert.equal(place(full, 'reach', 'new').ok, true);
  // Pairing is as it was: two, then full.
  assert.deepEqual(place([], 'pair', 'x'), { ok: true, meeting: 'pair', pairs: false });
  assert.deepEqual(place([at('pair', 'pair', false, 1)], 'pair', 'x'), { ok: true, meeting: 'pair', pairs: true });
  assert.equal(place([at('pair', 'pair', true, 1), at('pair', 'pair', true, 2)], 'pair', 'x').ok, false);
});

test('the waiting limit is a setting: whoever runs a relay chooses it', () => {
  const two = [at('serve', 'm1', false, 1), at('serve', 'm2', false, 2)];
  assert.equal(place(two, 'serve', 'new', 2).ok, false);
  assert.equal(place(two, 'serve', 'new', 3).ok, true);
  assert.equal(limitsFrom({ RELAY_MAX_WAITING: '4' }).maxWaiting, 4);
  assert.equal(limitsFrom({}).maxWaiting, DEFAULT_LIMITS.maxWaiting);
});
