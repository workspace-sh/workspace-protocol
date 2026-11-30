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
| `[:change …]` | `:fresh`, or a minute when none is given; never less than ten seconds |
| `:open`, `:tap`, `[:edit …]` | No window: each one is its own run, on the device where it happened |

This holds for every runner, Lighthouses included.

Two devices can still start the same run before either sees the
other's record. Both results are ordinary edits. The one later in the
log's order stands, and the other is history. At most once per window is
the aim, not a promise, without a node that's always on.

## Changes

A run on a change can write a file that another action watches, and its
run a file the first one watches. Left alone they'd run without end, and
in a workspace every run would reach every member. Decided 30 Nov 2026,
before any app runs them for anyone else:

- **A run's own write raises nothing in its own document:** neither
  `[:change …]` nor `[:edit …]`, directly or by way of another action
  there.
- **A run on a change waits.** For its `:fresh`, or a minute when none
  is given, and never less than ten seconds. The time in the marker holds
  it on every device; each device also keeps its own, since a run that
  failed writes no time, and a document can say any. A time more than a
  minute ahead is no record of a run.
- **A change that comes meanwhile isn't lost.** The runner runs the action
  once the wait is over.
- **A chain stops.** A runner knows which files its own runs wrote. A
  change its runs caused may lead to at most three, one after another,
  then nothing runs on it, and the values it would have made are marked
  as out of date, until a person
  changes the file or ten minutes pass. Several devices can each carry a
  chain on; the wait bounds that to one run a minute for each place.

## How much may be kept

What a run keeps is in the file, so in every member's copy of it and in
the workspace's log. Decided 30 Nov 2026; the sizes are a starting point.

- **One value: 64 KB,** as EDN, and as it's written: Markdown's escapes
  and JSON's can make it larger. What a run shows is held to the same.
  One past it fails as `:limit` and writes nothing. It's measured before
  it's printed.
- **A document's values together: 1 MB,** as written, their markers,
  inputs and templates counted. One that would pass it isn't written. A
  document already past it may only shrink. A `.table` has no such total:
  each of its cells has its own limit, and its rows are its own.
- **A runner writing a value back checks too,** so none is written by
  mistake.
- **A runner may lower a limit, never raise it.** On a phone, what a run
  may hold is 64 MB.
- **A document can't read itself,** by any path that leads to it, or each
  run would keep the last one's text as well as its own.
- **A file or a `.table` read is at most 5 MB** as text, a `.table`'s
  schemas and rows together. The runner checks before it reads, and the
  engine again.

A value can still grow from its own last one (`:last`), as far as its limit.

## When a run happens

| Who's online | What's promised |
| --- | --- |
| Only members' devices | **Just in time:** a scheduled run happens when a device is online and the workspace is open. The app says when it can't confirm the timing |
| A Lighthouse, self-hosted or from any provider | On time, within that node's own limits, to the millisecond if it allows |

The app never blocks a schedule it can't guarantee. It says what will
happen.

Up: [Workspace actions](./README.md) · [All docs](../README.md)
