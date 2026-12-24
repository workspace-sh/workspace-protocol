// The relay core: the rules every adapter follows, with no transport in it.
//
// A meeting is two WebSocket connections that ask for the same meeting key.
// The relay pairs them and passes binary frames between them, unread. It
// holds no state beyond the meeting itself and has no authority: devices
// encrypt end to end inside the relayed stream and check who is on the
// other end themselves.
//
// The wire protocol, version 1:
//   1. A device opens `wss://<relay>/v1/pair/<key>`, where <key> is 64 hex
//      characters (32 bytes) both devices derived for this meeting.
//   2. A third connection for a key that already has two is accepted and
//      closed at once with CLOSE.FULL: a browser can't read the status of a
//      refused upgrade, and a close code it can.
//   3. When the second device arrives, the relay sends the text frame
//      `paired` to both. Devices send nothing before it.
//   4. From then on every binary frame one device sends reaches the other
//      unchanged. Text frames from devices are not allowed.
//   5. When either device leaves, the relay closes the other with
//      CLOSE.PEER_LEFT. The key can be used again for a new meeting.
//   6. Serving (`/v1/serve/<key>` and `/v1/reach/<key>`): any number of
//      devices may wait under one key to serve it, up to maxWaiting, and
//      each connection that reaches the key is paired with the one that has
//      waited longest. Two that serve are never paired with each other, nor
//      two that reach. Each pair is its own meeting, with its own limits, and
//      ends as one (5). Serving and pairing are apart: a `pair` connection
//      never meets one serving or reaching the same key. So several devices
//      can stand ready for one visitor, and none needs to know of the others.
//   7. At any time a device may send the text frame `ping`; the relay
//      answers `pong` and passes nothing on. A device that has sent one is
//      taken to be sending them, every HEARTBEAT_MS: once it has been silent
//      for `silenceMs` it is closed with CLOSE.SILENT, and its meeting with
//      it. A phone that loses its network or is suspended is let go in
//      seconds, and the other device can look for it another way. A device
//      that never pings is held to the other limits only.

export const PROTOCOL_VERSION = 1;

/** The text frame the relay sends to both devices once they are paired. */
export const PAIRED = 'paired';

/** The heartbeat a device may send, and the relay's answer. */
export const PING = 'ping';
export const PONG = 'pong';

/** How often a device that pings sends one. */
export const HEARTBEAT_MS = 20_000;

/** Close codes the relay uses (the 4000 to 4999 range is for applications). */
export const CLOSE = {
  /** The other device left. */
  PEER_LEFT: 4000,
  /** A device sent data before it was paired, or sent a text frame. */
  PROTOCOL: 4001,
  /** No second device arrived in time. */
  NO_PEER: 4002,
  /** A frame, the meeting's bytes or its duration went over a limit. */
  LIMIT: 4003,
  /** A device that sends heartbeats stopped sending them. */
  SILENT: 4004,
  /** The meeting already has its two devices. */
  FULL: 4005,
  /** Too many connections from one address in a short time. */
  BUSY: 4006,
  /** A hosted meeting its host has turned off (`/v1/off`): nobody is met there again. */
  OFF: 4007,
} as const;

/**
 * What one address is counted under when the relay caps how often it may
 * connect: an IPv4 address as it is, an IPv6 address by its first 64 bits,
 * since one home or phone is handed a whole /64 and could change the rest at
 * will. Neither adapter stores it: the count is Cloudflare's own, or in the
 * plain process's memory.
 */
export function addressKey(address: string): string {
  const ip = address.trim().toLowerCase();
  if (!ip.includes(':')) return ip;
  const [head = '', tail = ''] = ip.split('%')[0]!.split('::');
  const front = head ? head.split(':') : [];
  const back = tail ? tail.split(':') : [];
  // An IPv4 address written at the end (::ffff:1.2.3.4) is counted as itself.
  const last = back.at(-1) ?? front.at(-1) ?? '';
  if (last.includes('.')) return last;
  const missing = ip.includes('::') ? 8 - front.length - back.length : 0;
  const groups = [...front, ...Array(Math.max(0, missing)).fill('0'), ...back];
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

export interface Limits {
  /** How long one device waits for the other before it is closed. */
  waitMs: number;
  /**
   * How long a device that serves a key, and keeps its heartbeat, waits for a
   * visitor. Longer than `waitMs`: it stands ready all day, so each wait that
   * ends is only asked for again.
   */
  serveWaitMs: number;
  /** The largest single frame passed through. */
  maxFrameBytes: number;
  /** Bytes passed in both directions over one meeting. */
  maxMeetingBytes: number;
  /** How long one meeting may last. */
  maxMeetingMs: number;
  /** How long a device that pings may go without one before it is closed. */
  silenceMs: number;
  /** Connections that may wait under one key at once to serve it, and as many to reach it. */
  maxWaiting: number;
}

export const DEFAULT_LIMITS: Limits = {
  waitMs: 60_000,
  serveWaitMs: 30 * 60_000,
  maxFrameBytes: 1024 * 1024,
  maxMeetingBytes: 512 * 1024 * 1024,
  maxMeetingMs: 2 * 60 * 60 * 1000,
  // Two heartbeats missed, and a little over.
  silenceMs: 45_000,
  // Enough members of one workspace standing ready for one link. A setting, not
  // a rule: whoever runs a relay sets it (RELAY_MAX_WAITING).
  maxWaiting: 16,
};

/** Reads limits from string settings (environment variables), keeping defaults for anything unset or invalid. */
export function limitsFrom(env: Record<string, unknown>, base: Limits = DEFAULT_LIMITS): Limits {
  const read = (name: string, fallback: number): number => {
    const raw = env[name];
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return {
    waitMs: read('RELAY_WAIT_MS', base.waitMs),
    serveWaitMs: read('RELAY_SERVE_WAIT_MS', base.serveWaitMs),
    maxFrameBytes: read('RELAY_MAX_FRAME_BYTES', base.maxFrameBytes),
    maxMeetingBytes: read('RELAY_MAX_MEETING_BYTES', base.maxMeetingBytes),
    maxMeetingMs: read('RELAY_MAX_MEETING_MS', base.maxMeetingMs),
    silenceMs: read('RELAY_SILENCE_MS', base.silenceMs),
    maxWaiting: read('RELAY_MAX_WAITING', base.maxWaiting),
  };
}

/**
 * Until when a lobby keeps a meeting it was told waits, if the meeting never
 * says it ended: past this nobody can still be waiting in it.
 */
export function lobbyKeepsUntil(entry: { role: Role; joinedAt: number }, limits: Limits): number {
  const wait = entry.role === 'serve' ? Math.max(limits.waitMs, limits.serveWaitMs) : limits.waitMs;
  return entry.joinedAt + wait + limits.waitMs;
}

const MEET_PATH = /^\/v1\/(pair|serve|reach|host|visit)\/([0-9a-f]{64})$/;

/** How a connection takes part: one of two in a meeting, or serving a key or reaching one that is served. */
export type Role = 'pair' | 'serve' | 'reach';

/**
 * The meeting key and role in a request path, or null if the path is not a meeting request.
 *
 * `host` and `visit` serve and reach as `serve` and `reach` do, in lobbies of their own (`hosted`): only a
 * device that proves it holds the key the meeting key commits to may host (`checkHostProof`), and a `serve`
 * connection, which proves nothing, never meets a `visit`. A form's public link is met this way, so someone who
 * only has the link can't stand in for the members who answer it.
 */
export function meetingFrom(pathname: string): { key: string; role: Role; hosted: boolean } | null {
  const m = MEET_PATH.exec(pathname);
  if (!m) return null;
  const said = m[1]!;
  const role: Role = said === 'host' ? 'serve' : said === 'visit' ? 'reach' : (said as Role);
  return { key: m[2]!, role, hosted: said === 'host' || said === 'visit' };
}

/** What a meeting key is made from for a hosted meeting: shared with the clients that make them. */
export const HOST_MEET_CONTEXT = 'workspace form host\0';
/** What a host signs: this, the meeting key in hex, a NUL, and the time in seconds. */
export const HOST_PROOF_CONTEXT = 'workspace relay host\0';
/** What a host signs to turn its meeting off: as a host's proof, under its own context, so neither stands for the other. */
export const HOST_OFF_CONTEXT = 'workspace relay host off\0';
const OFF_PATH = /^\/v1\/off\/([0-9a-f]{64})$/;

/**
 * The meeting key a turn-off request names, or null if the path isn't one. Its host proves itself as when
 * hosting (`checkHostProof` under HOST_OFF_CONTEXT); from then on the relay meets nobody there, for good, so
 * a link stays off even for someone who kept its host key (docs/network/live-share.md, "Forms").
 */
export function offKeyFrom(pathname: string): string | null {
  return OFF_PATH.exec(pathname)?.[1] ?? null;
}
/** How far a host's signed time may be from the relay's clock. */
export const HOST_PROOF_SKEW_S = 120;

const hexBytes = (hex: string): Uint8Array<ArrayBuffer> | null =>
  /^(?:[0-9a-f]{2})+$/.test(hex) ? new Uint8Array(hex.match(/../g)!.map((b) => parseInt(b, 16))) : null;
const hexOf = (bytes: ArrayBuffer | Uint8Array): string => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');

/**
 * Whether a `host` connection to meeting `key` proves it holds the key the meeting is for: its query carries
 * `pub` (the Ed25519 public key, hex), `ts` (seconds) and `sig` (hex) over HOST_PROOF_CONTEXT, `key`, NUL and
 * `ts`. The meeting key must be SHA-256(HOST_MEET_CONTEXT ‖ pub), so nobody can host a meeting under a key of
 * their own. Uses Web Crypto, as Workers and Node both have it.
 */
export async function checkHostProof(query: URLSearchParams, key: string, nowMs: number, subtle: typeof globalThis.crypto.subtle = globalThis.crypto.subtle, signed: string = HOST_PROOF_CONTEXT): Promise<boolean> {
  try {
    const pub = hexBytes(query.get('pub') ?? '');
    const sig = hexBytes(query.get('sig') ?? '');
    const ts = query.get('ts') ?? '';
    if (pub === null || pub.length !== 32 || sig === null || sig.length !== 64 || !/^\d{1,12}$/.test(ts)) return false;
    if (Math.abs(Number(ts) - Math.floor(nowMs / 1000)) > HOST_PROOF_SKEW_S) return false;
    const context = new TextEncoder().encode(HOST_MEET_CONTEXT);
    const committed = new Uint8Array(context.length + 32);
    committed.set(context);
    committed.set(pub, context.length);
    if (hexOf(await subtle.digest('SHA-256', committed)) !== key) return false;
    const signer = await subtle.importKey('raw', pub, { name: 'Ed25519' }, false, ['verify']);
    return await subtle.verify('Ed25519', signer, sig, new TextEncoder().encode(`${signed}${key}\0${ts}`));
  } catch {
    return false;
  }
}

/** The name a key's lobby goes by: hosted meetings are apart from served ones under the same key. */
export function lobbyName(at: { key: string; hosted: boolean }): string {
  return at.hosted ? `hosted:${at.key}` : at.key;
}

/** The meeting key in a request path, or null if the path is not a meeting request. */
export function meetingKeyFrom(pathname: string): string | null {
  return meetingFrom(pathname)?.key ?? null;
}

/** A connection already under a key, as `place` needs to see it. */
export interface Present {
  role: Role;
  /** The meeting it is in, within its key. */
  meeting: string;
  paired: boolean;
  joinedAt: number;
}

export type Placement =
  | { ok: true; meeting: string; pairs: boolean }
  | { ok: false; reason: string };

/**
 * Where a new connection with `role` goes, among those already under its
 * key. `fresh` names a new meeting, if it starts one. Pairing and serving are
 * apart: a `pair` connection never meets one serving or reaching the same
 * key, nor the reverse.
 */
export function place(present: readonly Present[], role: Role, fresh: string, maxWaiting = DEFAULT_LIMITS.maxWaiting): Placement {
  if (role === 'pair') {
    const a = admit(present.filter((p) => p.role === 'pair').length);
    return a.ok ? { ok: true, meeting: 'pair', pairs: a.pairs } : a;
  }
  const other: Role = role === 'serve' ? 'reach' : 'serve';
  const waiting = present.filter((p) => !p.paired && p.role !== 'pair');
  const partner = waiting.filter((p) => p.role === other).sort((a, b) => a.joinedAt - b.joinedAt)[0];
  if (partner) return { ok: true, meeting: partner.meeting, pairs: true };
  if (waiting.filter((p) => p.role === role).length >= maxWaiting) {
    return { ok: false, reason: `${maxWaiting} already waiting` };
  }
  return { ok: true, meeting: fresh, pairs: false };
}

export type Admission =
  | { ok: true; pairs: boolean }
  | { ok: false; reason: string };

/** Whether a new connection may join a meeting that already has `present` connections. */
export function admit(present: number): Admission {
  if (present >= 2) return { ok: false, reason: 'meeting is full' };
  return { ok: true, pairs: present === 1 };
}

/** What one device's side of a meeting has done, as stored per connection. */
export interface Side {
  /** How it takes part, and the meeting it is in within its key. Absent from sides stored before serving: `pair`. */
  role?: Role;
  meeting?: string;
  joinedAt: number;
  pairedAt: number | null;
  bytes: number;
  /** Set once the side's end has been recorded, so it is counted once. */
  ended?: boolean;
  /** A random name for this connection among those open now. It says nothing about the device. */
  id?: string;
}

/** How one device's side of a meeting ended, for the relay's own counts. */
export type Outcome =
  /** The device closed after meeting the other. */
  | 'left'
  /** The other device left, so this one was closed. */
  | 'peer_left'
  /** The device closed while still waiting. */
  | 'gave_up'
  /** Nobody came within the wait limit. */
  | 'no_peer'
  /** Its heartbeat stopped: a lost network or a suspended app. */
  | 'silent'
  /** A frame, byte or time limit. */
  | 'limit'
  /** It broke the protocol. */
  | 'protocol'
  /** The connection failed without a close. */
  | 'dropped';

/** The outcome for a side the relay closes with `code`. */
export function outcomeOfClose(code: number): Outcome {
  if (code === CLOSE.NO_PEER) return 'no_peer';
  if (code === CLOSE.SILENT) return 'silent';
  if (code === CLOSE.LIMIT) return 'limit';
  if (code === CLOSE.PEER_LEFT) return 'peer_left';
  return 'protocol';
}

/**
 * What the relay records when a side ends: how, how long it waited, how long
 * it was connected to the other device, and the bytes it sent. No key, no
 * address: nothing that says who met whom.
 */
export interface MeetingEvent {
  outcome: Outcome;
  met: boolean;
  /** It was a visitor to a served key, and met a device. */
  visit: boolean;
  waitedMs: number;
  connectedMs: number;
  bytes: number;
}

export function meetingEvent(side: Side, outcome: Outcome, now: number): MeetingEvent {
  const met = side.pairedAt !== null;
  return {
    outcome,
    met,
    visit: met && side.role === 'reach',
    waitedMs: (side.pairedAt ?? now) - side.joinedAt,
    connectedMs: met ? now - side.pairedAt! : 0,
    bytes: side.bytes,
  };
}

/** One day's totals: the only thing the relay keeps, and only for TOTALS_KEEP_DAYS. */
export interface DayTotals {
  /** Sides that ended, by outcome. */
  outcomes: Partial<Record<Outcome, number>>;
  /** Sides that met the other device. Two make one meeting. */
  met: number;
  /** Visitors who met a device. Absent from days kept before the relay counted them. */
  visits?: number;
  waitedMs: number;
  connectedMs: number;
  bytes: number;
}

export const TOTALS_KEEP_DAYS = 31;

export function emptyTotals(): DayTotals {
  return { outcomes: {}, met: 0, waitedMs: 0, connectedMs: 0, bytes: 0 };
}

/** `t` with one more ended side added: everything the event says becomes a sum. */
export function addEvent(t: DayTotals, e: MeetingEvent): DayTotals {
  return {
    outcomes: { ...t.outcomes, [e.outcome]: (t.outcomes[e.outcome] ?? 0) + 1 },
    met: t.met + (e.met ? 1 : 0),
    ...(t.visits !== undefined || e.visit ? { visits: (t.visits ?? 0) + (e.visit ? 1 : 0) } : {}),
    waitedMs: t.waitedMs + e.waitedMs,
    connectedMs: t.connectedMs + e.connectedMs,
    bytes: t.bytes + e.bytes,
  };
}

/** One connection open now, as the relay counts them: how it takes part, and whether it met the other side. */
export interface OpenSide {
  role: Role;
  met: boolean;
  /** When it can no longer be open, so one whose end was never recorded stops being counted. */
  until: number;
}

/** Connections open now, by what they are for. */
export interface Active {
  /** Devices connected to another device. */
  devices: number;
  /** Devices waiting for another device. */
  devicesWaiting: number;
  /** Visitors with a share link open. */
  visitors: number;
  /** Visitors waiting for a device to answer. */
  visitorsWaiting: number;
  /** Devices standing ready to answer a link, counted once for each link. */
  linksReady: number;
}

/** How long after its last possible moment an open connection is still counted. */
const OPEN_SLACK_MS = 5 * 60_000;

export function openSide(role: Role, met: boolean, limits: Limits, now: number): OpenSide {
  const longest = met ? limits.maxMeetingMs : role === 'serve' ? Math.max(limits.waitMs, limits.serveWaitMs) : limits.waitMs;
  return { role, met, until: now + longest + OPEN_SLACK_MS };
}

export function countActive(open: Iterable<OpenSide>, now: number): Active {
  const a: Active = { devices: 0, devicesWaiting: 0, visitors: 0, visitorsWaiting: 0, linksReady: 0 };
  for (const o of open) {
    if (o.until <= now) continue;
    if (o.role === 'pair') a[o.met ? 'devices' : 'devicesWaiting']++;
    else if (o.role === 'reach') a[o.met ? 'visitors' : 'visitorsWaiting']++;
    else if (!o.met) a.linksReady++;
  }
  return a;
}

/** The relay's sums since it began counting. */
export interface AllTime {
  /** The first day counted, YYYY-MM-DD. */
  since: string;
  totals: DayTotals;
}

/** All time from the days kept, for a relay that counted days before it counted this. */
export function allTimeFrom(days: { day: string; totals: DayTotals }[], now: number): AllTime {
  const totals = emptyTotals();
  for (const { totals: t } of days) {
    for (const [k, n] of Object.entries(t.outcomes) as [Outcome, number][]) totals.outcomes[k] = (totals.outcomes[k] ?? 0) + n;
    totals.met += t.met;
    if (t.visits !== undefined) totals.visits = (totals.visits ?? 0) + t.visits;
    totals.waitedMs += t.waitedMs;
    totals.connectedMs += t.connectedMs;
    totals.bytes += t.bytes;
  }
  return { since: days.map((d) => d.day).sort()[0] ?? dayOf(now), totals };
}

/** The UTC day an event falls in, as YYYY-MM-DD. */
export const dayOf = (now: number) => new Date(now).toISOString().slice(0, 10);

/** Days older than the keep window, among `days`. */
export function expiredDays(days: string[], now: number): string[] {
  const oldest = dayOf(now - (TOTALS_KEEP_DAYS - 1) * 86_400_000);
  return days.filter((d) => d < oldest);
}

export function newSide(now: number, role: Role = 'pair', meeting = 'pair'): Side {
  return { role, meeting, joinedAt: now, pairedAt: null, bytes: 0 };
}

/** The meeting a side is in, within its key. */
export const meetingOf = (side: Side): string => side.meeting ?? 'pair';

/**
 * Each frame is counted as at least this many bytes, so a flood of tiny or
 * empty frames runs into the meeting's byte limit like any other traffic.
 */
export const MIN_FRAME_COST = 64;

export type FrameVerdict =
  | { forward: true; side: Side }
  | { forward: false; code: number; reason: string };

/**
 * Decides what happens to one frame from a device. `meetingBytes` is the
 * total already passed in both directions; the returned side carries this
 * device's new count.
 */
export function onFrame(
  side: Side,
  frame: { binary: boolean; size: number },
  meetingBytes: number,
  limits: Limits,
): FrameVerdict {
  if (side.pairedAt === null) return { forward: false, code: CLOSE.PROTOCOL, reason: 'not paired yet' };
  if (!frame.binary) return { forward: false, code: CLOSE.PROTOCOL, reason: 'binary frames only' };
  if (frame.size > limits.maxFrameBytes) return { forward: false, code: CLOSE.LIMIT, reason: 'frame too large' };
  const cost = Math.max(frame.size, MIN_FRAME_COST);
  if (meetingBytes + cost > limits.maxMeetingBytes) {
    return { forward: false, code: CLOSE.LIMIT, reason: 'meeting byte limit' };
  }
  return { forward: true, side: { ...side, bytes: side.bytes + cost } };
}

export type Deadline = { at: number; code: number; reason: string };

/**
 * How long a side may wait. A device serving a key waits longer only while it
 * keeps a heartbeat: without one, a lost device would hold its place, and
 * visitors would be sent to it.
 */
function waitOf(side: Side, limits: Limits, beats: boolean): number {
  return side.role === 'serve' && beats ? Math.max(limits.waitMs, limits.serveWaitMs) : limits.waitMs;
}

/**
 * When a side must be closed if nothing else happens first. `pingedAt` is
 * when it last sent a heartbeat, or null if it never has.
 */
export function deadlineFor(side: Side, limits: Limits, pingedAt: number | null = null): Deadline {
  const limit: Deadline =
    side.pairedAt === null
      ? { at: side.joinedAt + waitOf(side, limits, pingedAt !== null), code: CLOSE.NO_PEER, reason: 'no peer arrived' }
      : { at: side.pairedAt + limits.maxMeetingMs, code: CLOSE.LIMIT, reason: 'meeting time limit' };
  if (pingedAt === null) return limit;
  const silent = pingedAt + limits.silenceMs;
  return silent < limit.at ? { at: silent, code: CLOSE.SILENT, reason: 'heartbeat stopped' } : limit;
}
