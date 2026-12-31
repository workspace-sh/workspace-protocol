# Live share

A share link opens a folder, or some of its files, in a browser: the
Workspace web client. The files are read, and edited when the link allows
it, on a member's device, through a relay. Any member of the workspace that
is online serves every link on record, so a link outlives the device that
made it being offline. Nothing is copied onto a server; the browser keeps
what it has read, to show while no member is online.

Status: December 2026. View and edit, served by any member online
(workspace-protocol#159), with the guest told how many of the workspace's
devices are online (#160). [Forms](#forms) are a third access, for many
people on one link. Proposed below and not built yet: what the web page
says in each state.

## The parts

| Part | Where | What it does |
|---|---|---|
| Link | `@workspace.sh/workspace/share` (`link.ts`) | Everything a guest needs, in the URL fragment |
| Grant | `@workspace.sh/workspace/share` (`grant.ts`) | The sharing member's chain, then a UCAN delegation from it to the guest's key |
| Guest | `@workspace.sh/workspace/share/guest` | `connect(link)`: the files as a TableFs, the access, change and close events. Browser-safe |
| File service | `@workspace.sh/workspace/share` (`serve.ts`) | The sharing device's side of one guest connection |
| Tables | `@workspace.sh/workspace/share` (`tables.ts`) | What a link gives of a `.table` |
| Folder | `@workspace.sh/workspace/share/folder` | A folder on the sharing device as the share's files |
| Sharing application | `@workspace.sh/share` | Holds a device's shares open at a relay and serves them |
| Relay | `@workspace.sh/relay` | Unchanged: pairs two connections by meeting key |

## From the apps

An app shares a file of an open workspace through its P2P child
(`ipc/protocol.ts`): `wsShare` makes a link for one person and answers with
the value after `#share=`, and `wsShareRevoke` turns one off. The child holds
one sharing application per folder and identity, with the workspace's own
identity seed, at the first of its relays. A guest's save comes back to the
app as a `shareSave` event, which the app saves the way it saves any edit and
answers with `wsShareSaved`. Both the Node child (the Mac's) and the Bare
worklet (the iPhone's) run the sharing application (`ipc/share-host.ts`). The
Node child watches the folder, so guests hear of every change to a shared
file. iOS has no recursive watcher, so the iPhone app reports each change
itself with `wsShareChanged`: its own saves, and changes that arrive from the
workspace's other devices.

## The link

`<web client>#share=<value>`. The value is binary, written in z-base-32 as an
invite's seed is (workspace-protocol#197), and holds only what the guest
needs to reach the share:

- a version (2) and a kind: files (3) or a form (2). Kind 0, a link to files
  that named the sharing device, and kind 1, which named the workspace's root,
  are no longer read; a page given one says the link no longer works;
- the relay: its number among the relays every app knows, else its address;
- the link's own public key, made for this one link ([Meeting](#meeting));
- a key seed made for this share's guest;
- the share's id, 16 bytes.

That is 133 characters on a relay every app knows; with the web client's
address in front, under 200. Read back, a link must spell its bytes exactly:
a character added, dropped or changed is not the same link.

What the link no longer carries comes over the relay connection. The meeting
key (32 bytes where any member waits for this guest at the relay) is the
hosted meeting of the link's key, `SHA-256("workspace form host\0" ‖ link key)`,
recorded with the share, so both ends derive it. Once met, a guest without its grant sends `link?`. The
device serving the link answers `link` only to the guest's own key, which the
connection proves, with:

- the grant: the sharing member's chain from the workspace's root, then its
  delegation to the guest's key of `/workspace/files/read`, and of
  `/workspace/files/edit` for an edit link, each naming the share's id in its
  policy (`.share`) and carrying the expiry;
- what the share covers, its access and expiry, for the page to show.

The guest then says hello with that grant, as before. A device that has no
grant to give, or is asked by another key, drops the connection rather than
saying the link is off, so the guest tries again and may reach a member that
has it. A guest not made ready in time lets the connection go and tries
again, as when nobody answers.

The fragment never reaches a server, the web client's host included. Whoever
holds the link holds the guest key, so the link is as secret as the access
it gives.

## Meeting

A browser cannot open UDP, so it cannot hole-punch. Both sides use the relay
devices already fall back to:

1. Each link has a key of its own. Its secret half is kept in the workspace's
   record of the share, sealed to the devices that may serve it and to no
   other: for a view link, whoever may view what it covers; for an edit link
   or a form, whoever may edit it. A member who joins or is given access
   later is given it by a device that may edit.
2. Those devices keep connections waiting at the relay, at the key's hosted
   meeting (`/v1/host`), which the relay lets them do only with proof of the
   key. Each opens the next wait when one is taken, ends, or the relay lets it
   go. A wait lasts up to 30 minutes while the device keeps its heartbeat, a
   `ping` every 20 s (`serveWaitMs` in the relay, `SERVE_WAIT_MS` in
   `@workspace.sh/share`). A device waits only while the file or folder the
   link shares is in its own folder: one still syncing it, or without the
   folder, would have nothing to show. A form is answered from the log, so
   needs no folder.
3. The browser opens a WebSocket under the same key (`/v1/visit`), and the
   relay pairs it with one device that is waiting.
4. Both run Noise (`@hyperswarm/secret-stream`) end to end over the pipe, so
   each learns the other's key. The serving device checks that its guest is
   the guest's key of the link; the guest checks that the other end is the
   link's key, and says nothing to anyone else. The relay passes bytes it
   cannot read.

**Turning a link off** records it in the workspace's log, and tells the relay
(`/v1/off`), which then meets nobody at that meeting again, whoever asks. A
device that holds the key tells the relay, again on each run until it has. A
relay run on Node remembers it across restarts only with `RELAY_OFF_FILE` set.

A key that has been given can't be taken back. A workspace's list of links
names, for each, the devices that hold its key and may no longer serve it
(`formerHolders`): removed, or no longer able to view what a view link covers,
or to edit what an edit link or a form covers. An app says so and offers a new
link. Besides whoever made it and the Owner, a Manager of everything it covers
may turn a link off. A link to files covers what it was made with: it doesn't
follow a later rename.

**A known limit.** Whoever holds a link's key can also turn it off at the
relay: for a view link, that includes a Viewer. The app that learns this from
the relay shows the link as off and offers a new one.

## The share protocol

One Protomux channel, `workspace-share/v1`, carrying frames of a JSON header
and optional bytes:

| From | Frame | |
|---|---|---|
| guest | `hello` | the share's id, and an invocation to list the share, on the grant |
| sharer | `ready` | the access the share gives, its expiry, the paths it covers, and the device's own chain from the workspace's root |
| sharer | `online` | how many of the workspace's devices are online, when it changes |
| guest | `req` | `list`, `size`, `stamp`, `read` (a range), `write` (a piece of the edit, or with `part: "base"` a piece of what it was made to), `mkdir`, `rename`, `remove`, each with its invocation |
| sharer | `res` | the answer, with bytes for a read |
| sharer | `changed` | a covered file changed |
| sharer | `moved` | what was shared at `from` is at `to` now, and the share covers it there |
| sharer | `closed` | `expired` or `revoked`, then the connection ends |

The relay limits a frame to 1 MiB, so reads and writes move in pieces of
256 KiB. A guest writes at most 64 MiB to one file.

## What the sharing device checks

On `hello` and on every request, an invocation: of `/workspace/files/read`
or `/workspace/files/edit`, signed by the guest's key on this connection, with
`{share, path}` naming this share and this path. Its chain must run from the
workspace's root through a member to the guest's key, and that member's
role must share: its delegation covers `/workspace/files/share`, which a
Viewer's `/workspace/files/read` doesn't (or it is the root). A link through
any other chain is refused by every member, and making one is refused too. The policy, expiry,
revocation and replay are checked as for any invocation. The guest's key
passes nothing on: a delegation it signed is refused. Any member can check
this, because nothing in the chain names the device that made the link.

And on every request:

- the share is still on, and the grant has not expired, whatever the guest's
  clock says;
- the path is one the share covers or is under one, or one the shared
  document shows (see "Everything the document shows" below). It is
  relative, with no `..`, no backslash and no `.workspace` part. A folder
  above what is shared lists only the names that lead to it;
- a write comes from an edit grant, and does not remove or move what was
  shared itself;
- of a `.table`, the file is one that draws it (see "What a link gives of a
  table" below);
- the folder adapter follows no symbolic links, because a link inside a
  shared folder could otherwise lead to files the share does not cover.

A write is saved as the sharing device's own edit. The guest sends what its
edit was made to, the file as it last read or wrote it, ahead of the edit,
and the sharing application's `save` hands both to the workspace's save
(`writeDocument` with `basedOn`). A version saved in between, by the sharer
or another guest, is then kept as a conflict copy, as it is between a
member's devices. Without a `save`, as from the command line, the file is
written to the folder. Every guest of the file is then told of the change,
the writer too.

## When the shared file moves

A share follows its file. When the sharing application renames or moves it,
or turns a plain Markdown file into a TextBundle, it tells the sharing
(`moved(from, to)`, or `wsShareMoved` from an app's child). Every share
covering the old path covers the new one from then on: the guest that is
connected hears `moved` and follows it, and a link opened again later finds
the file where it is now. The old name is no longer shared, even if a new
file takes it.

## Everything the document shows

A link to a document gives its guest everything the document needs to be
seen, for as long as the link lasts. Nobody chooses this when making it:

- a plain Markdown file's pictures folder, `Name.assets/` beside it, which
  an edit link can add pictures to. A TextBundle holds its own `assets/`;
- every picture, piece of media and embedded table the document names:
  Markdown images (inline, by reference, or `![[name]]`), HTML `img`,
  `video`, `audio` and `source`, and links to a `.table` with `embed` in
  the address. These are read only through the link. A name covers that
  file, or what is in an embedded `.table`; a name that is some other folder
  covers nothing in it.

The sharing device works this out from the document as it is when each
request comes, so a picture added later is covered from then on, and one
the document no longer names is not. Each name is resolved against the
document's folder and checked like any guest path: one that leaves the
shared folder or reaches into `.workspace` is never covered, and web
addresses are not files of the share. What is written as code is not read
as a picture.

A guest's edit cannot add a name for anything the share does not cover
already, or an edit link would reach whatever its guest wrote down: such a
write is refused, as is moving another file over the document. A picture
the guest adds goes in the pictures folder, which the link covers.

An app can still name more paths for a link (`with` on `wsShare`).

## What a link gives of a table

A `.table` is a folder that also holds what is kept for the people who edit
it: its edit history (`history/`), the form answers held for review
(`held.ndjson`) and when each answer came (`answers.ndjson`). A link to files gives none of them, however it covers the table:
the table itself, a folder it is in, or a document that embeds it, to view or
to edit.

The sharing device gives a list of files and nothing else, so a file the
format gains later is kept back until it is added here (`tables.ts`):

- `meta.json`;
- for each table under `tables/`: `schema.json`, `views.json`, `meta.json`,
  `agreed.ndjson` (what its forms' consents said), its rows (`rows/` and the
  earlier `rows.ndjson`), its cells' formulas (`cells/`), its pages (`bodies/`)
  and its attachments;
- to a guest who may edit the table, `erased.ndjson`: which rows and fields were
  erased, by their ids, on what day and why, and nothing of what they said. A
  page needs it so as not to write back what it read before the erasure, and a
  new value in an erased field has to name the erasure it comes after. A guest
  who only views isn't given it, and no guest changes it.

Any other file in a table reads as not there: it isn't listed, has no size or
stamp, and the guest isn't told when it changes. A table kept as one file (a
zip of all of it, a `.table.zip` too) is listed by its name, and its bytes are
not given: they can't be parted from its history.

An edit link changes only files it is given. A table, or a folder of one,
isn't moved through a link, as what is given of it goes by where it is. A table can
still be deleted. Two things are written without being given: what a guest writes
to a file in `history/` is its own edits, whichever file it names. The sharing
device adds the lines it hasn't already to the last of the table's history
files, or to a new one once that has passed 25 MB, without anything the table
has erased since. And `saving.ndjson`, in which whoever writes to a table says
what they are saving while they do: the sharing device puts the guest's lines
in it beside anyone else's, and takes out only those. The guest is given its
own back and no others. A page closed in the middle of a save leaves them
there, and whoever opens the table next ends the save.

## Several windows on one link

A link is for one person, who may have it open in several places at once:
two tabs, or a phone and a laptop. The relay already lets several
connections wait under one key (`RELAY_MAX_WAITING`, 16 by default). So a
member does not wait for its guest to leave before waiting again: as soon
as a wait is taken it opens the next, and serves each connection on its
own, up to 8 at once per link on that member (`WINDOWS`). Every window hears
`changed` for the others' saves, as two guests of one file do.

## What the guest is told

The page always says whether anyone is there to sync with, in words a guest
understands without knowing what a member is:

| State | What the page says |
|---|---|
| Connected | Live: kept up to date by the sharer's devices. The count from `online` is shown as "N of the sharer's devices online". |
| No member reached | None of the sharer's devices are online right now. Showing the copy saved in this browser, from when it was last read; nothing can be changed until one is back. A document this browser has never read says so, rather than that it is gone. |
| `revoked` | The person who shared this has turned the link off. |
| `expired` | This link has expired. |

With no member reached, the page keeps trying every 15 s (sooner when the
browser comes back online or the tab is shown again) and moves to
Connected by itself, without a reload. A document is never called gone
because no member answered: "no longer there" is only for a path the
share no longer covers, said by a member that is connected.

Built: the online count reaches the guest, and the guest library
(`connect`) keeps trying while the page is open: after 1 s, then doubling to
every 30 s, until a member says the link is over or it expires. Proposed: the
rest of this section, in the web client.

## Sending a link again

A link is a key. The workspace's record of a share holds everything the
link holds except the guest's key seed: what it covers, its access and
expiry, the link's own key, the meeting key, and the grant (a delegation to the guest's public
key, which is useless without the seed). So the record
lets every member list a link, those who may serve it, and none open it as
the guest.

The guest's seed is derived, not random: `BLAKE2b-256(key = the making
device's identity seed, "workspace share guest v1" || share id)`. The device
that made a link can therefore build the same link again from the record
and its own seed, with nothing more stored anywhere: not in the record, not
in the Keychain. Every other device can see the link and turn it off, but
cannot send it.

This was chosen over the alternatives (decided 9 Dec 2026):

- Keeping the link in the workspace for every member would let a member
  who may only view use an edit link to edit, getting round the role they
  were given.
- Keeping a copy of each link in the making device's Keychain would work
  for that device, but is a second store of secrets to keep in step with
  the record, where deriving needs none.

Losing the making device loses only the ability to send that link again;
any member can still turn it off, and a new link can be made.

In the apps, Members lists what is shared by link, as a file or a folder,
with its access and until when. On the device that made a link, a row
offers Share Link; on every device it offers Turn Off.

## Forms

A third access, `form`, beside `view` and `edit`: a link that lets anyone
holding it see a form's questions and add an answer, and nothing else. A form
is a view of a `.table`, and each answer is a row. One link is for everybody:
it can be posted where strangers find it, and many people use it at once. It
has the same parts as the other links (the relay, Noise, a grant, a record in
the workspace's log, any member online serving it) and no service of its own.

The protocol does not read tables. The questions and the answers are opaque
bytes here, 256 KiB at most each way. The application on the serving member's
device makes the first and takes the second.

### What the grant holds

Two delegations to the link's key, each under a command that exists already,
because a shorter command proves a longer one
([spec § Segment Structure](https://github.com/ucan-wg/spec#segment-structure)):

| Delegation | Under | Policy | Expiry |
|---|---|---|---|
| `/workspace/files/read/form`, see the questions | `/workspace/files/read` | `["==", ".share", <id>]` | the link's, or none |
| `/workspace/files/edit/add`, add an answer | `/workspace/files/edit` | `["==", ".share", <id>]` | the link's, or none |

So an edit grant covers adding, and a form grant covers neither reading nor
editing the file: a member checking a request for either finds no proof for
it. A Viewer holds `/workspace/files/read` alone. That covers the questions
but not adding, so a Viewer can't make a form link, and one who signs the
second delegation anyway has made a chain no member accepts. A Viewer's device
doesn't serve form links either, as it could not save an answer.

The record in the log names the table and the form view's id
(`scope: {kind: "file", path, view}`, `access: "form"`). Neither is in the
grant or the link.

### The link

`<web client>#share=<value>`, as the others, of the form kind. It holds the
relay, the link's own **host key** (a public key), the link's key seed and the
share's id; never the path, the workspace's root key or any member's key
(workspace-protocol#213, decided 19 Dec 2026). A form link is posted in public,
so it must not lead to the workspace: the root key is also the workspace's
address on the DHT, from which its devices' network addresses follow.

The host key is made for the one link by the member who makes it. Its secret
half (the seed) is in the link's record in the log, sealed to each device that
may edit the form's table and to no other: a Viewer reads the record and can't
open it. An editor who joins later is given a box by a device that holds one.
Each member gives its own box, up to three for a device, so one that doesn't
open never leaves a device without the key. It is:

- the root of the link's grant: the two delegations to the link's key are
  issued by the host key, and carry no member's chain. The member making the
  link must itself hold sharing, reading forms and adding (checked when it
  signs), but none of that is in the grant;
- the key a member serving the link connects with, so the Noise handshake
  itself proves the member holds the link's key;
- what the relay asks for before letting a device wait for the link's
  visitors (below).

The grant the visitor is sent (`link?`, then `link`, with the expiry) must
lead back to the host key its link names. Links of the earlier kind, which
named the workspace's root, stop working; nothing reads them (pre-alpha, no
migration).

### Opening and answering

A connection carries one Protomux channel, `workspace-form/v1`, and one
request. There is no file service behind it, so there is nothing to ask for a
file or a listing. A page connects to get the questions, leaves, and connects
again to send the answer, since someone may type for ten minutes and a member
serves only a few connections at a time.

| From | Frame | |
|---|---|---|
| visitor | `hello` | the chain its key holds for what it is about to ask, and, before an answer, that answer's `entry` |
| member | `member` | its time, to the minute, and a proof of work's challenge |
| visitor | `form` | an invocation of `/workspace/files/read/form`, `{share}` |
| member | `form` | the questions |
| visitor | `add` | an invocation of `/workspace/files/edit/add`, `{share, entry, digest}`, and the answer's bytes beside it |
| member | `added` | the answer is saved |
| member | `no` | a reason from the list below, then the connection ends |

Each state, and what it follows:

| State | What happens | Follows |
|---|---|---|
| Making a link | The member delegates the two commands from its own membership, refused if that doesn't cover them | [Delegation § Command](https://github.com/ucan-wg/delegation#command), [§ Policy](https://github.com/ucan-wg/delegation#policy); [spec § Attenuation](https://github.com/ucan-wg/spec#attenuation) |
| Asking for the questions | The connection is made with the link's key, which signs the invocation | [Invocation § Proofs](https://github.com/ucan-wg/invocation#proofs) |
| Becoming a visitor | The page makes a key of its own, and the link's key delegates `/workspace/files/edit/add` to it with the same policy, until the link ends | [spec § Attenuation](https://github.com/ucan-wg/spec#attenuation), [Delegation § Principal Alignment](https://github.com/ucan-wg/delegation#principal-alignment) |
| Who is serving | The member shows its chain, and the visitor checks it before sending anything typed ([Who answers](#who-answers)) | [Delegation § Token Validation](https://github.com/ucan-wg/delegation#token-validation), on receipt of a delegation |
| Adding an answer | The connection is made with the visitor's key, which signs the invocation; the member checks the chain, the policy against the arguments, time, revocation and replay, then that `digest` is the SHA-256 of the bytes it received | [Invocation § Arguments](https://github.com/ucan-wg/invocation#arguments), [§ Proof Chains](https://github.com/ucan-wg/invocation#proof-chains); [spec § Replay Attack Prevention](https://github.com/ucan-wg/spec#replay-attack-prevention) |
| Trying again after a lost answer | The same `entry` in a new invocation, with a new nonce. The application says it has that entry already, and the visitor is told `added` | [Invocation § Nonce](https://github.com/ucan-wg/invocation#nonce): the invocation is new, the work is not |
| Expired | Refused by the member's clock. The visitor dates what it signs by the member's time, never by its own clock, which can be wrong | [spec § Time Bounds](https://github.com/ucan-wg/spec#time-bounds) |
| Turned off | `/ucan/revoke` of both delegations, in the log; refused from the next check on, in the middle of a connection too. The relay is told as well (`/v1/off`), and then meets nobody under the link's meeting key again | [Revocation § Store](https://github.com/ucan-wg/revocation#store) |
| The one who made it is removed | Their membership is revoked, and the link's chain runs through it, so the link stops | [Revocation § Scope](https://github.com/ucan-wg/revocation#scope) |
| Closed | The application says the form takes no more answers. The link stays on, and its next visitor is told the same | not UCAN's: a condition outside the policy language is part of execution ([Delegation § Semantic Conditions](https://github.com/ucan-wg/delegation#semantic-conditions)) |

**One hop, and only here.** A view or edit link's request must be signed by the
link's own key. A form's answer must be signed by a key the link's key
delegated to directly: never by the link's key, which everybody holds, and
never by a key further on. UCAN has no field that limits passing a delegation
on, and leaves such limits to the specification using it
([Delegation § Token Validation](https://github.com/ucan-wg/delegation#token-validation),
"Additional constraints MAY be placed"). This is ours: every proof in a form
request is one the workspace's record holds, byte for byte, or the one
delegation from the link's key to the key this connection proved, saying
exactly the command and policy above. Anything else is refused before its
policy is read.

**Each answer has its own signer, and is named by it.** An answer's `entry` is
the first 130 bits of the SHA-256 of `workspace.sh form answer id v1`, a zero
byte and the visitor's public key, in 26 characters of z-base-32, as any row's
id is written (`answerIdOf`). The member refuses an answer under any other id,
so nobody can send one under an id that is somebody else's. Whoever keeps the
key can show later that the answer is theirs, to see it or have it erased:
from the id alone, with nothing more kept about them, and after the answer has
gone. A page makes a new key for each answer (`newAnswer`), and keeps it from
the first try to the last.

**A device doesn't take its own answer.** A member can answer a form through
its link, so that the answer is anonymous. The relay may give it the very
device it is sending from, and whoever takes an answer writes it into the log
as themselves. So a visitor says which `entry` it is about to send, the
application says whether that is one it is sending (`FormHost.own`), and if so
the visitor is told `own` before a proof of work is asked for. It tries again,
for another device. With no other online, the answer isn't taken, and the
sender is told. This covers one device: a person's other device can still take
it.

**Nothing says what the visitor's clock reads.** Its delegation ends with the
link, and its request is dated by the time in `member`. A clock some seconds
out would otherwise tell one visitor's answers from everyone else's. The
answer's own time is the application's to keep as coarse.

Reasons a visitor can be given, and no others: `expired`, `revoked`, `closed`,
`clock` (its clock is minutes out), `refused` (not a request this link allows),
`invalid` and `changed` (from the application: the answer doesn't fit the form,
or the questions are different now), `unavailable`, `puzzle`, and `own` (below).
The application's words
never reach a visitor, only one of these.

### What a visitor can and can't learn

Never sent: a row, or how many there are; another file, or that it exists; the
table's path or name; the view's id; anything of another visitor's; how many
devices are online; that an entry was already there. `changed`, `moved` and
`online` are not part of this protocol. Renaming or moving the table changes
the record and not the link.

A visitor learns two keys, both made for this link alone: the host key and
the link's key. Never the workspace's root, which is also its address on the
DHT, nor the member who made the link or any member serving it: serving
members all connect as the host key, and a proof of work's challenge names
the serving device by a tag only that device can make from its seed and the
link, not by its DID. The relay sees the visitor's address and the host's,
and the meeting key, as for any link.

### Who answers

Members wait for a form link's visitors at a **hosted meeting** of the relay
(`/v1/host/<key>`; visitors use `/v1/visit/<key>`): its key is
SHA-256(`workspace form host\0` ‖ host public key), and the relay lets a device
host it only with a signature, by the host key's secret half, over the
meeting key and the current time (`?pub=…&ts=…&sig=…`, within a few minutes of
the relay's clock). So someone who holds only the link, the relay's operator
included, can't wait for its visitors: they have the host key's public half,
not its secret. A host and a visitor at the same meeting are paired as a
`serve` and a `reach` are elsewhere; a plain `serve` is never paired with a
`visit`.

The visitor then checks that the key the Noise handshake proved is on the
other end is the host key its link names, before sending anything typed. A
member sends no chain of its own: holding the host key, from the log only
members read, is the proof.

A device that knows it was removed, or may no longer edit, answers no visitor:
it stops waiting for them, and leaves the link on for the members who do. Its
visitors are told nobody is there, not that an answer was added which no
member would have.

An editor who is removed may have kept the host key's seed. Turning the link
off ends it for them too: the relay meets nobody there again, whoever asks, and
any device that may edit tells it so, again on each run until it has. Removing a
member takes off the links they made. A link made by someone still in the
workspace that they could serve stays on until it is turned off; making a new
link makes a new host key. A relay that doesn't know `/v1/off` can't do this.
The same holds for an editor made a Viewer, or given fewer folders: they may
have kept the seed, so turn the link off and make a new one. Anyone holding the
seed can also turn the link off at the relay.

A form link's `formerHolders` and who may turn it off are as for every link
([Meeting](#meeting)).

**View and edit links are checked the same way** ([Meeting](#meeting)): each
has a key of its own, the guest takes only a device that holds it, and the
relay lets no other wait for the guest.

A device answers only the links it holds the key of and its membership still
lets it serve: a Viewer's serves view links and not edit links. It asks its
membership again every minute, so a Viewer made a Collaborator starts
answering edit links once given their keys.

A link made before meeting keys reaches the sharing device under that
device's own key, which is proof already.

### Limits

A member serving a public link meets strangers, so for each link, on each
device:

| What | Limit |
|---|---|
| Connections at once | 32: one that is always the link's own, and up to 31 from a pool of 48 that all the device's form links share |
| New connections | 5 a second, after a burst of 40 |
| Requests on a connection | 1 |
| Received on a connection | 512 KiB, then it is dropped |
| Time | 10 s to finish the handshake, 3 s to say hello, 12 s more to ask, 90 s in all. One who runs out is told `unavailable` and tries again |
| The questions, an answer | 256 KiB each |
| The application's answer | waited for 30 s |

A visitor beyond these is told `busy` as its connection opens, before
anything is asked of either side: the member is there, and the visitor's turn
will come. That costs the member a handshake and one message, for up to 20
visitors a second, let in or not. The visitor goes on trying by itself, with
the same entry, for up to ten minutes past its usual time, and is told of the
wait (`openForm`'s `onQueued`). Past that rate visitors wait at the relay,
whose own limit is 16 waiting under one key; one it turns away for that is
`busy` too. `offline` is only ever a link with nobody there. A flood can keep a link's
places busy and slow it for everyone using that link. It can't take another
link's place, nor the view and edit links' or the workspace's own
connections, which don't draw on these. The relay counts connections too, by
address where it runs as a plain process (16 by default): a member serving
many links through such a relay needs that raised.

What these don't bound is how many answers someone adds over a day. The
application knows the count, and closes the form.

### A moment's work for each answer

Each answer also costs its sender a moment of computing (workspace-protocol#181),
so a script that floods a form pays for every answer it adds. No third party
is asked and nothing tracks anyone.

- **The puzzle** is ALTCHA's, version 2 (Argon2id, its deterministic mode),
  so its MIT widget solves it in a page. `@workspace.sh/p2p-runtime/puzzle`
  issues and checks challenges for a named purpose, with no knowledge of
  forms; forms are its first caller, and a join request by link can be the
  next. Each try derives a key with Argon2id over 4 MiB, one pass, one lane
  (ALTCHA's `ARGON2ID`, `memoryCost` 4096, `cost` 1), so special hardware or
  a graphics card gains little over a phone. ALTCHA suggests 64–128 MiB for a
  server that issues; here a member's phone issues, once per connection, so
  the memory is kept to what an old phone derives in a few tens of
  milliseconds.
- **When it is set.** A serving member sends a challenge with every `member`
  reply, on every connection. The page gets one with the questions and solves
  it while the form is filled in.
- **Who takes the solution.** A challenge is named for its link and the
  device that issued it, and signed with a key derived from that device's
  own seed. Only that device takes its solution, and only once: it remembers
  each challenge's nonce until it expires (30 minutes). An answer that
  reaches another member serving the same link solves that member's
  challenge on the spot, which takes a moment. One solution is one answer,
  however many members serve the link.
- **How much work.** The issuer picks the counter, so the work is known: 60
  to 140 Argon2id tries. Issuing one costs the member a single try, off the
  thread that serves (libsodium's, about 2.5 ms on a recent computer), one
  challenge at a time; checking a solution derives nothing. On a recent
  computer the widget's workers solve one in 0.1–0.3 s, and one browser
  thread in about 0.5 s; an old phone takes a few seconds, while the form is
  filled in. Every ten answers a link took in the last ten minutes add the
  base again, up to four times it: a flooded link costs each new sender
  more, and eases back once the flood stops.
- **Solved elsewhere.** A page whose solution went to another member, or
  that had none, has the widget solve the new challenge
  (`openForm`'s `solvePuzzle`). Without one it is solved where the answer is
  sent from: natively in the app, in JavaScript in a browser, which is
  slower.
- **A slow device** isn't made to begin again. A challenge is worked out once
  for each device that set one, for as long as the form is open. When a member
  lets the connection go first, the page waits for the work without holding
  another connection. If the try's own time runs out, the visitor is told the
  check is still going, and the next try waits for the same one.
- **Refused** answers are told `puzzle`, before anything else in them is
  checked.
- **Before this.** A member that asks for no puzzle sends no challenge, and a
  page that finds none sends no solution, so pages and members from before
  go on as they did. A page from before, reaching a member that asks, is
  refused with a reason it doesn't know, which it shows as unavailable;
  reloading the page fixes it.
- **A second, harder puzzle** when the form asks for one. The application says
  so by answering `extra` to an answer that hasn't it (`FormEntry.extra`); the
  protocol knows nothing of the form. The visitor asks for the challenge by
  its answer's entry (`extra`, in place of `form` or `add`), and sends the
  solution beside the first. It takes 900 to 1,100 tries, ten times the first,
  and up to 1.75 times that while a link is flooded, which stays under the
  2,000 a visitor will spend on one challenge. It is signed with a key derived
  from the link's own, so any device serving the link takes it: a page solves
  it while the form is filled in, and may be answered by another device by the
  time it is sent. It is good for the one entry it names, and an entry is
  added once, so sending it twice, or to two devices, gains nothing. The first
  puzzle stays as it was: one solution, one device, one answer. A visitor that
  isn't a page with a person at it solves the second by itself when it is
  refused with `extra`.
- **Members answering in the app** through the workspace's own log are asked
  nothing. One sending through the link, as a visitor does (Anonymous
  Answers), solves the challenge in the app.

### From the apps

`wsShareForm` makes a link to a form view and answers as `wsShare` does. An
application that can answer for forms says so with `wsShareForms`, and from
then on its device serves the workspace's form links, its own and other
members'. It then gets two events, each answered once:

| Event | Answer |
|---|---|
| `shareForm`: the questions of this view of this table | `wsShareFormAnswer`: the bytes, `closed`, or neither if it can't say |
| `shareAdd`: add this answer (`entryId`, the bytes, the visitor's DID, whether it came with the second puzzle's solution) | `wsShareAddAnswer`: `added`, `already`, `closed`, `invalid`, `changed`, `unavailable` or `extra` |

Two members can be asked to add the same entry, when a visitor's first try was
saved and its answer lost. So a row made from an answer is named by its
`entryId` and by nothing made up on the device, and two devices then write the
same row. One visitor's `entryId` can't be another's.

A rename reported with `wsShareMoved` is recorded for form links, so every
member follows it.

Members on an older version refuse a form link's record, as it has an access
they don't know, so they don't serve it, as a view of the table or at all. A
device updated later doesn't go back over the records it has refused: it
learns of the links made after that.

## What a guest key cannot reach

A share connection is never handed to the workspace's gate or to
replication. The only channel the sharing device opens on it is the share
protocol: a guest that opens `hypercore/alpha`, or a workspace's auth or
request channel, gets no answer. The guest's key is not a member, and its
meeting key is not one any member's device waits under. Nor does the
workspace's gate admit it on a connection of its own: connecting takes no
arguments, and the grant's policy refuses without `share`
([`permissions-model.md`](../permissions/permissions-model.md) § Topic-layer).
The key can't pass its grant on either: a request holding a delegation the
link's key signed is refused before it is checked.

## How a share ends

| Reason | When |
|---|---|
| `revoked` | The sharing device turned the share off, or the grant did not check out |
| `expired` | The grant's expiry passed. Both sides keep time, and the sharing device's clock decides |
| `offline` | No member is serving it: the connection dropped and no member answered. Not an end: the guest keeps trying, as "What the guest is told" says |

## Not yet

- A single-file `.table` is served as the file it is, not in its folder form.
- A shared folder covers what is in it; what its documents name outside it
  is not followed.
- An embedded table is covered, but not the other `.table` files its
  relations name beside it.
- One person per view or edit link, by design: several people on one file
  each get a link of their own, and all of them are served at once. One person may
  have their link open in several windows (see above).
- Holding a share open while no member is online (a Lighthouse could,
  later).
- WebRTC directly between browser and device, past the relay.
