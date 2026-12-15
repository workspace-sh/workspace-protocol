import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromRaw, paidCost, freeShare, sumByFunction, totals } from '../src/usage.ts';
import { usage } from '../src/worker.ts';
import { rangeFor, view, type Data } from '../src/view.ts';

const raw = {
  w: [
    { sum: { requests: 1167, errors: 0, cpuTimeUs: 995_847, responseBodySize: 2_326_752 }, dimensions: { scriptName: 'relay', date: '2026-11-20' } },
    { sum: { requests: 13, errors: 1, cpuTimeUs: 13_000, responseBodySize: 1000 }, dimensions: { scriptName: 'relay', date: '2026-11-17' } },
  ],
  di: [{ sum: { requests: 4339, errors: 2, responseBodySize: 4_000 }, dimensions: { scriptName: 'relay', date: '2026-11-20' } }],
  dp: [
    {
      sum: { activeTime: 2_696_340_575, cpuTime: 1_704_516, inboundWebsocketMsgCount: 400, outboundWebsocketMsgCount: 2017 },
      dimensions: { namespaceId: '7101790763ac42dba67e6b044b55ec35', date: '2026-11-20' },
    },
  ],
};

test('each worker and its objects are one row a day, with duration billed at 128 MB', () => {
  const days = fromRaw(raw);
  assert.deepEqual(days.map((d) => d.date), ['2026-11-17', '2026-11-20']);
  const objects = days[1]!.functions.find((f) => f.kind === 'durable-object')!;
  assert.equal(objects.name, 'relay');
  assert.equal(objects.requests, 4339);
  assert.equal(Math.round(objects.gbSeconds), Math.round(2696.340575 * 0.125));
  assert.equal(objects.wsOut, 2017);
  const worker = days[1]!.functions.find((f) => f.kind === 'worker')!;
  assert.equal(Math.round(worker.cpuMs), 996);
  assert.equal(sumByFunction(days).find((f) => f.kind === 'worker')!.requests, 1180);
});

test('incoming WebSocket messages count as Durable Object requests at 20 to 1', () => {
  const t = totals(fromRaw(raw)[1]!.functions);
  assert.equal(t.doRequests, 4339 + 400 / 20);
});

test('messages Cloudflare reports among the invocations are billed as messages too', () => {
  const at = { scriptName: 'relay', namespaceId: 'ns1', date: '2026-12-14' };
  const zero = { errors: 0, responseBodySize: 0 };
  const days = fromRaw({
    w: [],
    di: [
      { sum: { requests: 3000, ...zero }, dimensions: { ...at, type: 'fetch' } },
      { sum: { requests: 1000, ...zero }, dimensions: { ...at, type: 'alarm' } },
      { sum: { requests: 100_000, ...zero }, dimensions: { ...at, type: 'hibernation' } },
    ],
    dp: [],
  });
  assert.equal(totals(days[0]!.functions).doRequests, 4000 + 100_000 / 20);
});

test('now and all time are shown when the relay counts them, and all time from the kept days when it does not', () => {
  const day = { outcomes: { no_peer: 1199, left: 1, peer_left: 1 }, met: 2, waitedMs: 0, connectedMs: 120_000, bytes: 5000 };
  const base: Data = { email: 'person@example.com', now: '2026-12-14T19:00:00Z', days: [], relay: [{ day: '2026-11-20', totals: day }] };
  const without = view(base, 'today', 'paid');
  assert.doesNotMatch(without, /Connected now/);
  assert.match(without, /Since 20 Nov 2026/);
  assert.match(without, /1,201/);
  const counted = view({ ...base, active: { devices: 2, devicesWaiting: 1, visitors: 3, visitorsWaiting: 0, linksReady: 4 }, allTime: { since: '2026-11-20', totals: { ...day, outcomes: { left: 54_321 } } } }, 'today', 'paid');
  const shown = (label: string) => new RegExp(`${label}</span><span[^>]*>[^<]*</span></div><div class="value">([^<]*)<`).exec(counted)?.[1];
  assert.deepEqual(['Between devices', 'On share links', 'Links ready', 'Looking for someone'].map(shown), ['1', '3', '4', '1']);
  assert.match(counted, /54,321/);
});

test('the paid plan charges only past what it includes', () => {
  const small = paidCost(totals(fromRaw(raw).flatMap((d) => d.functions)));
  assert.equal(small.usage, 0);
  assert.equal(small.withFee, 5);
  const big = paidCost({ workerRequests: 12_000_000, workerCpuMs: 0, doRequests: 3_000_000, doGbSeconds: 500_000, bytesOut: 0, errors: 0 });
  // 2M worker requests at $0.30, 2M object requests at $0.15, 100k GB-s at $12.50 per million.
  assert.equal(big.usage.toFixed(4), (0.6 + 0.3 + 1.25).toFixed(4));
});

test("a day's share of the free allowance", () => {
  const share = freeShare({ workerRequests: 50_000, workerCpuMs: 0, doRequests: 0, doGbSeconds: 13_000, bytesOut: 0, errors: 0 });
  assert.deepEqual(share.map((s) => s.share), [0.5, 0, 1]);
});

test('periods run in UTC days', () => {
  const now = new Date('2026-11-03T10:00:00Z');
  assert.deepEqual(rangeFor('today', now), { start: '2026-11-03', end: '2026-11-03' });
  assert.deepEqual(rangeFor('7d', now), { start: '2026-10-28', end: '2026-11-03' });
  assert.deepEqual(rangeFor('month', now), { start: '2026-11-01', end: '2026-11-03' });
});

test('the worker answers once with every view’s numbers, and the page draws each view from that answer', async () => {
  const env = { ACCESS_TEAM_DOMAIN: 'x', ACCESS_AUD: 'a', ALLOWED_EMAIL: 'person@example.com', CF_API_TOKEN: 't', CF_ACCOUNT_ID: 'acct' };
  let asked: { auth: string | null; vars: Record<string, string> } | null = null;
  let calls = 0;
  const fakeFetch = (async (_url: string, init: RequestInit) => {
    calls++;
    asked = { auth: new Headers(init.headers).get('authorization'), vars: JSON.parse(String(init.body)).variables };
    return Response.json({ data: { viewer: { accounts: [raw] } }, errors: null });
  }) as typeof fetch;
  const r = await usage(env, 'person@example.com', new Date('2026-11-20T19:00:00Z'), fakeFetch);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('cache-control')!, /private, max-age=\d+/);
  const data = (await r.json()) as Data;
  assert.equal(asked!.auth, 'Bearer t');
  assert.deepEqual(asked!.vars, { a: 'acct', s: '2026-11-01', e: '2026-11-20' });
  const html = view(data, 'month', 'paid');
  assert.match(html, /Relay · Front door/);
  assert.doesNotMatch(html, />relay<|__unknown__/);
  assert.match(html, /Meeting rooms/);
  assert.match(html, /So far this month/);
  assert.match(html, /Expected for November/);
  assert.match(html, /stays inside it/);
  assert.match(html, /Devices connected/);
  assert.match(html, /id="currency"/);
  assert.match(html, /Signed in as person@example\.com/);
  assert.match(html, /data-period="month" aria-pressed="true"/);
  const free = view(data, 'today', 'free');
  assert.match(free, /Free limit used today/);
  assert.match(free, /The free plan can't charge you/);
  assert.match(free, /data-plan="free" aria-pressed="true"/);
  assert.doesNotMatch(free, /id="currency"/);
  assert.equal(calls, 1);
  const none = await usage({ ...env, CF_API_TOKEN: undefined }, 'person@example.com', new Date());
  assert.equal(none.status, 503);
  assert.match(((await none.json()) as { error: string }).error, /no Cloudflare API token/);
});


test('a namespace is one service with the worker its requests name, whatever its label says', () => {
  const days = fromRaw(
    {
      w: [{ sum: { requests: 10, errors: 0, cpuTimeUs: 5000, responseBodySize: 100 }, dimensions: { scriptName: 'relay', date: '2026-11-22' } }],
      di: [{ sum: { requests: 900, errors: 3, responseBodySize: 4000 }, dimensions: { scriptName: 'relay', namespaceId: 'ns1', date: '2026-11-22' } }],
      dp: [{ sum: { activeTime: 8_000_000, cpuTime: 1000, inboundWebsocketMsgCount: 5, outboundWebsocketMsgCount: 7 }, dimensions: { namespaceId: 'ns1', date: '2026-11-22' } }],
    },
    // A label left from before the rename: the namespace's own requests name its worker.
    { ns1: 'some-old-name' },
  );
  const rooms = sumByFunction(days).filter((f) => f.kind === 'durable-object');
  assert.equal(rooms.length, 1);
  assert.deepEqual({ name: rooms[0]!.name, requests: rooms[0]!.requests, errors: rooms[0]!.errors, wsOut: rooms[0]!.wsOut, gbSeconds: rooms[0]!.gbSeconds }, { name: 'relay', requests: 900, errors: 3, wsOut: 7, gbSeconds: 1 });
});

test('the cost says what is owed so far, and only then what the month is heading for', () => {
  const day = (requests: number) => ({ date: '2026-12-01', functions: [{ kind: 'durable-object' as const, name: 'relay', requests, errors: 0, cpuMs: 0, gbSeconds: 0, wsIn: 0, wsOut: 0, bytesOut: 0 }] });
  const at = (requests: number) => view({ email: 'person@example.com', now: '2026-12-16T12:00:00Z', days: [day(requests)], relay: [] }, 'month', 'paid');
  assert.match(at(100_000), /only the .*5\.00.* plan\. At this rate, December stays inside it, using at most 20\.0%/);
  assert.match(at(900_000), /So far that's only the .* At this rate, December adds .*0\.12/);
  assert.match(at(3_000_000), /5\.00.* plan and .*0\.30.* of use beyond it/);
});

test('the free plan says when its limits reset, and counts messages both ways', () => {
  const day = (wsIn: number, errors = 0): Data => ({
    email: 'person@example.com',
    now: '2026-12-15T21:30:00Z',
    days: [{ date: '2026-12-15', functions: [{ kind: 'durable-object', name: 'relay', requests: 10_000, errors, cpuMs: 0, gbSeconds: 100, wsIn, wsOut: 0, bytesOut: 0 }] }],
    relay: [],
  }) as unknown as Data;
  const quiet = view(day(0), 'today', 'free');
  assert.match(quiet, /reset at \d\d:\d\d, in 2 h 30 min/);
  assert.doesNotMatch(quiet, /Cloudflare doesn't say which way the free limit counts\.<\/p><details/);
  // 200,000 messages: 10% as billed, 210% one per message.
  const busy = view(day(200_000), 'today', 'free');
  assert.match(busy, /Free limit used today.*20\.0%/s);
  assert.match(busy, /one per message, as Cloudflare's dashboard counts them, Durable Object requests are at 210\.0%/);
  assert.match(view(day(200_000, 7), 'today', 'free'), /Failed today.*>7</s);
  const over = view(day(2_000_000), 'today', 'free');
  assert.match(over, /past a free limit, so the relay may refuse connections until/);
});
