# Running

Where an action runs, for how long, and how often across a workspace's
devices. Decided 25 Nov 2026.

## A serverless function, run locally

An action is a small serverless function, in the sense of AWS Lambda or
a Cloudflare Worker, except that it runs where the workspace is: on a
desktop, on a phone, or on a [Lighthouse](../lighthouse/README.md). A
Lighthouse runs actions exactly as a device does, with no further
powers: being always on is the only difference.

## Timeouts belong to whoever runs it

Each run has a timeout, and a run past it is ended and fails as
`:timeout`, keeping the last kept value. That is what stops an action
that never finishes. Whether a program ends can't be known in advance,
so a stop is the only guard there is.

The spec sets no maximum. Each runner chooses its own: a phone or a
desktop picks a default that keeps it responsive, and a self-hosted
Lighthouse, or a host someone pays for, may allow far longer runs. That
choice, and its risk, belongs to the person, team or organisation that
runs the node, never to Workspace or a service Workspace operates.

## So does what it may hold

A run can also stop a device by what it makes rather than how long it
takes: a list of a hundred million numbers is quick to ask for and
gigabytes to hold, and a phone's system ends the app holding it before
any timeout comes. So each runner also caps what a run may hold, and a
run past the cap fails as `:limit`, keeping the last kept value, like a
timeout. Decided 28 Nov 2026, after an action did exactly this on an
iPhone.

- **Size is counted in bytes,** as the value will take in memory, never
  as a count of items. A count can be far under a byte cap and the value
  far over it.
- **It's checked before the value is made,** from what's asked for (a
  range's length, a string's length, the lists being joined), so a
  value too large is never built, even for a moment.
- **Every way of making a value is counted:** `range`, `str`,
  `concat`, `map` and the rest, a fetch's response (see
  [Fetching](./http.md)) and a file read. Nesting is capped too, so a
  value can always be printed and written back.
- **A run is capped as a whole too,** by what it holds at once, so many
  values each under the cap can't add up past it. A value is counted once
  however many names it has, and given back when nothing names it any
  more: a long run that lets go of what it makes isn't stopped by this.
- **Functions and names nest only so far,** since letting go of a long
  chain of them, each inside the last, can end a thread's stack.
- **Going through a large value counts as time,** so the timeout ends a
  run inside one long step, not only between steps.

As with a timeout, the spec sets no number: each runner chooses one
that keeps it responsive. A document can come from anyone in a
workspace, so a runner that gets this wrong can be made to close for
everyone who opens it.

## One run per window

A workspace's devices don't each run the same action for the same
moment. Before it runs an action, a device reads the latest run record
for it (the `kept` marker for an action in a document, the run record
in the workspace's log for a workspace's action), and doesn't run it
when a run already landed within its window:

| Trigger | The window |
| --- | --- |
| `:fresh` given | That long since the last run |
| `[:at …]` | That moment: once it has run, never again |
| `[:cron …]` | The slot: the run for 09:00 covers 09:00 until the next slot |
| `[:cron … :tz :local]` | The slot, for each member |
| `:open`, `:tap`, `[:edit …]`, `[:change …]` | No window: each one is its own run, on the device where it happened |

This holds for every runner, Lighthouses included.

Two devices can still start the same run before either sees the
other's record. Both results are ordinary edits. The one later in the
log's order stands, and the other is history. At most once per window is
the aim, not a promise, without a node that's always on.

## When a run happens

| Who's online | What's promised |
| --- | --- |
| Only members' devices | **Just in time:** a scheduled run happens when a device is online and the workspace is open. The app says when it can't confirm the timing |
| A Lighthouse, self-hosted or from any provider | On time, within that node's own limits, to the millisecond if it allows |

The app never blocks a schedule it can't guarantee. It says what will
happen.

Up: [Workspace actions](./README.md) · [All docs](../README.md)
