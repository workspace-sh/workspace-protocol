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
//   - tables.ts what a share gives of a `.table`
//   - form.ts   `openForm(link)`, a form link in a page, browser-safe (also `./share/form`)
//   - form-serve.ts  the serving member's side of one connection to a form
// The grant and each request under it are UCAN 1.0 (./grant.ts, ./form-grant.ts),
// and so is a member's proof of who it is (./member.ts).

export { guestSeedFor, hostSeedFor, guestDidFor } from './guest-key.ts';
export { encodeShareLink, decodeShareLink, encodeFormLink, decodeFormLink, formMeetOf, isFormLink, shareUrl, ShareLinkError, EarlierLinkError, KNOWN_RELAYS, type ShareLink, type FormLink } from './link.ts';
export { connect, ShareUnavailable, type SharedFiles, type SharedFs, type ConnectOptions } from './guest.ts';
export { serveShare, type ShareFs, type ServeShareOptions, type ServedShare } from './serve.ts';
export { ShareScope, SharePathError, cleanPath } from './paths.ts';
export { SHARE_PROTOCOL, CHUNK, MAX_WRITE_BYTES, type Access, type ClosedReason } from './wire.ts';
export { SHARE_EDIT, SHARE_READ, checkGuestRequest, guestRequest, issueGuestGrant, readGuestGrant } from './grant.ts';
export { checkMember, memberProof } from './member.ts';
export { openForm, newAnswer, answerIdOf, FormUnavailable, type OpenForm, type OpenFormOptions, type FormUnavailableReason } from './form.ts';
export { sayBusy, serveForm, FORM_TIMINGS, type FormTimings, type ServedForm, type ServeFormOptions } from './form-serve.ts';
export { FORM_PROTOCOL, MAX_CONNECTION_BYTES, MAX_FORM_BYTES, type FormAdded, type FormEntry, type FormHost, type FormReason } from './form-wire.ts';
export { SHARE_ADD, SHARE_FORM, FormGrantError, formChecker, issueFormGrant, type FormChecker, type FormLinkRecord } from './form-grant.ts';
