import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLOSE, addEvent, allTimeFrom, countActive, deadlineFor, emptyTotals, expiredDays, meetingEvent, newSide, openSide, outcomeOfClose } from '../src/core.ts';

test('a side that met reports how long it waited and was connected, and its bytes', () => {
  const side = { ...newSide(1000), pairedAt: 4000, bytes: 512 };
  assert.deepEqual(meetingEvent(side, 'left', 10_000), { outcome: 'left', met: true, visit: false, waitedMs: 3000, connectedMs: 6000, bytes: 512 });
});

test('a side nobody met waited until it ended, and was never connected', () => {
  assert.deepEqual(meetingEvent(newSide(1000), 'no_peer', 61_000), { outcome: 'no_peer', met: false, visit: false, waitedMs: 60_000, connectedMs: 0, bytes: 0 });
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
  t = addEvent(t, { outcome: 'left', met: true, visit: false, waitedMs: 100, connectedMs: 5000, bytes: 300 });
  t = addEvent(t, { outcome: 'peer_left', met: true, visit: false, waitedMs: 50, connectedMs: 5000, bytes: 200 });
  t = addEvent(t, { outcome: 'no_peer', met: false, visit: false, waitedMs: 60_000, connectedMs: 0, bytes: 0 });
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
  assert.deepEqual(meetingFrom(`/v1/pair/${key}`), { key, role: 'pair', hosted: false });
  assert.deepEqual(meetingFrom(`/v1/serve/${key}`), { key, role: 'serve', hosted: false });
  assert.deepEqual(meetingFrom(`/v1/reach/${key}`), { key, role: 'reach', hosted: false });
  // Hosting and visiting serve and reach, in lobbies of their own.
  assert.deepEqual(meetingFrom(`/v1/host/${key}`), { key, role: 'serve', hosted: true });
  assert.deepEqual(meetingFrom(`/v1/visit/${key}`), { key, role: 'reach', hosted: true });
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

test('a visitor who met a device counts as a visit; a device that served one does not', () => {
  const met = (role: 'serve' | 'reach') => meetingEvent({ ...newSide(0, role), pairedAt: 1 }, 'left', 2);
  assert.equal(met('reach').visit, true);
  assert.equal(met('serve').visit, false);
  assert.equal(meetingEvent(newSide(0, 'reach'), 'no_peer', 2).visit, false);
  assert.equal(addEvent(addEvent(emptyTotals(), met('reach')), met('serve')).visits, 1);
});

test('connections open now are counted by what they are for, and one whose end was never recorded stops counting', () => {
  const at = 1_000_000;
  const side = (role: 'pair' | 'serve' | 'reach', met: boolean) => openSide(role, met, DEFAULT_LIMITS, at);
  const open = [side('pair', true), side('pair', true), side('pair', false), side('serve', false), side('serve', true), side('reach', true), side('reach', false)];
  assert.deepEqual(countActive(open, at), { devices: 2, devicesWaiting: 1, visitors: 1, visitorsWaiting: 1, linksReady: 1 });
  const later = at + DEFAULT_LIMITS.serveWaitMs + 6 * 60_000;
  assert.deepEqual(countActive(open, later), { devices: 2, devicesWaiting: 0, visitors: 1, visitorsWaiting: 0, linksReady: 0 });
  assert.deepEqual(countActive(open, at + DEFAULT_LIMITS.maxMeetingMs + 6 * 60_000), { devices: 0, devicesWaiting: 0, visitors: 0, visitorsWaiting: 0, linksReady: 0 });
});

test('all time starts from the days already kept', () => {
  const day = (no_peer: number, visits?: number) => ({ outcomes: { no_peer }, met: 2, waitedMs: 1, connectedMs: 10, bytes: 5, ...(visits === undefined ? {} : { visits }) });
  const all = allTimeFrom([{ day: '2026-11-20', totals: day(3) }, { day: '2026-11-21', totals: day(4, 1) }], 0);
  assert.deepEqual(all, { since: '2026-11-20', totals: { outcomes: { no_peer: 7 }, met: 4, visits: 1, waitedMs: 2, connectedMs: 20, bytes: 10 } });
  assert.equal(allTimeFrom([], Date.parse('2026-12-14T10:00:00Z')).since, '2026-12-14');
});

test('only a device serving a key, with a heartbeat, waits the longer time', () => {
  const l = DEFAULT_LIMITS;
  // The heartbeat itself is fresh, so only the wait can end it.
  const at = (role: 'pair' | 'serve' | 'reach', beat: boolean) => deadlineFor(newSide(0, role), { ...l, silenceMs: l.serveWaitMs * 2 }, beat ? 1 : null).at;
  assert.equal(at('serve', true), l.serveWaitMs);
  assert.equal(at('serve', false), l.waitMs);
  assert.equal(at('reach', true), l.waitMs);
  assert.equal(at('pair', true), l.waitMs);
});

import { addressKey } from '../src/core.ts';

test('an address is counted as itself, or an IPv6 one by its /64', () => {
  assert.equal(addressKey('203.0.113.7'), '203.0.113.7');
  assert.equal(addressKey('2001:db8:85a3:12:8a2e:370:7334:1'), '2001:db8:85a3:12::/64');
  assert.equal(addressKey('2001:DB8:85a3:0012::1'), '2001:db8:85a3:12::/64');
  assert.equal(addressKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(addressKey('::1'), '0:0:0:0::/64');
  assert.equal(addressKey('::ffff:198.51.100.2'), '198.51.100.2');
  assert.equal(addressKey('fe80::1%en0'), 'fe80:0:0:0::/64');
  // Two addresses in one /64 are one; the next /64 is another.
  assert.equal(addressKey('2001:db8:1:2:aaaa::1'), addressKey('2001:db8:1:2:bbbb::9'));
  assert.notEqual(addressKey('2001:db8:1:2::1'), addressKey('2001:db8:1:3::1'));
});

import { lobbyKeepsUntil } from '../src/core.ts';

test('a lobby lets a waiting meeting go one wait after nobody could still be in it', () => {
  const l = { ...DEFAULT_LIMITS, waitMs: 1_000, serveWaitMs: 5_000 };
  assert.equal(lobbyKeepsUntil({ role: 'reach', joinedAt: 100 }, l), 100 + 1_000 + 1_000);
  assert.equal(lobbyKeepsUntil({ role: 'pair', joinedAt: 100 }, l), 100 + 1_000 + 1_000);
  assert.equal(lobbyKeepsUntil({ role: 'serve', joinedAt: 100 }, l), 100 + 5_000 + 1_000);
  // A serving side never waits less than anyone else.
  assert.equal(lobbyKeepsUntil({ role: 'serve', joinedAt: 0 }, { ...l, serveWaitMs: 10 }), 2_000);
});
