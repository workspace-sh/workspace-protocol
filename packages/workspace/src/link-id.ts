// A workspace's id as links write it (workspace-protocol#59, #197): its root
// key's 32 bytes in z-base-32, 52 characters, one lowercase alphabet a person
// can read aloud and retype, like an invite's seed. Inside, the id stays what
// it always was, the root's did:key multibase (`z6Mk…`, 48 characters): logs,
// manifests and stores never see the link's spelling. Only links are written
// and read here.
//
// Pure, with no crypto and no host modules: apps' link parsers (core) import it.

/** z-base-32, Zooko's alphabet: no 0, no l, no v, no 2. */
const ZBASE32 = 'ybndrfg8ejkmcpqxot1uwisza345h769';
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/** The multicodec prefix of an ed25519 public key, as did:key writes it. */
const ED25519 = [0xed, 0x01];
const KEY_BYTES = 32;

/** How many characters a workspace id is in a link. */
export const LINK_ID_LENGTH = 52;

function zbase32(bytes: Uint8Array): string {
  let out = '';
  let value = 0;
  let bits = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ZBASE32[(value >>> bits) & 31];
    }
  }
  if (bits > 0) out += ZBASE32[(value << (5 - bits)) & 31];
  return out;
}

function fromZbase32(text: string): Uint8Array | null {
  const out = new Uint8Array(Math.floor((text.length * 5) / 8));
  let value = 0;
  let bits = 0;
  let at = 0;
  for (const ch of text) {
    const i = ZBASE32.indexOf(ch);
    if (i < 0) return null;
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out[at++] = (value >>> bits) & 0xff;
    }
  }
  // One spelling only: the padding bits are zero.
  if ((value & ((1 << bits) - 1)) !== 0) return null;
  return out;
}

function base58(bytes: Uint8Array): string {
  const digits = [0];
  for (const byte of bytes) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      carry += digits[i]! << 8;
      digits[i] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  // Each leading zero byte is a leading '1'.
  let out = '';
  for (let i = 0; i < bytes.length && bytes[i] === 0; i++) out += '1';
  for (let i = digits.length - 1; i >= 0; i--) out += BASE58[digits[i]!];
  return out;
}

function fromBase58(text: string): Uint8Array | null {
  const bytes = [0];
  for (const ch of text) {
    const i = BASE58.indexOf(ch);
    if (i < 0) return null;
    let carry = i;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j]! * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (const ch of text) {
    if (ch !== '1') break;
    bytes.push(0);
  }
  return new Uint8Array(bytes.reverse());
}

/** The root key of a workspace id (`z6Mk…`), or null when it isn't an ed25519 did:key id. */
function keyOfId(id: string): Uint8Array | null {
  if (!id.startsWith('z')) return null;
  const bytes = fromBase58(id.slice(1));
  if (bytes === null || bytes.length !== ED25519.length + KEY_BYTES || bytes[0] !== ED25519[0] || bytes[1] !== ED25519[1]) return null;
  return bytes.slice(ED25519.length);
}

/** A workspace id (`z6Mk…`) as a link writes it: 52 z-base-32 characters. */
export function linkIdOf(id: string): string {
  const key = keyOfId(id);
  if (key === null) throw new Error(`not a workspace id: ${id}`);
  return zbase32(key);
}

/**
 * The workspace id (`z6Mk…`) a link names: its 52 z-base-32 characters, or,
 * as links were written before, the id itself. Null for anything else.
 */
export function idOfLinkId(text: string): string | null {
  if (text.length === LINK_ID_LENGTH) {
    const key = fromZbase32(text);
    if (key === null || key.length !== KEY_BYTES || zbase32(key) !== text) return null;
    return `z${base58(new Uint8Array([...ED25519, ...key]))}`;
  }
  return keyOfId(text) === null ? null : text;
}
