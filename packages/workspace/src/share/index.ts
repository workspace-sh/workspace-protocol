// Live share: a folder, or some of its files, opened from a link in a
// browser, read and edited on the sharing device itself through a relay
// (docs/network/live-share.md).
//
// The parts, each usable alone:
//   - link.ts   the link format, `#share=…`
//   - guest.ts  `connect(link)`, the guest's side, browser-safe (also `./share/guest`)
//   - serve.ts  the sharing device's side of one connection
//   - folder.ts a folder on this device as a share's files (`./share/folder`, not for browsers)
//   - paths.ts  what a share covers
// The grant and each request under it are UCAN 1.0 (./grant.ts).

export { guestSeedFor, guestDidFor } from './guest-key.ts';
export { encodeShareLink, decodeShareLink, shareUrl, ShareLinkError, type ShareLink } from './link.ts';
export { connect, ShareUnavailable, type SharedFiles, type SharedFs, type ConnectOptions } from './guest.ts';
export { serveShare, type ShareFs, type ServeShareOptions, type ServedShare } from './serve.ts';
export { ShareScope, SharePathError, cleanPath } from './paths.ts';
export { SHARE_PROTOCOL, CHUNK, MAX_WRITE_BYTES, type Access, type ClosedReason } from './wire.ts';
export { SHARE_EDIT, SHARE_READ, checkGuestRequest, guestRequest, issueGuestGrant, readGuestGrant } from './grant.ts';
