# Values that can be erased

A workspace's log is append-only, and every device keeps all of it. That is
what lets members work apart and agree afterwards, and it means that whatever
is written into the log stays there. So something a person may ask to have
erased isn't written there. **The log keeps the fact, and a separate store
keeps the value**: an entry says that a row got a new value, on whose device,
and where the value is. Erasing the value clears it from the store on every
device. The entry stays, pointing at nothing.

**Status (30 Dec 2026):** the store, the editors' key and the calls below are
built, in `packages/p2p-runtime` (`values-store.ts`) and `packages/workspace`
(`values.ts`, `editors.ts`). Tables use them, with the answers to their forms
and their attachments ([What uses them](#what-uses-them)). Documents don't.

## Values and references

Each writer has a **values log**, a Hypercore of its own, named in its `writer`
record beside its blob log (the creator's is in the manifest's `logs`). The
logs are in a second Corestore, in a `values` folder inside the working
store's.

A writer's logs belong to one working store. A device that joins a workspace
again in a new folder has nothing it wrote before, so it starts new ones: a
second first block in a log others already have part of is a conflict, after
which nobody can take either. (`store-name`, beside the store, is what its new
logs are named from.)

A **reference** is `{log, first, count}`: the values log, the value's first
block and how many it has. It says nothing of the value and carries no digest
of it, because it stays in the log for good and a short answer can be guessed
from its hash.

A value is at most 1 MiB. As blocks it is:

```
[0xb2][header length][header JSON][sealed: content length, content, padding]
```

cut into pieces, each sealed again under the workspace's `K0`. The header names
the content key by its id, or, for a value sealed to people rather than under a
key, holds a key made for it boxed to each of them. Sealing is `seal`, as
everywhere (XSalsa20-Poly1305, a random nonce each time).

- **No block is 4,096 bytes or more.** RocksDB keeps a larger value in a file
  of its own, which compaction doesn't clean: a cleared block of 4,096 was still
  on the disk after the whole database had been compacted.
- **Sizes are padded** to 512, 1,024, 2,048 or 4,095 bytes, and past that to
  whole blocks, in steps of an eighth of a power of two. Hypercore keeps each
  block's size and hash after it is cleared. The size then says little, and the
  hash is of bytes sealed with a nonce that goes with them, so nobody can test
  a guess against it.
- **One value for each thing that may be erased by itself.** Many small things
  written at once, as an import's rows are, go in packs of about 60 KB
  (`PACK_BYTES`). Erasing one of a pack then means writing the pack again
  without it.

Why packs: a table of 100,000 rows (31 MB), on one Mac with Node 26, two runs
or more of each. The device was not a phone, and the peers were in one process.

| | In a blob, as one piece | Packs of about 60 KB | One value a row |
|---|---|---|---|
| Open and parse every row | 0.30 to 0.34 s | 0.28 to 0.31 s | about 1.1 s |
| The store on disk | 32 MB | 36 MB | 115 MB |
| Files in the folder | about 480 | about 530 | 100,000 |
| Write the folder's files | not measured | 0.6 to 0.7 s | about 30 s |
| Erase one value | | 64 to 77 ms | about 170 ms |

(The last column is from the store alone, before the calls below were built on
it.)

## What an entry says of values

Three keys in a block's open header
([Content keys](../permissions/roles-and-sharing.md#content-keys)), which every
member reads whatever it can open:

| Key | Says |
|---|---|
| `values` | The values this entry brings |
| `clears` | Values that are erased, with whatever they were sealed again as |
| `replaces` | Values sealed again under another key: `{from, to}`, one for one |
| `moved` | Tables and folders this entry moves, `[{from, to}]`: their values are on the new path from then on, so whoever edits there can end them |

The first three are lists of runs, `{log, first, counts}`, for values one after another in
a log, so five hundred take under 3 KB. A header is at most 16 KiB, and an entry
that would need more is refused as it is written. From these alone every device knows which values are wanted, which are
gone, and whether everything wanted is here.

- **Only a values log's own device brings anything from it.** An entry from
  anyone else that names it counts for nothing, or a member could bring
  another's value on a path of their own and end it there.
- **What a form asks, and a member's answer to it,** are brought by their
  `form` and `form-entry` records in the system view instead
  ([Forms](../permissions/roles-and-sharing.md#forms)), on the form's path:
  whoever sends an answer may be a viewer, who writes no entry. What a form
  asks is over, with no entry to end it, once the form is published again or
  taken back; that and every answer sent are over once the table is erased
  whole.
- **An entry ends a value only if it names every path the value was brought
  on.** `apply` has already refused an entry whose writer can't edit every path
  it names.
- **A replacement must be brought by the entry that names it.** Where two
  devices seal one value again at once, the first in the log's order counts,
  and the other's reference reads as that one.
- **Erasing takes the whole family**: the value, what it was sealed again as,
  and anything sealed again later by a device that hadn't heard.

## Erasing on a device

When the log says a value is over, a device, in this order:

1. stops asking for it, so an open request can't bring it back;
2. notes in the store what it is about to clear;
3. clears the blocks;
4. compacts that log's own range of the store. Until then the bytes are still
   in RocksDB's files. Hypercore's `compact()` gives RocksDB the same key as
   the start and the end of the range, so it compacts nothing;
5. deletes the value's files in the folder;
6. takes the note away.

Stopped anywhere in that, it carries on when it next opens. A block that was
already on its way when it was cleared is cleared again as it arrives. A folder
that can't be written to keeps the note, and is tried again at the next open.

It acts on the entry as soon as it has it, and doesn't wait for the log's order
to be final: only the creator's device settles that, and it may be away.

A value **sealed again** is different in one way: a device clears the old one
once it has the new one. Otherwise the only copy could be lost with the one
device that sealed it. From the moment the entry is read, the old one is no
longer asked for, and its reference reads as the new one. A device that has
only the old one goes on reading that until the new one comes: what it held
doesn't vanish from a table for as long as it is on its way. (`readValues`
says so of it: `old`. Whoever sealed it again has seen to it, so nobody else
does.)

A value that was put and never named by an entry (the process stopped between
the two) is known to no one else, so nobody could ever erase it. A writer's
device clears its own such values the next time it opens.

## On a connection

The logs first, then what they say to clear, then the values.

Over an admitted connection each side opens a channel, `workspace/values@1`,
and says how far its base has got (the heads it has taken in). The other lends
its values, by attaching its values logs to the connection, once its own base
includes those heads and it has cleared everything the log then says to.
Neither waits for the other to be ready.

So a device that was away while something was erased erases it before it shares
anything, and a newcomer who has the log is never given an erased value, even
if it asks. Blocks are only ever asked for by reference: asking a peer for a
cleared block never finishes, so nothing asks for "the whole log", and no read
waits for a value.

**Caught up** (`syncOnce`) means the logs are here and every value they want is
too. `status().missingValues` says how many aren't.

## In the folder: `.workspace/values/`

```
values/
└── v1/
    └── <log-key-hex>/
        ├── head-00000139      ← one each time the log is seen to have grown
        ├── head-00000204
        ├── 00000000-16        ← one for each value: its first block, and how many
        └── 00000016-1
```

Each file is messages of Hypercore's replication protocol (`wire.data`), each
with its length ahead of it. The files in [`store/`](./workspace-format.md#store)
prove each other in order, so none can be taken out. These don't: a `head-` file
is the signed growth of the log from the one before it, and a value's file
proves its blocks up to a length some `head-` file has. So the heads are kept,
and read first, in order; a value's file can be read in any order, or deleted,
and the rest still verify.

Files are written whole and renamed into place. A value's is written only once
an entry has named it, and deleted when it is erased. A sync service may bring
an older copy back: a file for a value the log says is over is deleted, not
read.

## The calls

In the SDK (`Workspace`) and, by the same names, on the apps' remote
(`wsValues` and the `values` event over IPC):

| Call | Does |
|---|---|
| `putValues(contents, {path, for})` | Seals and keeps each, and returns its reference. `for`: `readers` of the path (the default), its `editors`, `{group}`, or `{to: [did]}` |
| `write(entry, {paths, values, clears, replaces, moved, editors})` | Appends the entry that brings them, and says the rest in one go. `editors` seals the entry itself to the path's editors |
| `readValues(refs)` | How each stands: `here` with its bytes and whom it is `for`, `waiting`, `locked` (no key for it), `erased`, or `damaged` |
| `clearValues(refs)` | Erases them everywhere |
| `sealValuesAgain(refs, {for, path, entry})` | Seals them again for others and ends the old ones, in one entry. The old references read as the new |
| `onValues(cb)` | `arrived` and `gone`, as references. Whoever holds a value that has gone lets go of it |

Whoever edits a path can end its values, since sealing one again is part of
ordinary editing. Erasing something for good is more than that, and has a
record of its own.

## Erasing for good

Ending a value says nothing of why, and takes only the values it names. What
is **erased** from a table is over whoever wrote it and whenever it turns up: an
edit made at the same moment by someone who hadn't heard, a second copy of the
same answer, a device that was away. So the decision is a record in the system
view, `erase`, and every device carries it out from there.

| In the record | |
|---|---|
| `path` | The table |
| `reason` | `chosen`, `expired` (an answer past its last day) or `asked` (by whoever sent it) |
| `at` | The day, and no closer |
| `sealed` | What: each thing's own id, its table, its row's id, and the field's id for one field. Sealed under the key the table is read with, so the rest of the workspace learns that something was erased there, and no more |
| `whole` | Instead of that, the whole table |
| `waits` | A request that has to be approved. It erases nothing |
| `everywhere` | Set as the log takes it: whoever wrote it may erase in every table of the workspace, so it holds wherever the same row is, as in a copy kept after a conflict |

The application names the table by a digest of its name, as it does in its
entries: whoever has the table tells which it is, and the name itself, which is
somebody's words, is in values.

It holds nothing of what was erased: not what it was, how long, or which fields
were filled in.

A table made of another, because edits to that couldn't be saved in it, says so
in the application's entry that makes it: `copyOf`, with the `path` of the other
and how many tables at that path had been erased whole `after` which it was
made. It held all that the other did, so when the other is erased whole it goes
too: whoever edits it ends its values and deletes it with `whole` and `with`,
the other's path, and every device removes it for good, as it does the table
itself. That counts only for a table whose own entry has said it is a copy of
that one; otherwise it is a delete like any other.

**Who may**, by the log, the same on every device:

| Who | What |
|---|---|
| Whoever manages the path | Anything (`chosen`) |
| Whoever edits the table | An answer past its last day, or one whose sender asks for it |
| A member who sent an answer by name | That answer |
| A viewer, a guest | Nothing else |

`apply` checks the rank. It runs on devices that can't open what is sealed, so
two things are checked by those that can, alike on each. A sender's request
travels in the record, signed with the key the answer's id was made from
([Forms](../permissions/roles-and-sharing.md#forms)), or by the device that sent
it. And the last day is the answer's own, kept since it came: a device also
looks at its own clock before it destroys anything for being past it.

Every reading of the record asks whether what it names may be erased for now
(`isKeptBack`). Nothing holds an answer yet, so the answer is always that it may.
A device asks the same (`keptBack`) before it erases an answer whose time is up:
one that is held waits.

**When an answer's time is up.** Any device whose person edits the table erases
it, by itself, and no person has to remember. A device's clock can be wrong, and
what is erased can't be brought back, so two have to agree: the device's own, and
the date on something another device has written to the log since the answer's last
day. Where only the device's own says so, as for somebody alone with one device,
it asks whoever is there, naming the date it goes by. One whose clock is behind
does nothing: another device will. Two that act at once do no harm.

**An answer's last day** is fixed as it comes, by whoever takes it in. Giving it
a sooner one afterwards is erasing it, only later, and keeping it longer undoes
what its sender was promised, so both are for whoever manages the table. An
`answer-days` record says which answers, and the day, sealed as an erasure is;
`apply` checks the rank. Every device reads a change of an answer's last day in
the table's own entries as nothing, unless a record says the same: one made by
hand by somebody who only edits has no effect.

The application keeps an answer longer only where its sender was told that it
might be; the record of that is with the answer. A device that hadn't heard may
have erased it first, and that stands.

**Carrying it out.** The record goes into the log together with the entry that
ends the values, in one append. Each device then takes what it names out of its
own files, notes, indexes and previews, and says so in an `erase-done` record
once nothing is left. `eraseDone` refuses while a value the log says is over is
still in the store, or in a folder that can't be written to. Whoever edits the
table also ends whatever turns up later. It is acted on as soon as it is here,
as clearing is; one that drops out of the log afterwards, its writer having been
removed meanwhile, may have been carried out by then.

| Call | Does |
|---|---|
| `mayErase(path, reason)` | Whether this device's member may erase anything there, or, with another reason than `chosen`, an answer |
| `keptBack(path, rows)` | Which of these may not be erased for now |
| `erase({path, reason, what, whole, waits, request}, entry)` | Writes the record, with the entry that ends the values |
| `erasures(stamp)` | Every erasure this device can read, whether it stands, and whether this device has carried it out |
| `eraseDone(names)` | Says that it has |
| `setAnswerDays(path, days)` | Gives answers another last day. For whoever may erase there by choice |
| `eraseSent(path, entry)` | Erases an answer this device's member sent |
| `sentValues(entries)`, `sentBy(member)` | Where answers members sent are, and which a member sent by name: this device's own, with nobody named |
| `lastFromOthers(n)` | The last entries other devices wrote: what day it is by somebody else's clock |
| `askToErase(seed, workspace, entry)` | A sender's signed request |

## What uses them

A `.table` writes nothing it holds into the log. Its entries are the
application's (Workspace's `packages/core`, `tableValues.ts` and
`tableFiles.ts`); in outline:

| In the log | In values |
|---|---|
| That a cell, a page, a row or a held answer changed, by the row's id and a digest of the name of the table it is in, with the name of the change and those it had seen | What it changed to, and which field: one value each, so an answer is one for each question |
| How many changes are packed | An import, a paste, and every change to fields and views, many to a value |
| That a form is published, to whom, when it closes, and whether it takes one answer each | What it is called, what it asks, and who is asking |
| That there is an attachment | What it is called, in one value, and its content in the next |
| Of an answer: its id, its form, the day it came, its last day, and which version of the form's information its sender saw | What was answered |

- **A held answer** is sealed to the editors, in an entry sealed to them too.
  Added as a row, its values are sealed again for everyone who reads the table.
- **A deleted row** is sealed to the editors again, and an attachment only it
  pointed at. One row of a pack moves to a piece of its own. It is everyone's
  again when it is put back. Which it should be follows from what the table is
  now, so whatever a device left half done is put right by the next one to look.
- **What can't be read is left out whole**, and said: a row is never shown with
  an empty cell for a value that hasn't come. A device that has something in its
  own files that the log's copy still waits for leaves its files as they are.
- **A table moved to where someone reads who couldn't read it before** is given
  to them again, whole, in entries that say how many they stand for. Whoever has
  those passes the new ones over.

Still in the log: the table's path, with an empty document at its manifest's by
which a device lists it before it has its files; digests of the names of its
tables, the ids of its rows, fields, views and forms, and who changed what when.
A digest says nothing by itself, and somebody who guesses the name can tell
that they have. The path is the one thing in the log that somebody typed, and
stays there: the application says so where a table is named, and where it is
erased.

## What erasing doesn't reach

- A device that never opens the workspace again keeps its copy, and so does
  someone who was removed.
- Copies made outside the workspace: exports, backups, screenshots.
- A copy somebody had already moved to a device's Trash. It is theirs to empty: an app doesn't search the Trash, or empty it. An erasure itself never puts anything there.
- What the log keeps: that there was a value, on which paths, from which
  device, about when, and its padded size.
- The storage chip. The bytes are gone from the files; what the flash memory
  underneath holds isn't ours to scrub.

Up: [Format](./README.md)
