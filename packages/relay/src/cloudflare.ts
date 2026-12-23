// The Cloudflare adapter: a Worker that routes each meeting key to its own
// Durable Object. The object accepts both WebSockets with the hibernation
// API, so an idle meeting costs nothing while it waits, and keeps each
// side's state in the socket's attachment so it survives hibernation.
// Heartbeats are answered by Cloudflare itself (an auto-response), so a
// device's pings never wake the object; the alarm reads when each side last
// pinged and lets a silent one go.
//
// A served key (`/v1/serve/<key>`, `/v1/reach/<key>`) has a Lobby object of
// its own, which only decides which meeting a new connection joins (core's
// `place`) and keeps the meetings that are waiting. Each meeting is then a
// Meeting object of its own, like any pairing: so meetings under one key
// never share a thread, and one ending never waits on another.
//
// The free plan allows only SQLite-backed Durable Objects, which is what
// wrangler.toml declares (`new_sqlite_classes`). The relay stores nothing but
// a served key's waiting meetings, for as long as they wait.

import { DurableObject } from 'cloudflare:workers';
import { Hono } from 'hono';
import {
  CLOSE,
  PAIRED,
  PING,
  PONG,
  PROTOCOL_VERSION,
  addressKey,
  admit,
  deadlineFor,
  limitsFrom,
  lobbyKeepsUntil,
  addEvent,
  allTimeFrom,
  countActive,
  dayOf,
  emptyTotals,
  expiredDays,
  meetingEvent,
  outcomeOfClose,
  checkHostProof,
  offKeyFrom,
  HOST_OFF_CONTEXT,
  lobbyName,
  meetingFrom,
  meetingKeyFrom,
  newSide,
  onFrame,
  openSide,
  place,
  type Active,
  type AllTime,
  type Limits,
  type DayTotals,
  type MeetingEvent,
  type OpenSide,
  type Outcome,
  type Role,
  type Side,
} from './core.ts';

export interface Env {
  MEETINGS: DurableObjectNamespace<Meeting>;
  /** One per served key: which of its meetings are waiting. */
  LOBBIES: DurableObjectNamespace<Lobby>;
  RELAY_WAIT_MS?: string;
  RELAY_MAX_WAITING?: string;
  RELAY_MAX_FRAME_BYTES?: string;
  RELAY_MAX_MEETING_BYTES?: string;
  RELAY_MAX_MEETING_MS?: string;
  RELAY_SILENCE_MS?: string;
  /** Daily totals of how meetings ended (one object). Optional: without it nothing is counted. */
  TOTALS?: DurableObjectNamespace<Totals>;
  /**
   * How often one address may connect (wrangler.toml, `[[ratelimits]]`).
   * Optional: without it, or with RELAY_ADDRESS_CAP set to "off", every
   * address may connect as often as it likes.
   */
  ADDRESSES?: RateLimit;
  /** How often one address may turn meetings off: each is kept for good. Optional, as ADDRESSES. */
  OFFS?: RateLimit;
  RELAY_ADDRESS_CAP?: string;
}

const app = new Hono<{ Bindings: Env }>();

app.get('/', (c) => c.text(`workspace relay, protocol ${PROTOCOL_VERSION}\n`));
app.get('/health', (c) => c.text(`workspace relay, protocol ${PROTOCOL_VERSION}\n`));

// One address connecting too often is turned away here, before it reaches
// any Durable Object, so a client stuck in a loop can't spend the day's
// requests on its own. Cloudflare holds the count, per location and only for
// its window; the relay keeps nothing of the address.
app.use('/v1/*', async (c, next) => {
  const ip = c.req.header('cf-connecting-ip');
  if (!c.env.ADDRESSES || c.env.RELAY_ADDRESS_CAP === 'off' || !ip) return next();
  const { success } = await c.env.ADDRESSES.limit({ key: addressKey(ip) });
  if (!success) return turnAway('too many connections from one address', CLOSE.BUSY);
  return next();
});

app.get('/v1/pair/:key', (c) => {
  const key = meetingKeyFrom(new URL(c.req.url).pathname);
  if (!key) return c.text('Not Found', 404);
  if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') return c.text('expected a WebSocket', 426);
  const stub = c.env.MEETINGS.get(c.env.MEETINGS.idFromName(key));
  return stub.fetch(c.req.raw);
});

// A host turning its own meeting off, for good: kept in that meeting's lobby.
app.get('/v1/off/:key', async (c) => {
  const url = new URL(c.req.url);
  const key = offKeyFrom(url.pathname);
  if (!key) return c.text('Not Found', 404);
  if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') return c.text('expected a WebSocket', 426);
  if (!(await checkHostProof(url.searchParams, key, Date.now(), undefined, HOST_OFF_CONTEXT))) return c.text('Forbidden', 403);
  const ip = c.req.header('cf-connecting-ip');
  if (c.env.OFFS && c.env.RELAY_ADDRESS_CAP !== 'off' && ip && !(await c.env.OFFS.limit({ key: addressKey(ip) })).success) {
    return turnAway('too many turned off from one address', CLOSE.BUSY);
  }
  await c.env.LOBBIES.get(c.env.LOBBIES.idFromName(lobbyName({ key, hosted: true }))).turnOff();
  return turnAway('turned off', CLOSE.OFF);
});

// Serving and reaching: the key's lobby says which meeting, and the
// connection goes to that meeting's own object, named apart from pairing's.
app.get('/v1/:role/:key', async (c) => {
  const url = new URL(c.req.url);
  const at = meetingFrom(url.pathname);
  if (!at || at.role === 'pair') return c.text('Not Found', 404);
  if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') return c.text('expected a WebSocket', 426);
  // A host proves it holds the key its meeting is for, before anything is kept for it.
  if (at.hosted && at.role === 'serve' && !(await checkHostProof(url.searchParams, at.key, Date.now()))) return c.text('Forbidden', 403);
  // Hosted meetings have their own lobby: a plain serve under the same key never meets a visit.
  const lobby = lobbyName(at);
  const placed = await c.env.LOBBIES.get(c.env.LOBBIES.idFromName(lobby)).place(at.role);
  if (!placed.ok) return turnAway(placed.reason, placed.off ? CLOSE.OFF : CLOSE.FULL);
  const stub = c.env.MEETINGS.get(c.env.MEETINGS.idFromName(`served:${lobby}:${placed.meeting}`));
  const headers = new Headers(c.req.raw.headers);
  headers.set(
    LOBBY_HEADER,
    JSON.stringify({ key: lobby, meeting: placed.meeting, role: at.role, pairs: placed.pairs } satisfies Placed),
  );
  return stub.fetch(new Request(c.req.raw, { headers }));
});

export default app;

/** Which served meeting a connection was placed in, from the Worker to the Meeting object. */
const LOBBY_HEADER = 'x-relay-placed';

interface Placed {
  key: string;
  meeting: string;
  role: Role;
  /** Whether the lobby sent it to meet one waiting there. */
  pairs: boolean;
}

/** A WebSocket accepted only to be closed with the reason: a browser can read a close code, not a refused upgrade's status. */
function turnAway(reason: string, code: number = CLOSE.FULL): Response {
  const [turnedAway, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
  server.accept();
  server.close(code, reason);
  return new Response(null, { status: 101, webSocket: turnedAway });
}

export class Meeting extends DurableObject<Env> {
  private limits: Limits;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.limits = limitsFrom(env as unknown as Record<string, unknown>);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  private open(): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN);
  }

  private sideOf(ws: WebSocket): Side {
    return ws.deserializeAttachment() as Side;
  }

  private deadlineOf(ws: WebSocket) {
    const pinged = this.ctx.getWebSocketAutoResponseTimestamp(ws);
    return deadlineFor(this.sideOf(ws), this.limits, pinged ? pinged.getTime() : null);
  }

  private async scheduleAlarm(): Promise<void> {
    const deadlines = this.open().map((ws) => this.deadlineOf(ws).at);
    if (deadlines.length === 0) return void (await this.ctx.storage.deleteAlarm());
    // Pings never wake the object, so it cannot tell when a side starts or
    // stops sending them: it looks again at least once per silence limit.
    await this.ctx.storage.setAlarm(Math.min(...deadlines, Date.now() + this.limits.silenceMs));
  }

  override async fetch(req: Request): Promise<Response> {
    const present = this.open();
    const verdict = admit(present.length);
    if (!verdict.ok) return turnAway(verdict.reason);
    const placed = req.headers.get(LOBBY_HEADER);
    const role: Role = placed === null ? 'pair' : (JSON.parse(placed) as Placed).role;
    if (placed !== null) {
      // A served key's meeting. The lobby already counts it as waiting, or
      // as taken; it is told only when that turned out wrong: sent to meet
      // one who had already gone, this connection waits here instead.
      const at = JSON.parse(placed) as Placed;
      await this.ctx.storage.put('placed', at);
      if (at.pairs && !verdict.pairs) {
        this.ctx.waitUntil(this.lobby(at).waiting(at.meeting, at.role, Date.now()).catch(() => undefined));
      }
    }

    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    const now = Date.now();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ ...newSide(now, role), id: crypto.randomUUID() } satisfies Side);

    if (verdict.pairs) {
      for (const ws of [...present, server]) {
        ws.serializeAttachment({ ...this.sideOf(ws), pairedAt: now } satisfies Side);
        ws.send(PAIRED);
      }
    }
    this.countOpen(verdict.pairs ? [...present, server] : [server], verdict.pairs, now);
    await this.scheduleAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: ArrayBuffer | string): Promise<void> {
    const peers = this.open();
    const total = peers.reduce((n, p) => n + this.sideOf(p).bytes, 0);
    const binary = typeof message !== 'string';
    const size = binary ? message.byteLength : new TextEncoder().encode(message).byteLength;
    const v = onFrame(this.sideOf(ws), { binary, size }, total, this.limits);
    if (!v.forward) return this.end(ws, v.code, v.reason);
    ws.serializeAttachment(v.side);
    for (const other of peers) if (other !== ws) other.send(message);
  }

  /**
   * Counts how a side ended, once, into the day's totals. Only sums are
   * kept: nothing names the meeting or the device, and no event is stored.
   */
  private record(ws: WebSocket, outcome: Outcome): void {
    const side = this.sideOf(ws);
    if (!side || side.ended) return;
    try {
      ws.serializeAttachment({ ...side, ended: true } satisfies Side);
    } catch {
      // closed: its attachment can no longer change, and it ends here anyway
    }
    const e = meetingEvent(side, outcome, Date.now());
    // Not awaited by the close: counting never holds up a meeting ending.
    const counted = this.totals()?.add(e, side.id);
    if (counted) this.ctx.waitUntil(counted.catch(() => undefined));
  }

  /** One stub for the object's life, so a connection's end is never counted before its opening. */
  private totals(): DurableObjectStub<Totals> | undefined {
    const ns = this.env.TOTALS;
    return (this.totalsStub ??= ns?.get(ns.idFromName('all')));
  }
  private totalsStub: DurableObjectStub<Totals> | undefined;

  /** Counts these connections as open now, until each one's end is recorded. */
  private countOpen(sockets: WebSocket[], met: boolean, now: number): void {
    const open: Record<string, OpenSide> = {};
    for (const ws of sockets) {
      const side = this.sideOf(ws);
      if (side.id) open[side.id] = openSide(side.role ?? 'pair', met, this.limits, now);
    }
    const counted = this.totals()?.opened(open);
    if (counted) this.ctx.waitUntil(counted.catch(() => undefined));
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.record(ws, this.sideOf(ws)?.pairedAt != null ? 'left' : 'gave_up');
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
    this.peerLeft(ws);
    this.leftLobby();
    await this.scheduleAlarm();
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.record(ws, 'dropped');
    this.peerLeft(ws);
    this.leftLobby();
    await this.scheduleAlarm();
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    for (const ws of this.open()) {
      const d = this.deadlineOf(ws);
      if (d.at <= now) this.end(ws, d.code, d.reason);
    }
    // A meeting whose last side went without a close event still lets its lobby know.
    if (this.open().length === 0) this.leftLobby();
    await this.scheduleAlarm();
  }

  private lobby(at: Placed): DurableObjectStub<Lobby> {
    return this.env.LOBBIES.get(this.env.LOBBIES.idFromName(at.key));
  }

  /**
   * A served meeting that ends, or loses its waiting side, is no longer one
   * to offer, and keeps no record of itself: each served meeting is an object
   * of its own, so one left behind would stay for every visitor ever served.
   */
  private leftLobby(): void {
    this.ctx.waitUntil(
      (async () => {
        const at = await this.ctx.storage.get<Placed>('placed');
        if (!at) return;
        try {
          await this.lobby(at).taken(at.meeting);
        } finally {
          // Kept if a connection arrived meanwhile: it is the meeting now. Not
          // kept when the lobby could not be told: it lets the meeting go itself.
          if (this.open().length === 0) await this.ctx.storage.delete('placed');
        }
      })().catch(() => undefined),
    );
  }

  /** Closes one side and, with it, the meeting. */
  private end(ws: WebSocket, code: number, reason: string): void {
    this.record(ws, outcomeOfClose(code));
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
    this.peerLeft(ws);
    this.leftLobby();
  }

  private peerLeft(gone: WebSocket): void {
    for (const other of this.open()) {
      if (other === gone) continue;
      this.record(other, 'peer_left');
      try {
        other.close(CLOSE.PEER_LEFT, "peer left");
      } catch {
        // already closed
      }
    }
  }
}

/**
 * The relay's only record: per UTC day, how many sides ended each way, how
 * many met, and the summed waiting, connected time and bytes, and the same
 * sums since it began. Days older than TOTALS_KEEP_DAYS are deleted. While a
 * connection is open it has an entry here under a random name, which goes when
 * it closes: what it is for, never whose it is. Read by the maintenance page through its own
 * binding; there is no public address for it.
 */
export class Totals extends DurableObject<Env> {
  async opened(open: Record<string, OpenSide>): Promise<void> {
    await this.ctx.storage.put(Object.fromEntries(Object.entries(open).map(([id, o]) => [`open:${id}`, o])));
  }

  async add(e: MeetingEvent, id?: string): Promise<void> {
    const now = Date.now();
    const key = `day:${dayOf(now)}`;
    // Read before the day changes, so this event isn't counted twice the first time.
    const all = await this.allTime(now);
    const had = (await this.ctx.storage.get<DayTotals>(key)) ?? emptyTotals();
    await this.ctx.storage.put({ [key]: addEvent(had, e), all: { ...all, totals: addEvent(all.totals, e) } });
    if (id) await this.ctx.storage.delete(`open:${id}`);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + 86_400_000);
  }

  private async allTime(now: number): Promise<AllTime> {
    return (await this.ctx.storage.get<AllTime>('all')) ?? allTimeFrom(await this.days(), now);
  }

  /** The connections open now, and the sums since the relay began counting. */
  async now(): Promise<{ active: Active; allTime: AllTime }> {
    const now = Date.now();
    const open = await this.ctx.storage.list<OpenSide>({ prefix: 'open:' });
    const gone = [...open].filter(([, o]) => o.until <= now).map(([k]) => k);
    // A delete takes at most 128 keys; any left over go next time.
    if (gone.length > 0) await this.ctx.storage.delete(gone.slice(0, 128));
    return { active: countActive(open.values(), now), allTime: await this.allTime(now) };
  }

  /** The kept days, oldest first. */
  async days(): Promise<{ day: string; totals: DayTotals }[]> {
    const all = await this.ctx.storage.list<DayTotals>({ prefix: 'day:' });
    return [...all.entries()].map(([k, totals]) => ({ day: k.slice(4), totals }));
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    const days = [...(await this.ctx.storage.list({ prefix: 'day:' })).keys()].map((k) => k.slice(4));
    const old = expiredDays(days, now);
    if (old.length > 0) await this.ctx.storage.delete(old.map((d) => `day:${d}`));
    if (days.length > old.length) await this.ctx.storage.setAlarm(now + 86_400_000);
  }
}

/**
 * A served key's waiting meetings: which serve and which reach, and since
 * when. It decides where each new connection goes (core's `place`) and keeps
 * nothing else; each meeting tells it when it waits and when it no longer
 * does. Kept in storage, as a lobby holds no socket to keep it in memory.
 */
export class Lobby extends DurableObject<Env> {
  private readonly limits = limitsFrom(this.env as unknown as Record<string, unknown>);

  private async entries(): Promise<Map<string, { role: Role; joinedAt: number }>> {
    const all = await this.ctx.storage.list<{ role: Role; joinedAt: number }>({ prefix: 'm:' });
    // A meeting that failed to say it ended is let go once nobody could still be waiting in it.
    const now = Date.now();
    const stale = [...all].filter(([, e]) => lobbyKeepsUntil(e, this.limits) < now).map(([k]) => k);
    if (stale.length > 0) await this.ctx.storage.delete(stale);
    return new Map([...all].filter(([k]) => !stale.includes(k)).map(([k, e]) => [k.slice(2), e]));
  }

  /** Nobody is met under this key again. */
  async turnOff(): Promise<void> {
    await this.ctx.storage.put('off', true);
  }

  async place(role: Role): Promise<{ ok: true; meeting: string; pairs: boolean } | { ok: false; reason: string; off?: boolean }> {
    if (await this.ctx.storage.get<boolean>('off')) return { ok: false, reason: 'turned off', off: true };
    const entries = await this.entries();
    const present = [...entries].map(([meeting, e]) => ({ role: e.role, meeting, paired: false, joinedAt: e.joinedAt }));
    const placed = place(present, role, `m${crypto.randomUUID()}`, this.limits.maxWaiting);
    if (!placed.ok) return placed;
    // Taken at once, or written as waiting at once, so two connections
    // arriving together are never both sent to one meeting.
    if (placed.pairs) await this.ctx.storage.delete(`m:${placed.meeting}`);
    else await this.keep(placed.meeting, { role, joinedAt: Date.now() });
    return { ok: true, meeting: placed.meeting, pairs: placed.pairs };
  }

  /** The meeting has a connection waiting in it (also when one placed to pair found its partner gone). */
  async waiting(meeting: string, role: Role, joinedAt: number): Promise<void> {
    await this.keep(meeting, { role, joinedAt });
  }

  /**
   * Writes a waiting meeting, and makes sure the lobby wakes to let it go if
   * it is never told the meeting ended: without that, a key nobody uses again
   * would keep the record for good.
   */
  private async keep(meeting: string, entry: { role: Role; joinedAt: number }): Promise<void> {
    await this.ctx.storage.put(`m:${meeting}`, entry);
    const at = lobbyKeepsUntil(entry, this.limits) + 1;
    const set = await this.ctx.storage.getAlarm();
    if (set === null || set > at) await this.ctx.storage.setAlarm(at);
  }

  /** Lets go of meetings nobody can still be waiting in, and wakes again for the next one. */
  override async alarm(): Promise<void> {
    const left = [...(await this.entries()).values()].map((e) => lobbyKeepsUntil(e, this.limits) + 1);
    if (left.length > 0) await this.ctx.storage.setAlarm(Math.min(...left));
  }

  /** The meeting is paired, or ended: not one to offer. */
  async taken(meeting: string): Promise<void> {
    await this.ctx.storage.delete(`m:${meeting}`);
  }
}
