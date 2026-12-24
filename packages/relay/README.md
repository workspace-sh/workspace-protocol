# @workspace.sh/relay

> **Pre-alpha. Do not use this.** It runs only as a test deployment, has
> not been reviewed, and its wire protocol will change without notice. It is published so the work
> is visible, not so anyone can rely on it.

A blind relay for devices that cannot reach each other directly: a phone on
a mobile network and a desktop behind a home router, say. Both devices open
a WebSocket to the relay with the same meeting key. The relay pairs them and
passes bytes between them without reading them.

The same core runs in two places:

| Where | Adapter | Notes |
|---|---|---|
| Cloudflare Workers | `src/cloudflare.ts` | One Durable Object per meeting, with the hibernation API, so a waiting meeting costs nothing, and one lobby object per served key that only places connections. SQLite-backed objects, which the free plan allows. |
| Any machine (VPS, home server) | `src/node.ts`, run with `npm start` | A plain Node process. Put TLS in front of it (Caddy, nginx) for `wss://`. |

One test suite (`tests/suite.ts`) runs against both: the plain process
directly, and the Cloudflare adapter in wrangler's local runtime, which needs
no Cloudflare account.

## Protocol, version 1

1. A device opens `wss://<relay>/v1/pair/<key>`, where `<key>` is 64
   lowercase hex characters (32 bytes) that both devices derived for this
   meeting.
2. A third connection to a meeting that already has two is accepted and
   closed at once with 4005, as a browser cannot read the status of a
   refused upgrade.
3. When the second device arrives, the relay sends the text frame `paired`
   to both. Devices send nothing before it.
4. After that, every binary frame one device sends reaches the other
   unchanged and in order. Text frames from devices are refused, except
   `ping` (step 7).
5. When either device leaves, the relay closes the other. The key can then
   be used again.
6. **Serving.** Devices that stand ready for a visitor open
   `/v1/serve/<key>`; a visitor opens `/v1/reach/<key>`. Up to `RELAY_MAX_WAITING`
   (16 by default) may serve one key at once. Each visitor is paired with the device that has served
   longest, and a visitor who arrives first waits for the first to serve.
   Two serving devices never meet each other, nor two visitors. Each pair is
   a meeting of its own, as above, with its own limits. A `pair` connection
   never meets one serving or reaching the same key.
7. **Heartbeat.** At any time a device may send the text frame `ping`; the
   relay answers `pong` and passes nothing on. A device that has sent one is
   taken to send one every 20 s. Once it has been silent for 45 s it is
   closed with 4004. A device that never pings is held to the other limits
   only. A serving device that keeps its heartbeat may wait for a visitor up
   to `RELAY_SERVE_WAIT_MS`.

8. **Turning a hosted meeting off.** Its host opens `/v1/off/<key>` with the
   same query as when hosting (`pub`, `ts`, `sig`), signed under
   `workspace relay host off\0`. The relay closes it with 4007 once done, and
   from then on closes every `host` and `visit` of that key with 4007. There is
   no turning it on again. Cloudflare keeps this in the meeting's lobby; the
   plain process keeps it in `RELAY_OFF_FILE` (default `relay-off.keys`).

Close codes: 4000 the other device left; 4001 a protocol error (data before
`paired`, or a text frame); 4002 no second device arrived in time; 4003 a
limit was reached; 4004 a device that sends heartbeats went silent; 4005
the meeting is full, or as many as `RELAY_MAX_WAITING` (16 by default) already serve the key;
4006 too many connections from one address (Cloudflare only, below); 4007 a
hosted meeting its host has turned off.

Limits, set by environment variable (Cloudflare: `[vars]` or `--var`):

| Variable | Default |
|---|---|
| `RELAY_WAIT_MS` | 60000 (one minute) |
| `RELAY_SERVE_WAIT_MS` | 1800000 (30 minutes: a device serving a key, while it keeps its heartbeat) |
| `RELAY_MAX_WAITING` | 16 (devices waiting to serve one key at once, and as many to reach it) |
| `RELAY_MAX_FRAME_BYTES` | 1 MiB |
| `RELAY_MAX_MEETING_BYTES` | 512 MiB |
| `RELAY_MAX_MEETING_MS` | 2 hours |
| `RELAY_SILENCE_MS` | 45000 (a device that sends heartbeats and goes this long without one is closed) |

Each frame counts as at least 64 bytes against the meeting's limit, so a
flood of empty frames ends a meeting like any other traffic.

The plain process (`startRelayServer` in `src/node.ts`) also takes
`maxMeetings` (default 10,000; more are refused with 503) and `maxPerAddress`
(128 connections from one address at once; more are refused with 429), and
pauses a sender while the other device's queue is over 4 MiB. Behind a
reverse proxy, `addressHeader` names the header that carries the client's
address; set it only if the proxy overwrites that header. `npm start` reads it
from `RELAY_ADDRESS_HEADER`; the other two are options to `startRelayServer`
only, so it runs with their defaults.

Form links turned off are kept in `RELAY_OFF_FILE`
(`relay-off.keys`).

On Cloudflare, one address may open 300 connections a minute (the `ADDRESSES`
rate limit in `wrangler.toml`; IPv6 is counted by its /64). Many people can be
behind one address, such as a room on one Wi-Fi or a phone network's customers,
and each needs at least two connections to open and answer a form, so the limit
leaves room for about 50 of them at once, trying again included. Over it, the
connection is closed with 4006 before it reaches a Durable Object, so one
client stuck in a loop uses the day's Durable Object requests more slowly. It
can still use up a free plan's 100,000 if it keeps on for hours. One address may also
turn off 10 hosted meetings a minute (`OFFS`). Cloudflare keeps both counts,
under the address (or its /64), separately in each of its locations. The limits
are approximate, and its documentation doesn't say when a count is deleted. The
relay itself stores nothing of the address. `RELAY_ADDRESS_CAP=off` turns both
off. They slow one address down; they don't stop many addresses acting together.

## What the relay can and cannot see

The relay is meant to be safe to run by anyone, including people a device
does not trust. That holds only if devices do their part:

- **Devices must encrypt end to end inside the relayed stream** (Hyperswarm's
  Noise secret stream) and check the other device's key. The relay passes
  bytes; it does not authenticate anyone.
- **The relay sees metadata:** both devices' IP addresses, when they meet,
  how long for and how many bytes, with whatever headers the client sends (a
  browser's user agent). Its host (Cloudflare, or a VPS provider) can see the
  same.
- **The meeting key is not a secret worth protecting, and should not be
  stable.** Whoever knows it can take a place in the meeting before the real
  device and so block it, though not read it. A key reused across meetings
  lets the relay link them. Two devices derive theirs from both their keys, and
  it changes every hour. A share or form link's key stays the same for as long
  as the link does, so the relay can tell which connections belong to one link,
  though not what the link opens.
- **The relay stores nothing it relays.** The Cloudflare adapter keeps
  per-connection counters in memory and in the socket attachment. For a served
  key, its Durable Objects store which meetings are waiting, each one's role
  and since when, and, while a meeting lasts, the key it is under. The waiting
  entry goes when the meeting pairs or ends, and in any case soon after the
  wait limit; the meeting's own goes when it ends. That a hosted meeting was
  turned off is kept for good. None of these holds an address.
- **Deleted entries may be recoverable for 30 days.** Cloudflare can restore a
  SQLite-backed Durable Object to any point in the
  [past 30 days](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api),
  so an entry the relay has deleted should not be taken as gone before then.
- **The Cloudflare adapter writes no logs.** `wrangler.toml` turns Workers Logs
  off (`[observability]`). A deployment with them on would record each request's
  address and headers, and its URL, which has the meeting key in it; Cloudflare
  keeps those [up to 7 days](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#limits).
  Cloudflare's own metrics and its processing of the traffic are apart from this
  setting.
- **The plain process** holds addresses in memory only, to count connections,
  and writes one line when it starts. A reverse proxy in front of it may keep
  logs of its own.
- **What the Cloudflare adapter counts.** Sums for each day, kept 31 days, and
  since it began: connections by how they ended, how many met, how long, and
  how many bytes. While a connection is open it also has an entry under a
  random name, saying only what it is for (a device pairing, a device serving
  a key, or a visitor) and whether it met the other side. The entry goes when
  the connection closes. No key, address or device is in any of these.

## Known gaps

- Anyone can open meetings. Only hosting a meeting and turning it off need
  proof (`/v1/host`, `/v1/off`); nothing else is authenticated, and there is no
  Origin check, so a public deployment can be used as a general-purpose pipe.
  On Cloudflare each address is capped (above), but many addresses together can
  still drive its cost up; on the free plan that stops the service rather than
  adding to the bill.
- The Cloudflare adapter has no backpressure: a fast sender towards a slow
  device queues in the Durable Object's memory until the object is reset.
- Local workerd delivers a server's close frame at once but closes the TCP
  connection about ten seconds later, so the suite waits up to 15 s for a
  close there. Deployed on Cloudflare (17 Nov 2026), the other device saw
  its close 41 ms after the first device left.

## Running

```sh
npm install                 # from the repository root
npm test -w @workspace.sh/relay
npm start -w @workspace.sh/relay           # plain process on 127.0.0.1:8787
npm run dev:cloudflare -w @workspace.sh/relay   # Cloudflare adapter, locally
```
