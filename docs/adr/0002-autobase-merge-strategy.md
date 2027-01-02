# ADR 0002 — Multi-writer merge: per-format LWW over Autobase

**Status:** Accepted (design; implementation tracked in [#11](https://github.com/workspace-sh/workspace-protocol/issues/11) / [#12](https://github.com/workspace-sh/workspace-protocol/issues/12)) · **Date:** 2026-06 · **JSON Canvas decided in full:** 2 January 2027 ([below](#json-canvas-card-by-card))

## Context

A workspace is edited by multiple peers, often offline, then synced.
We need deterministic convergence: every replica that has seen the same
ops must compute the same state, with no coordinator.

**Autobase already solves the harder half.** It gives a causal
linearisation of multi-writer operations — by the time the `apply`
function sees an op, ordering is settled. So the merge question is
narrower than "how do we merge": two writers editing *different*
entities never conflict, and two writers editing the *same* entity in
causal order never conflict. The only open case is **concurrent
conflicting ops on the same entity** after linearisation.

## Decision

1. **Per-entity Last-Writer-Wins, where "entity" is format-defined.**
   A single global strategy is wrong because "the same logical thing"
   differs per format:

   | Format | Entity (LWW unit) | Notes |
   |---|---|---|
   | Markdown | **block** (heading/paragraph) | Concurrent edits to *different* blocks both survive; only same-block collisions lose. Whole-file LWW would silently drop a writer's edits — unacceptable for the primary format. |
   | `.table` | **row** (by primary key), per-**column** | Matches how users think about rows; column-level merge (different columns of the same row both apply) is a cheap upgrade since column writes are discrete ops. |
   | JSON Canvas | **node, per-property** (`x`/`y`/`text`/…) | Concurrent moves of different nodes never conflict by construction; canvas ops are naturally property-granular. Two texts in one node are both kept: [the rule](#json-canvas-card-by-card). |
   | Binary asset | **file**, losers kept as conflict copies | Whole-file LWW, but keep the losing version (Dropbox `conflicted copy` convention) rather than discarding. |

2. **Deterministic tie-break: timestamp, then writer public key.**
   Identical timestamps resolve by writer pubkey. The tie-break must be
   a pure function of the ops so every replica converges with no
   coordination.

3. **Structure the merge layer as per-format hooks over Autobase's
   `apply`** — a dispatch table from format → merge function, not a
   monolith. *This is the load-bearing decision.* It makes the LWW
   choice reversible per format: a text CRDT can be slotted in for
   markdown later without touching `.table` or canvas merging.

4. **Defer the text CRDT.** A full CRDT (Yjs/Automerge) loses no edits
   but imports a second source-of-truth data structure and its
   machinery. Hold off until real concurrent-edit telemetry justifies
   it; per-block LWW plus conflict surfacing may be all that's ever
   needed for mostly-sequential, few-device editing.

## JSON Canvas, card by card

Decided 2 January 2027. Until then a canvas changed on two devices at once was
kept as two files. Nothing was lost, and somebody had to put the board back
together by hand: two people adding five cards each at the same moment could
leave five files.

Three versions are compared: the one both edits began from, and the two edits,
the **earlier** and the **later** by the log's order. Nobody is asked anything.

1. **Different cards, or different things about one card:** both are kept. One
   person can move a card while another writes in it.
2. **A card moved by both:** the later place. Left and top are one thing, and
   so are width and height, or the card could land where neither put it.
3. **Text changed by both:** if they say the same, that's it. If not, the later
   text stays in the card, and the earlier goes in a card of its own just
   below, past any card that's there. If somebody who hadn't seen it puts a card
   in that place, it goes below that too, so neither hides the other. The same
   for a file or a link. Texts aren't mixed word by word.
4. **Someone who goes on writing has one card,** not one for each save. What
   they save next goes wherever their words are: in the first card, or in the
   one below it.
5. **Deleted in one and changed in the other, if only moved:** the card stays,
   with the change and its lines. Deleting it again is one press; getting it
   back may be impossible. Left alone in the other, it goes.
6. **Lines:** each is its own thing. One drawn to a card the other person
   deleted brings the card back. One drawn to the card that has the earlier
   edit's words (3) goes where those words are, or else to the card both wrote
   in. A card that goes takes its lines along, and no line is left without an
   end. One moved to another card by both ends at the
   later. Two labels are both kept, in the one label.
7. **Order, back to front:** the later edit's where it changed it, else the
   earlier's. New cards go after the card they followed, and where both added
   in one place, the earlier edit's come first.
8. **What an action keeps:** the later run's value, with no second card. A
   person's words are never given up for one.
9. **Where it can't be done,** both files are kept whole, as before: one of the
   three isn't a canvas, the version both began from can't be had, or both
   changed a part of the file that has no place for two (the same action's
   source).

### The same file on every device

Each device merges for itself as it reads the log. So the result has to be the
same to the byte, and it depends on nothing but the three texts and the log's
order: no clock, no device, no random id. A card made for the earlier text has
the first card's id, `-`, and eight hexadecimal digits made from that text as it
was then.

**A device without this rule shows another file for the same log:** the later
whole version, with the other beside it. So every device needs it before
anyone relies on it.

### A save says what its merge was made of

An edit names the version it was made to, by a hash of its text (`prev`). That
version is how both edits' common start is found.

It isn't always in the log. Devices hear each other's edits in different orders
until the log settles on one, and each has merged them in the order it had. An
edit made in that moment was made to a merge the settled log never gives. In
tests with two engines that left up to four saves in some runs without a start,
and each of those left two files.

So a save made to a merge also lists the versions that was made of (`prevOf`):

- only on a canvas, and only when what it was made to is a merge;
- each by the same kind of hash as `prev`, and nothing else: it names texts the
  log already has;
- flattened, in the order they were merged: never a merge of merges;
- 256 at most, about 5 kB. The list begins again each time somebody saves over
  all they have been shown, so only edits that go on crossing add to it. A
  merge of more is named by `prev` alone. If the settled log doesn't give that
  merge, rule 9 applies.

Any device can then make that merge again, and checks it against `prev`. What
the writer hadn't seen goes in after. An entry that arrives late changes nothing
in the end: the log is read again from its place, and comes to the same file.

### A file made by another rule

A device's file is what its own rule made of the log. A build without this
rule, or a later one that places a card differently, finds a file that isn't
what it would make. That isn't somebody's edit, and mustn't go into the log as
one: an older version would take the other person's cards off the board for
everyone.

So a device notes what it last wrote to each file from the log, and for a merge
the versions it was made of. As it opens a workspace:

- a file that still says just that, or what one of those versions does, is only
  behind, and gets what the log gives now;
- unless the log no longer has all of it, as after a power cut. Then the file may
  be the only copy, and is taken in;
- any other text is an edit, made to what the device had.

An undo or an earlier version put back in the app is an edit, and wins. So is one
made in another app while this one is open. With it closed, putting back one
person's version from just before a merge can't be told from what a build without
the rule leaves. It's taken as behind, and the version stays in History.

A change to the rule also changes what a listed merge (`prevOf`) comes to, so it
no longer matches its `prev`, and saves made to merges before the change can
leave two files by rule 9. Whoever changes the rule has to settle that with it.

### Somebody it's shared with later

A file shared with someone after it was made is sealed under a new key from
then on, and they can't open what was written before. So a save made to an
older version has no start they can find.

- **They have the newest save they can open,** and the other version in a second
  file beside it where neither holds the other. The second file goes by itself,
  once a save they can open has both in it. They have the same file as everyone
  from then on.
- **A listed version they can't open counts as already in the file,** not as
  missing: whatever can't be opened was written before anything that can.
- **For everyone else nothing changes.** What the newcomer writes is merged as
  made to what they had in front of them, which can be less than everything.
  What they never had isn't taken for deleted.

Each device still comes to one answer for the entries it can open, so two
newcomers with the same key have the same files.

**Not done instead:** trying other orders until one fits. It needed no list, but
guessing in the one part that has to be identical everywhere is a risk for good,
and it could still fail.

## Consequences

- Same-block (markdown) / same-column (`.table`) concurrent edits can
  lose one side's change — surfaced to the user, not silently dropped
  where feasible (binary keeps conflict copies). On a canvas only a
  card's place, size or colour can, never what somebody wrote.
- The per-format hook table is the extension point; adding a format =
  adding a merge function, not touching the others.
- The op vocabulary that the canvas/table layers emit becomes the
  granularity the merge hooks operate on — so those op designs and this
  ADR constrain each other (cf. jsoncanvas explicit-operation work).

## Lighthouses do not change merge semantics

An always-on peer (a Lighthouse) makes causal ordering observable
*sooner* — a device syncing through one sees others' ops earlier, so
fewer edits are concurrent in the first place. But it does not change
merge *semantics*, and the strategy must not assume any always-on peer
exists: two laptops that sync directly after a week offline must
converge to the same result as if a Lighthouse had been present
throughout.

## Revisit triggers

- Concurrent same-entity edits turn out common in telemetry → promote
  markdown from per-block LWW to a text CRDT (the hook makes this local).
- A format needs richer merge than LWW (e.g. ordered lists with move
  semantics) → add a bespoke hook for it.

---

Up: [Decisions](./README.md) · [All docs](../README.md)
