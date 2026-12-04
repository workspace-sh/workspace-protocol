// The one libsodium call a browser is missing for a Noise handshake.
//
// In a browser, sodium-universal is sodium-javascript, which has no
// `crypto_scalarmult_ed25519_noclamp`. Hyperswarm's secret-stream needs it:
// its Noise curve (noise-curve-ed) does Diffie-Hellman on the devices' ed25519
// keys with it. Without it a browser cannot complete the handshake at all.
//
// This fills that one function in, from @noble/ed25519 (already the
// ed25519 library ucan-boundary signs with), and only where it is missing:
// on a device, sodium-native has it and this does nothing. It must be
// imported before anything that loads secret-stream, because noise-curve-ed
// reads the sizes it needs when it loads.
//
// It follows libsodium's checks: the point must be canonical, on the curve,
// in the main subgroup and not of small order, the scalar's top bit is
// cleared, and a result at the identity is refused.

import sodiumModule from 'sodium-universal';
import { Point } from '@noble/ed25519';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sodium = sodiumModule as any;

/** The order of the ed25519 prime-order subgroup. */
const L = 2n ** 252n + 27742317777372353535851937790883648493n;

/** `q = n · p` on ed25519, as libsodium's crypto_scalarmult_ed25519_noclamp computes it. */
export function scalarmultEd25519Noclamp(q: Uint8Array, n: Uint8Array, p: Uint8Array): void {
  if (q.length !== 32 || n.length !== 32 || p.length !== 32) throw new Error('scalarmult: 32-byte arguments');
  let point: Point;
  try {
    point = Point.fromBytes(p);
  } catch {
    throw new Error('scalarmult: not a point');
  }
  const canonical = point.toBytes();
  if (canonical.some((b, i) => b !== p[i])) throw new Error('scalarmult: not canonical');
  if (point.is0() || point.isSmallOrder() || !point.isTorsionFree()) throw new Error('scalarmult: weak point');
  let k = 0n;
  for (let i = 31; i >= 0; i--) k = (k << 8n) | BigInt(i === 31 ? n[i]! & 127 : n[i]!);
  k %= L;
  if (k === 0n) throw new Error('scalarmult: result is the identity');
  const result = point.multiply(k);
  if (result.is0()) throw new Error('scalarmult: result is the identity');
  q.set(result.toBytes());
}

if (typeof sodium.crypto_scalarmult_ed25519_noclamp !== 'function') {
  sodium.crypto_scalarmult_ed25519_BYTES ??= 32;
  sodium.crypto_scalarmult_ed25519_SCALARBYTES ??= 32;
  sodium.crypto_scalarmult_ed25519_noclamp = scalarmultEd25519Noclamp;
}
