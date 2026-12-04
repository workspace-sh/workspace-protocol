// How a connection reaches the other device, read from the address its
// packets come from. For diagnostics: the gate and replication never look at
// it.

/**
 * - `local`: a private address. The same home or office network, and also a
 *   VPN such as Tailscale, or a carrier network that both devices share
 *   (100.64.0.0/10 serves all three).
 * - `internet`: a public address, through both devices' routers.
 * - `relay`: through a blind relay, because no direct connection came.
 * - `unknown`: the connection does not say.
 */
export type PeerRoute = 'local' | 'internet' | 'relay' | 'unknown';

const PRIVATE_V4: ReadonlyArray<readonly [number, number]> = [
  [0x0a000000, 8], // 10.0.0.0/8
  [0xac100000, 12], // 172.16.0.0/12
  [0xc0a80000, 16], // 192.168.0.0/16
  [0xa9fe0000, 16], // 169.254.0.0/16, link-local
  [0x7f000000, 8], // 127.0.0.0/8, this machine
  [0x64400000, 10], // 100.64.0.0/10, shared address space
];

function v4(host: string): number | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const b = Number(p);
    if (b > 255) return null;
    n = n * 256 + b;
  }
  return n;
}

function privateV4(n: number): boolean {
  return PRIVATE_V4.some(([base, bits]) => Math.floor(n / 2 ** (32 - bits)) === Math.floor(base / 2 ** (32 - bits)));
}

/** The route a connection takes, from the other device's address as seen here. */
export function routeOf(host: string | null | undefined): PeerRoute {
  if (typeof host !== 'string' || host === '') return 'unknown';
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
  const n = v4(mapped ? mapped[1]! : h);
  if (n !== null) return privateV4(n) ? 'local' : 'internet';
  if (!h.includes(':')) return 'unknown';
  if (h === '::1') return 'local';
  // fc00::/7 unique local, fe80::/10 link-local.
  if (/^f[cd][0-9a-f]{0,2}:/.test(h) || /^fe[89ab][0-9a-f]?:/.test(h)) return 'local';
  return 'internet';
}
