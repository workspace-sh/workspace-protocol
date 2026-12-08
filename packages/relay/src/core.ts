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
} as const;

export interface Limits {
  /** How long one device waits for the other before it is closed. */
  waitMs: number;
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
    maxFrameBytes: read('RELAY_MAX_FRAME_BYTES', base.maxFrameBytes),
    maxMeetingBytes: read('RELAY_MAX_MEETING_BYTES', base.maxMeetingBytes),
    maxMeetingMs: read('RELAY_MAX_MEETING_MS', base.maxMeetingMs),
    silenceMs: read('RELAY_SILENCE_MS', base.silenceMs),
    maxWaiting: read('RELAY_MAX_WAITING', base.maxWaiting),
  };
}

const MEET_PATH = /^\/v1\/(pair|serve|reach)\/([0-9a-f]{64})$/;

/** How a connection takes part: one of two in a meeting, or serving a key or reaching one that is served. */
export type Role = 'pair' | 'serve' | 'reach';

/** The meeting key and role in a request path, or null if the path is not a meeting request. */
export function meetingFrom(pathname: string): { key: string; role: Role } | null {
  const m = MEET_PATH.exec(pathname);
  return m ? { key: m[2]!, role: m[1] as Role } : null;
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
  waitedMs: number;
  connectedMs: number;
  bytes: number;
}

export function meetingEvent(side: Side, outcome: Outcome, now: number): MeetingEvent {
  const met = side.pairedAt !== null;
  return {
    outcome,
    met,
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
    waitedMs: t.waitedMs + e.waitedMs,
    connectedMs: t.connectedMs + e.connectedMs,
    bytes: t.bytes + e.bytes,
  };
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
 * When a side must be closed if nothing else happens first. `pingedAt` is
 * when it last sent a heartbeat, or null if it never has.
 */
export function deadlineFor(side: Side, limits: Limits, pingedAt: number | null = null): Deadline {
  const limit: Deadline =
    side.pairedAt === null
      ? { at: side.joinedAt + limits.waitMs, code: CLOSE.NO_PEER, reason: 'no peer arrived' }
      : { at: side.pairedAt + limits.maxMeetingMs, code: CLOSE.LIMIT, reason: 'meeting time limit' };
  if (pingedAt === null) return limit;
  const silent = pingedAt + limits.silenceMs;
  return silent < limit.at ? { at: silent, code: CLOSE.SILENT, reason: 'heartbeat stopped' } : limit;
}
