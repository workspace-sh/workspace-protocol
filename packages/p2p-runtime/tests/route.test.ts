// How a connection's remote address maps to a route (`src/route.ts`).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { routeOf } from '../src/route.ts';

test('private IPv4 ranges are local', () => {
  for (const host of ['10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.255', '192.168.1.49', '169.254.10.2', '127.0.0.1', '100.64.0.1', '100.127.255.255']) {
    assert.equal(routeOf(host), 'local', host);
  }
});

test('addresses just outside those ranges are internet', () => {
  for (const host of ['9.255.255.255', '11.0.0.0', '172.15.255.255', '172.32.0.0', '192.167.255.255', '192.169.0.0', '100.63.255.255', '100.128.0.0', '8.8.8.8', '203.0.113.7']) {
    assert.equal(routeOf(host), 'internet', host);
  }
});

test('IPv6: unique local, link-local and loopback are local; global is internet', () => {
  assert.equal(routeOf('fd12:3456::1'), 'local');
  assert.equal(routeOf('fc00::1'), 'local');
  assert.equal(routeOf('fe80::1%en0'), 'local');
  assert.equal(routeOf('[fe80::1]'), 'local');
  assert.equal(routeOf('::1'), 'local');
  assert.equal(routeOf('2001:db8::1'), 'internet');
  assert.equal(routeOf('fec0::1'), 'internet');
});

test('IPv4-mapped IPv6 is judged by its IPv4 address', () => {
  assert.equal(routeOf('::ffff:192.168.0.2'), 'local');
  assert.equal(routeOf('::FFFF:8.8.8.8'), 'internet');
});

test('no address, or something that is not one, is unknown', () => {
  for (const host of [null, undefined, '', 'relay.example', '256.1.1.1', '1.2.3']) {
    assert.equal(routeOf(host), 'unknown', String(host));
  }
});
