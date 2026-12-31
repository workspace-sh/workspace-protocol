# Roles and sharing

Who can do what in a workspace, at what level, and how each rule is enforced
without a server. Sharing is meant to work the way people know from Dropbox and
Google Drive: share a workspace, a folder or a file with a person, at a role,
and change or take it back at any time.

**Status (7 Dec 2026):** specified here; the whole-workspace roles and live
shares are built, as [What is built](#what-is-built) says. This document supersedes the
role names in [`workspace-format.md`](../format/workspace-format.md) § Permission
semantics (`read` / `edit` / `admin`) and settles open question 3 of
[`join-by-link.md`](./join-by-link.md) (a folder key hierarchy).

## Roles

The model follows Google Drive's shared drives (its Manager, Content manager
and Viewer are Manager, Collaborator and Viewer here), enforced with UCAN
rather than by a server. A person has
one role on the workspace. They can be given more on a folder or a file (see
[Levels](#levels)).

| Role | Reads | Creates, edits, deletes | Shares with existing members | Invites people, changes roles | Workspace settings |
|---|---|---|---|---|---|
| **Owner** | Everything | Everything | Yes | Yes, Admins included | Yes, and transfers or deletes the workspace |
| **Admin** | Everything | Everything | Yes | Yes, except the Owner | Yes |
| **Manager** | What they are given | What they are given | Yes, what they hold, and makes links for it | Yes | Yes, except transfer and delete |
| **Collaborator** | What they are given | What they are given | Yes, what they hold, and makes links for it | No | No |
| **Viewer** | What they are given | No | No | No | No |

- **Owner** created the workspace and holds its root key. There is one. The
  root key is never copied to give someone ownership: ownership moves by
  transfer (a signed record naming the new root, below).
- **Admin** is given owner rights by the Owner, and the Owner can take them
  back. An Admin holds every content key.
- **Manager** is everything a Collaborator is on what they were given
  (creating, editing, sharing it, making links for it), plus managing people
  and settings, as a shared drive's Manager is in Google Drive. A Manager
  holds only the content keys they were given, so they run people without
  reading everything.
- **Collaborator** works in what they were given. They can share it with
  people already in the workspace, at their own role or below, and cannot
  invite anyone new.
- **Viewer** reads what they were given.

A workspace shared with nobody is its Owner's alone. Shared as a whole,
read-only or collaborative, it is the same model at its widest level: the person
is a Viewer or a Collaborator on the workspace root.

### Names in apps

The apps say "Owner", "Admin", "Manager", "Can edit" (Collaborator) and "Can
view" (Viewer). The code's existing `editor` and `viewer` roles are
Collaborator and Viewer.

## Levels

| Level | What it covers |
|---|---|
| Workspace | Every folder and file in it |
| Folder | The folder and everything beneath it |
| File | One `.md`, `.canvas` or `.table` (a `.table` folder is one file) |
| `.table` rows and columns | See [Tables](#tables-rows-and-columns) |

Rules:

1. **Access flows down.** A role on a folder applies to everything beneath it.
   Editing a folder covers creating, editing, moving and deleting inside it,
   subfolders included. Renaming, moving or deleting the folder itself belongs
   to whoever can edit the folder above it
   ([#58](https://github.com/workspace-sh/workspace-protocol/issues/58)).
2. **A grant only adds.** A person's access to a path is the highest role any
   of their grants gives on it or on a folder above it. There is no "everything
   except this subfolder" in v1: taking a subfolder away from someone who holds
   the folder above would need that subfolder re-keyed and split out of the
   hierarchy, and it is left for later.
3. **You share only what you hold, at your role or below.** A Collaborator on
   `/Projects` can make someone a Viewer or a Collaborator on `/Projects` or
   anything in it, and nothing else.
4. **Roles are not POSIX permissions.** There are no per-user read, write and
   execute bits; a role at a level is the whole statement.

## Changing access

Access can be changed or taken back at any time, by anyone who could have
given it, from their own device, whether or not the Owner's device is online:
the Owner for anyone, an Admin for anyone but the Owner, a Manager for
Managers, Collaborators and Viewers (Levels rule 3). Each change is a record
in the workspace's log, carrying the UCAN invocation that makes it, and every
device checks it in `apply` against the same rule.

- **Removing someone** is a `remove` record (an invocation of
  `/workspace/manage/members/remove`). Every member's connection gate refuses
  a device the log has removed, every device that member vouched for, and any
  device whose grant passes through someone removed (a removed Manager or
  Admin lets nobody in, whatever it delegated), and ends their open
  connections once the record reaches it. The refusing device
  sends the signed invocation as its reason, and the removed device believes it
  only if it is a valid removal of itself (or of the member that vouched for
  it) by someone its own copy of the log says may make it. Admitting the person
  again, a later `member` record, lets the same devices back in on the grants
  they already hold. On the Owner's device, removing also revokes the person's
  delegations with `/ucan/revoke`, as before.

  The record, not UCAN revocation, is what removes, because
  [UCAN Revocation](https://github.com/ucan-wg/revocation) (1.0.0-rc.1) lets
  only an issuer in a delegation's chain revoke it: an Admin can't revoke a
  membership the root delegated, and a Manager can't revoke one an Admin did.
  The log is the authority every member already holds and checks alike.
- **Changing a role** is a `role` record, then a fresh grant for the new role,
  delivered in the log as a `deliver` record (the sealed envelope the key
  delivery log used to carry), which the member's device takes up and presents
  from then on. Admitting someone is the same pair: a `member` record, then
  their grant. The log takes a grant only for a current member, for the role
  it gives that member at that point, from someone who manages and reaches that
  role, sealed with the workspace's key.
- **Who seals the grant.** Whoever changes the role, from its own chain: a
  Manager seals a Viewer's, Collaborator's or Manager's grant, an Admin any.
  Should the device that recorded a role not deliver its grant, the record
  still stands, since the log is the authority for the role, and the next
  Admin's or Owner's device that sees a member whose newest grant is not for
  the role the log gives it delivers one ("regrant on sight").
- **Grants that stop holding.** Removing or revoking an Admin or Manager cuts
  off every grant it made, since each passes through it. The same on-sight
  check repairs them: a member whose newest grant was revoked, or passes
  through someone removed, gets a fresh one from the Owner's device (straight
  from the root) or another Admin's. The Owner's device acts first, an Admin's
  a moment later, and each reads the log again just before it delivers. A gate
  that refuses such a member sends the fresh grant with the refusal, so the
  member comes back on it without reaching the log first.

Taking access back is forward-only: the person receives no new changes and
cannot write again, but whatever reached their device before is theirs, as it
would be after leaving a shared Dropbox folder. Apps say so in those words when
access is taken back. The mechanisms are
[`permissions-model.md`](./permissions-model.md) § Revocation.

## How each rule is enforced

Nothing here asks a server. Every check runs on the device, against data it
already holds.

| What | Enforced by | Where |
|---|---|---|
| Reading a folder or file | Encryption: no key, no plaintext | Content keys, [below](#content-keys) |
| Writing a folder or file | Every device refuses the change when applying the log | The workspace's Autobase `apply` |
| Inviting, changing roles, settings | The same: records from someone without the role are refused | Autobase `apply`, as membership and relay records are today |
| Who may connect | The connection gate | [`permissions-model.md`](./permissions-model.md) § Topic-layer |

Writes and settings are checked by every honest device independently, from the
same log, so they agree. A modified client can write a refused change into its
own log, but no other device applies it. Reads are the only rule that holds
against a modified client by cryptography alone, which is why reading is keys.

### Grants

A grant is a UCAN 1.0 delegation (`packages/ucan-boundary`, on `iso-ucan`),
issued by someone holding the role it gives. Its subject is the workspace's
root DID; its command is the role; a path, when it has one, is a policy over
the `path` argument of what it is used for. A person holds one delegation per
command their role carries, all in one UCAN container.

| Role | Commands | Policy |
|---|---|---|
| Admin | `/workspace` | none |
| Manager | `/workspace/manage`, `/workspace/files` | none on `/workspace/manage`; `.path` on `/workspace/files` for a folder or file |
| Collaborator | `/workspace/files` | `.path` for a folder or file |
| Viewer | `/workspace/files/read` | `.path` for a folder or file |

Most roles are one delegation, because a grant has to fit one DHT record for
join-by-link: about 470 bytes for one, about 810 for a Manager's two.

Every use of a grant is an invocation (UCAN Invocation 1.0) of a command the
grant covers, signed by the device using it, carrying the chain as proofs:

| Invocation | Arguments | Covered by |
|---|---|---|
| `/workspace/files/read/connect` | none | every role |
| `/workspace/files/read` | `{path}` | Viewer, Collaborator, Manager, Admin |
| `/workspace/files/edit` | `{path}` | Collaborator, Manager, Admin |
| `/workspace/files/edit/join` | `{base, writerKey, blobs?, values?}` | Collaborator, Manager, Admin |
| `/workspace/files/read/form` | `{share}` | a form link |
| `/workspace/files/edit/add` | `{share, entry, digest}` | a form link, through the visitor's own key |
| `/workspace/files/share/form` | `{path, form, definition, closes?, one?, senders, sealer, at}` to publish a form; `{path, form, unpublish, at}` to take it back | whoever manages the table's path, as the log says ([Forms](#forms)) |
| `/workspace/files/submit` | `{path, form, entry, values, sealer, at}` | a form's senders, as its record names them |
| `/workspace/files/edit/take` | `{path, form, entry}` | whoever edits the table's path |
| `/workspace/files/erase` | `{path, reason, at, sealed}`, or `{path, reason, at, whole}` for a whole table; `waits` for a request to be approved | whoever manages the table's path; for `expired` and `asked`, whoever edits it ([Erasing for good](../format/values.md#erasing-for-good)) |
| `/workspace/files/submit/erase` | `{path, entry, at}` | the member who sent that answer |
| `/workspace/files/erase/done` | `{of}` | any device in the workspace, for itself |
| `/workspace/files/share` | `{share, scope, access, guest, expiresAt, updatedAt, meet?, grant?}` to record a link; `{share, updatedAt, revoke}` to turn it off | Collaborator, Manager, Admin |
| `/workspace/manage/members/add`, `/role`, `/invite` | `{did, role?}`; an admission on an invite names it too (`invite`), so every device counts its uses. An `invite` record carries the invite's chain, its own authority | Manager, Admin, up to its own role |
| `/workspace/manage/members/remove` | `{did, at}`: the `remove` record every member's gate refuses the device on | Manager, Admin, up to its own role |
| `/workspace/manage/members/uninvite` | `{invite}`: the `uninvite` record, honoured where a claim is answered when its issuer made the invite or is the Owner or an Admin. Not under `/invite`, which an invite's own key holds | Manager, Admin |
| `/workspace/manage/settings/relays` | `{allow, only?}` | Manager, Admin |
| `/ucan/revoke` | `{revoke, path}` | an issuer in the revoked chain: the Owner's device for a membership the root gave, a member for a device it linked |

A command covers the commands beneath it (`/workspace` covers every one), and
an invocation is accepted only when every delegation in its chain admits its
arguments: a folder grant is `["like", ".path", "Projects/*"]`, a file grant
`["==", ".path", "Projects/Plan.md"]`. A grant's chain must start at the
workspace's root key, so an Admin's or Collaborator's re-shares verify like the
Owner's own. Who may write is still decided in the log (the settled
multi-writer design): a writer's `join` is a `/workspace/files/edit/join`
invocation, and membership, role and settings records are invocations too,
checked in `apply`, so every device computes the same roles at the same point
in the log.

A live share's link is a grant too, to a key made for the link, with a policy
naming the share instead of a path
([`live-share.md`](../network/live-share.md)):

| Link | Commands | Policy | Who can make it |
|---|---|---|---|
| View | `/workspace/files/read` | `["==", ".share", <id>]` | Collaborator, Manager, Admin |
| Edit | `/workspace/files/read`, `/workspace/files/edit` | the same | Collaborator, Manager, Admin |
| Form | `/workspace/files/read/form`, `/workspace/files/edit/add` | the same | Collaborator, Manager, Admin |

The form link's two commands sit under the first two
([UCAN spec § Segment Structure](https://github.com/ucan-wg/spec#segment-structure)),
so an edit grant covers adding, and a form grant covers neither reading nor
editing a file. A Viewer holds `/workspace/files/read` alone, which covers the
first of the two and not the second, and can't make a form link.

### Content keys

**Built (steps 1 to 4a of #186):** the root scope, the path check, folders and files shared with members, and groups' keys (below, and [Groups](#groups)). `K0` encrypts the log and every
member holds it; each document entry is sealed under a content key: the
workspace root's, which only holders of a whole-workspace grant get, a
path's, or a group's.

- **The record.** A `key` record names a key (`scope`: `root`, a `path`, a
  `group`, or the `editors` of a path; `epoch`; `id`, a hash of the key) and carries boxes, each the key
  sealed `to` one device's public key or `under` another key. The first record
  naming an id mints the key, an invocation of `/workspace/files/share/key`, so
  a Viewer never mints one. A later record naming the same id gives it to more
  holders, an invocation of `/workspace/files/read/key` that any member makes,
  and only to members the log admits to that scope. A device checks that a key
  it opens hashes to the record's id, so a box can't plant another key.
- **Epochs.** A key is minted only at the next epoch for its scope, or at the
  newest one (two devices minting at once). The log refuses one further
  ahead, so the next epoch is always there for a removal to take. A device
  whose new epoch the log refuses writes nothing under the old key.
- **Boxes for the same holder.** Only its recipient can open a box, so the log
  keeps one box per giver (a member with the devices it linked) for each
  recipient of a key, and a box that opens to something else never shuts out
  one that opens. A device deciding whom to give a key counts boxes from the
  root, from the key's minter, and from givers ranking at least as high as it
  over the key's scope.
- **Which key a writer uses.** The lowest id at the highest epoch it holds,
  so devices that minted the same epoch at once agree. Readers keep every key.
- **Who gets the root's keys.** Every member of the whole workspace, at every
  epoch: with its grant when it joins, and from any member's device that sees
  one it lacks. The newest alone would open nothing written before the last
  removal.
- **A block** is `[0xb1][header length][header JSON][sealed entry]`. The
  header names the `paths` its entry touches (a move lists both ends; none
  means the workspace as a whole) and the key it is sealed under, and may
  carry more: unknown header keys are kept and ignored. A block whose key a
  device doesn't hold is left out of what it reads, and counted.
- **A table that moved.** What a device that hadn't heard goes on to write at a
  `.table`'s old path is that table's, so `apply` asks for the right to edit it
  where it is now too: without that, whoever could edit the old folder could go on
  editing a table taken out of it. The header says so in the open: `moved`, a
  list of `{from, to}` for the tables a block moves, and `made` for one that makes
  a table where another had been, whose path is its own from then on. `apply`
  keeps both in the system view, as a `table-moved` record that nobody sends.
- **The path check (step 2 of #186).** `apply` keeps a writer's block only
  when its grants give `/workspace/files/edit` on every path in its header,
  or on the whole workspace when it names none, and its key's scope covers
  every path; otherwise every device drops it. A grant's policy (`.path`) is
  checked here, at each use; holding or delivering a grant checks no policy.
- **Entries sealed to their readers.** A block's key may instead be
  `{sealedTo: [{to, box}]}`: a key made for that block and boxed to each
  reader, for an entry whose writer may only add (a form's answer). Its writer
  needs only `/workspace/files/edit/add` on its paths, and can't read it back.
- **A path's editors** have a key of their own (`scope`: `editors`, for exactly
  one path), for what is on a path but not for its viewers: an answer waiting
  to be looked at, or a row someone deleted. It is boxed `to` each device that
  edits there and to the root, never `under` another key, since a folder's key
  is held by those who only read. The log takes its record only from someone who
  edits there, and only boxes for those who do. The next write under it after an
  editor was removed, or became a viewer, mints a new epoch for who edits there
  now: it is due whenever the newest key is boxed to a device that no longer
  does. Someone made an editor is given every epoch, by any editor's device
  that holds them, and so opens what was waiting. A former editor keeps the
  epochs it had, and opens nothing sealed after.
- **Values** ([`values.md`](../format/values.md)) are sealed under any of these
  keys, and can be sealed again under another in one step: an answer accepted
  goes from the editors' to the readers', a deleted row the other way. A viewer
  may have opened a value before it was deleted; sealing it again stops the
  next viewer, not that one.
- **Blobs** (images and other files) are sealed under the content key too,
  chunk by chunk, inside `K0`: the key of the path that uses them (a file in
  the folder, its own path; a picture a document adds, the document's), so a
  member given a path adds them there and nobody outside it opens them. A
  scope's key stores its own copy of a blob rather than share one sealed
  under another scope's key.
- **Sharing a path with a member (step 3).** A `grant` record: an invocation
  of `/workspace/files/share {path, did, role}` and the grant it gives,
  checked together. The grant is the role's commands limited to the path
  (`like` for a folder, ending `/`; `==` for a file), plus connecting and,
  for a role that writes, joining as a writer, with no limit: the gate's
  invocation names no path, and keys decide what a connection reads; every
  block a writer appends is still checked against its paths. The maker
  shares only what it holds there, at its role there or below. Managing
  given on a path counts only where a record names that path and checks it
  against the issuer's rank there: a Manager given `Projects/` shares within
  it and admits people to it alone (invites to a path, `member` with
  `scoped`), and reaches nothing on the whole workspace. It changes no role,
  removes no one, sets no relays, and narrows no existing member to a path,
  whatever path it names in what it signs.
- **Members admitted to paths alone** (`member` with `scoped`) have no
  whole-workspace grant and never get the root key: what they hold is their
  grants. No device delivers them a whole-workspace grant on sight.
- **A path's key** is minted on its first share, sealed `under` the key of
  the nearest folder above it that has one (else the root's) and `to` each
  member given that path directly; keys already minted beneath a newly keyed
  folder are sealed under it as well. A writer uses the narrowest key it
  holds that covers every path it writes.
- **Taking a path back** without removing the member: an `ungrant` record
  (an invocation of `/workspace/files/share {path, did, ungrant}`), by anyone
  who could have given what the member holds there. Its grants on that path
  end at once: the log takes no more of its writes there. The path's key, and
  those beneath it, are renewed at the next write, as after a removal.
- **Links from a member given a path.** A live link is made only within the
  maker's paths: making it checks each path against the maker's grant, the
  link's record names its path for the grant's policy (a folder ending `/`),
  every member checks the record against the maker's rank on each path it
  covers, and every request is checked against the maker's own chain for
  that path, as well as against #185's rule that the maker's role shares.
- **Taking access back is lazy.** A removal marks each scope the person held,
  and those beneath (every scope, for a member of the whole workspace), as
  needing a new epoch. The next write under such a scope first mints the next
  epoch, folders above it first, sealed for those who remain; nothing new is
  written under a key the removed person holds, and no device has to be
  online at the moment of removal.
- **A shared folder or file that moves** has each of its keys recorded at the
  new path (the same key, sealed under the key now above it and to its direct
  holders) and each grant given again there; what was written stays under the
  old path's key, which its holders keep.
- **Where keys travel.** With each grant: every `deliver` record is followed
  by a box for the member's device, and a device a member links gets one from
  that member. Each path key a member holds is boxed to the devices it
  linked by any device holding that key, as the log grows, so a key minted
  later reaches them too. The Owner's device mints the root key when it
  creates the workspace.

- Each shared folder has a key. A folder's key seals the keys of the folders
  and files directly beneath it, so holding a folder's key opens everything
  under it, and nothing above or beside it.
- A file shared on its own has a key of its own, sealed by its folder's key.
- The workspace root's key is today's `K0`.
- Granting a role on a path sends the person that path's key, sealed to them,
  through the key delivery log ([`permissions-model.md`](./permissions-model.md)
  § Two carriers).
- Taking access back rotates the key of each path the person held, and of the
  folders beneath it, and sends the new keys to everyone still holding them.
  Old content stays under the old keys (forward-only).
- Moving a file or folder re-seals its key under the new parent's key; its
  content is not re-encrypted.

## Tables: rows and columns

A `.table` follows the pattern of Airtable and Coda (Superhuman Docs): whether
a person can see a cell is whether they can see its row and its column.

- **Columns** use the tiers already specified: a column marked `x-tier` is
  sealed with that tier's key, and a column whose name is sensitive can be
  hidden ([`workspace-format.md`](../format/workspace-format.md) § Hidden schema
  entries).
- **Rows** have an audience: everyone who can read the table (the default), or
  a narrower audience the table names, for example the people in a row's
  person field ("Owner", "Assignee") or a group (below). A row's values are
  sealed with its audience's key.
- **Adding rows without reading the rest.** A table can let someone add rows
  while seeing only the rows they added, or their group's: the new row's
  audience is the adder's group plus whoever the table names as its internal
  audience. They edit only rows they can see.
- **A cell** whose row and column are both restricted is sealed with a key
  derived from both (its row audience's key and its column tier's key), so it
  opens only for someone holding both.
- **Editing** a row or a column is checked in `apply` like any write: a person
  edits a row and a column they can see, at Collaborator or above on the table.
- **Who edits a column** can be narrower than who reads it: a column can be
  editable by the row's own person, or by Admins only. An employee can then
  correct their own address and telephone, read but not change their name and
  date of birth, and never see their salary.
- **What a person can't see is not drawn.** Within a table, rows and columns a
  person can't open are left out of the grid, its counts and its sorting,
  with no placeholders: an employee opening `Employees.table` sees a table of
  one row, in the columns they can read. Only a relation into another table
  shows a restricted link, because there the link itself is the person's data.
- **A view's filter is not a permission.** A filter hides rows from a view and
  protects nothing; only an audience or a tier does. Apps don't present a
  filter as access control.
- **A form's answers** are rows of its table, read by the Owner, the Admins,
  and any group given the table. The member who made the form reads them only
  through such a role, not because they made it.

### Forms

A table's form view can be published to the workspace's members, so that
members who can't read the table send it entries (workspace-protocol#166).
Decided 16 Dec 2026 (maintainer decision).

- **Publishing.** A `form` record, an invocation of
  `/workspace/files/share/form`, from someone who manages the table's path
  (the Owner, an Admin, a Manager, or a Manager given the path). It says
  where the form's definition is (the `.table` library's FormDefinition, which
  a sender draws and checks without the table), who may send (all members,
  groups, or members by DID), and the form's sealing key. What a form asks is
  somebody's words, so it is a [value](../format/values.md), sealed under `K0`:
  every member reads the form, members admitted to a path alone included, and
  nobody else. The record keeps what the log goes by: when the form closes,
  and whether it takes one entry each. Published again, it replaces what it
  said; `unpublish` takes it back, and so does erasing the whole table. What
  it asked before is then cleared from every device.
- **Who may send** is decided from the record, as the log stands when an
  entry is applied, the way what a group gives is: no delegation is issued
  to each sender, so a form for all members or a group follows who is in
  them.
- **The sealing key** is an Ed25519 key pair made for the form, at one epoch
  of the [editors' key](#content-keys) of the table's path. Entries are wrapped
  to its public half; its seed is sealed under that key, so exactly those who
  edit the table open entries, and a viewer isn't told of them. `apply`
  refuses one sealed under any wider key. Published after the editors' key
  has moved on, the form gets a new pair; editors keep the old ones. When an
  editor leaves, a managing device publishes the form again by itself, or
  what members sent next would still be wrapped to a key that person holds.
- **An entry** is a `form-entry` record: the sender's own invocation of
  `/workspace/files/submit`, naming the form, the entry's id, the day it
  says it was made (never closer), the sealer, and where its values are
  ([`values.md`](../format/values.md)): one for each question answered and one
  for the rest, in the sender's own values log, each sealed to the sealer. The
  record says how many there are and not which questions they answer. It is
  also what ties that values log to the sender's device, as someone who
  doesn't write has no `writer` record to. A sender needn't write to the
  workspace: a Viewer's device appends it optimistically, and `apply`
  acknowledges it. `apply` keeps it only when the form is published, the
  sender is one of its senders, the sealer is one the form has had, the
  values are few enough and in one log, the day is before the form closes,
  the id is new, and, for a form that takes one entry per member, the member
  has sent none. The sender can't read it back.
- **Closing.** `apply` reads no clock, so `closes` is checked against the
  time the entry says it was made, which its sender signs and could set
  early. A form taken back is closed for good, in the log's order. A device
  that takes entries notes when it first saw each, and holds one first seen
  after the form closed rather than adding it.
- **Becoming a row.** A device that reads and edits the table opens each
  entry whose values have all come, checks it against the form with the
  `.table` library (no fields the form doesn't ask, the right types and
  limits), and adds it as a row whose id is the entry's. The row's values
  replace the entry's, question by question, and the rest of the entry is
  erased, so erasing the row leaves no second copy. A `form-taken` record, an invocation of
  `/workspace/files/edit/take` from someone who edits the table's path, says
  so, and other devices don't add it again. An entry that fails the check is
  held, as entries from outside are.
- **Not yet:** a sender changing or taking back an entry, and members'
  views limited to some columns.

### Members

Every workspace keeps a list of its members, drawn from its log and kept by no
one: it can't be edited, and it can't disagree with the log. It is shown on the
workspace's page and in its settings (today's Members window), and it is what a
person field resolves against and offers to pick from. It is not a file, and it
isn't listed among the workspace's files.

| Column | What it holds | Who sees it |
|---|---|---|
| `id` | The person's ID: their person key (`did:key`), the one their devices are bound to; a device not bound to a person is listed by its own key | Every member |
| `name` | The name the person gave themselves to be shown by (vCard's FN). When they gave them, the parts of their name (vCard's N: given, family, additional, prefix and suffix, each a list of whole values in no implied order) are kept beside it, and the name is never made from them | Every member |
| `role` | Their role on the workspace | Every member |
| `groups` | The groups they're in | Every member |
| `devices` | How many devices they have in the workspace | Managers and above |
| `joined`, `left` | When they joined, and when they left or were removed | Managers and above |

- **A person field** is a `string` field marked as holding members, with the
  `.table` format's extension key (third-party keys take an `x-` prefix;
  other readers ignore them and writers keep them):

  ```json
  { "name": "employee", "type": "string", "x-workspace": "member" }
  ```

  Its values are person IDs, so a row keeps pointing at the same person across
  their devices, renames and role changes. Workspace shows each as the
  member's name and resolves it against Members as it would a relation.
  The format itself names no host app.
- **"Me"** is the Members row whose `id` is the viewer's person key. A view's
  filter can say "is me" (an employee's own row, "My actions"), and a row
  audience can be "the people in this person field".
- **People invited but not yet joined** are listed too, by their invite, so a
  table can name someone before they accept (a new hire in Employees, a list
  of people invited at once from a CSV). When they join, their row takes
  their person key, and every value naming the invite is read as naming them.
- **People who leave stay listed**, with `left` set, so the rows that name them
  still say who they were. Their access ends as described under
  [Changing access](#changing-access).
- **Outside Workspace** the values are plain text: another tool reading the
  folder sees `did:key:…` in an ordinary column, and keeps it.
- **Nothing new leaves the workspace.** Every member's device already holds
  these IDs and names in the log; the table only shows them. A person key is
  the same in every workspace the person is in, so two workspaces that compare
  their members can tell they share someone, as they could by comparing logs.

### Groups

A group is a named set of members (a team, an agency), kept as records in the
log and changed by a Manager or above. A group can be a row audience or be
given a role at any level, as a person can.

- **Who changes a group.** Changing a group's members, what it is given, or
  deleting it needs reach over every role the group holds (Levels rule 3): a
  group given Admin anywhere is changed only by Admins and the Owner. Making
  and renaming a group gives nobody anything, so any Manager may. A member
  put in or taken out must also be one the changer reaches.
- **What a group gives.** A group given a role is a grantee as a person is:
  each member's role is the highest of their own and their groups' (Levels
  rule 2). Nothing else records it. Each member's grant follows the role the
  log now gives it, as after any role change. Taken out of the group, a
  member's devices stop writing as the record reaches each device, and the
  member keeps its own role. Someone admitted to paths alone is never in a
  group given a role on the whole workspace.
- **A folder or file given to a group.** The same `grant` record a member's
  share is, naming a group instead (`/workspace/files/share {path, group,
  role}`), with no delegation of its own: members' ranks on the path count
  the group's grants, and `apply` checks their writes against them as the log
  has them. A member whose own grant can't sign a join or a key record (a
  Viewer, given Collaborator on `Projects/` by a group) signs its own
  invocation about itself, which proves only which device made it; the log
  takes it where a group it is in gives the authority. The path's key is
  boxed `under` the group's key, not to each member's device, so whoever holds
  the group's key opens the path. Taking it back from a group is an `ungrant`
  naming the group: its members lose it there at once, and the path's key is
  renewed at the next write, boxed for those who remain. The group's own key
  is untouched.
- **A group's key.** Each group has a key in the content keyring (scope
  `group`), boxed to each of its members' devices and to the root in `key`
  records, as [Content keys](#content-keys) describes. It is not rotated the
  moment someone leaves: the group is marked as needing a new epoch, the next
  member to write for it mints one boxed only to who remains, and the log
  keeps nothing written under the old epoch after the removal. Two members
  minting at once both count, and writers use the lowest id. The log keeps a
  block under a group's key only from a current member, at the group's
  current epoch, with edit on the block's paths. When someone leaves a group
  holding a path, that path's key is renewed at the next write as well: they
  hold the old one, opened through the group's old key.
- **Who sees groups.** Every member sees which groups each member is in;
  Managers and above also see when each joined and left (see
  [Members](#members)).

### Example: an employee directory

```
Example.workspace/
  Operations/
    Employees.table      rows: the employee named in the row + Admins
                         givenName, familyName, dateOfBirth: read by the row, edited by Admins
                         address, telephone: read and edited by the row
                         salary: Admins only (tier)
```

An Admin sees every row and column. Each employee sees one row, their own,
without the salary column, and can edit their address and telephone.

### Tables that reference tables

Tables linked by relations make applications inside a workspace: a recruitment
tracker with Candidates, Roles, Interviews and Offers, each its own table,
each related to the others (`.table` SPEC: `relation` fields, which resolve in
the same bundle or in a `.table` beside it, and `related` formulas that follow
them). Permissions hold across those links:

- **Each table keeps its own rules.** A relation shows a related row only as
  far as the reader can see that row and that column in its own table. A
  related row the reader can't see shows as a restricted link, never as its
  values, and never as missing, so nobody mistakes it for a broken link.
- **Formulas see what the reader sees.** A `related` value or a rollup is
  computed on each reader's device over the rows and columns they can see, so a
  rollup can't reveal what it summarises. Two people can therefore see
  different totals.
- **A total that must include hidden rows is published, not computed.** When
  everyone should see a figure built from rows only some can read (an
  interviewer sees "4 offers out", not the offers), someone who can see the
  rows stores the figure as a value, sealed at the audience it's meant for.
  How an app keeps such a value current is open (below).

### Worked example: agencies and candidates

A company tracks hiring in a workspace. Candidates, Roles, Interviews, Offers
and Employees are tables related to one another. Recruitment agencies add
candidates; each agency must see only its own candidates, and nothing of the
company's process; a candidate who is hired becomes an employee.

| Who | Given | Sees |
|---|---|---|
| Company recruiters (group) | Collaborator on the hiring folder | Every table, row and column in it |
| Agency A (group) | Collaborator on `Candidates.table` only, adding rows | Agency A's candidates, in the columns not tiered: name, CV, status |
| Agency B (group) | The same | Agency B's candidates only |
| A candidate (optional) | Their own row, as its person field | Their row, in the columns meant for them |

- **Each agency's rows** have the audience "that agency + company recruiters",
  so Agency A's device holds no key that opens Agency B's rows.
- **The company's process** stays out of reach twice over: Roles, Interviews,
  Offers and Employees are files the agencies were never given (no keys), and
  columns in Candidates such as interview notes or salary expectations are
  tiered for recruiters only.
- **A relation from a candidate to a Role** shows the agency a restricted link,
  not the role's details.
- **Hiring** adds a row in Employees that relates back to the candidate. The
  relation lives in Employees, which no agency can read, so an agency learns
  that its candidate was hired only if the company sets the status column it
  can see to Hired. Nothing of the employee record reaches the agency.
- **What an agency's device can still infer**: today a member receives all of a
  workspace's ciphertext, so an agency could count sealed rows it can't open
  and see when they change. Restricting which data reaches a device by what it
  was given is open question 4 in [`join-by-link.md`](./join-by-link.md)
  ("replication by scope"); for outside parties such as agencies it is
  required, not optional.

### Performance

The aim is that a restricted table opens and sorts as fast as an open one, and
that nothing waits on another document or device:

- **Keys per audience and per tier, never per row or per cell.** A table with
  10,000 rows and three audiences has three row keys. A device unseals each
  key once per session, not once per row.
- **Every check is local.** Visibility is decided from keys already on the
  device. No request leaves the device to decide what a person can see.
- **No cross-document fetch at read time.** A linked row from another table
  shows from that table's local copy, already replicated, as far as the
  reader's keys open it. A table never waits on another to load. The lag
  people see in Coda's cross-doc tables comes from a server copying rows
  between documents on a schedule, and nothing here works that way.
- **Large tables** decrypt by block, as they read by block today
  (`.table` large-table index), so a restricted large table costs one unseal
  per block read, not per row.

## Embeds

An embed never gives more than the embedded file does. Each reader sees an
embedded file (a table, a document, a canvas) as their own access to it
allows: all of it, only the rows and columns they can see, or a placeholder
naming the file with a way to request access. When a document is shared with
people who can't see a file it embeds, the app says so and offers to share that
file with them too, as Google Drive does for linked files. Publishing a
snapshot of an embed to the document's readers is not in v1 (see
[Open questions](#open-questions), published totals).

## What is built

As of 7 Dec 2026 (workspace-protocol#141), in `packages/workspace` and
`packages/portable-bootstrap`:

- The roles on the whole workspace as UCAN delegations: Admin, Manager,
  Collaborator (`editor`) and Viewer, each the commands in [Grants](#grants).
  An Admin's or Manager's delegation admits, removes, changes roles and sets
  relays as the root does, by invocations checked in `apply`; a role change
  re-grants the member.
- The log records each of the four roles. In `apply`, a managing record's
  issuer reaches no further than its own role (Levels rule 3): a Manager
  admits, changes and removes Managers, Collaborators and Viewers, an Admin
  anyone but the Owner, and nobody changes or removes the Owner. The role
  counted is the lower of the issuer's delegation and the role the log last
  gave it. A device that manages but isn't a writer yet appends these records
  optimistically, and `apply` takes them when the invocation holds; its data
  blocks are still refused.
- Managers write files and make share links, as Collaborators do: a
  Manager's grant is `/workspace/manage` and `/workspace/files`, and a
  Manager seals any grant but an Admin's from its own chain.
- Live shares of a file or folder to a guest, as a chain workspace → member →
  guest, recorded in the log.
- Managing from any Admin's or Manager's device: `invite`, `setMemberRole`,
  `revokeMember` and `listMembers` in the SDK, each up to the device's own
  role, with or without the Owner's device online. `invite` and
  `setMemberRole` take any of the four roles.
- Invite links and requests to join from any Admin's or Manager's device, as
  from the Owner's (`createInvite`, `listInvites`, `revokeInvite`,
  `setRequestsEnabled` and the request inbox, in the SDK and over IPC). An
  invite is delegated from the maker's own chain, for any of the four roles up
  to the maker's own, and recorded in the log (`invite`: its chain, never its
  seed). The log takes it only from a maker that reaches the role. Every one
  of these devices knows every invite, answers a claim or a request on the
  request channel, and lists every invite as live, taken back, lapsed or used.
  It refuses an invite whose maker no longer reaches its role, whose chain
  passes through someone removed, or that was taken back in the log. It
  admits the device in the log, naming the invite, and hands it the grant
  there. Each device counts an invite's uses itself, less the admissions the
  log names it in. `revokeInvite` works from the device that made the invite,
  or from the Owner's or an Admin's: an `uninvite` record in the log, or a
  `/ucan/revoke` on the Owner's device for its own. The grant records a
  device finds from the link alone stay the Owner's device's (root-signed).
  Their index also names up to three Admins' and Managers' devices for a
  joiner to meet through a relay.
- Grants delivered in the log (`deliver` records), which any Admin's or
  Manager's device publishes and every member replicates; a member's device
  also takes up grants on the key delivery log of a workspace made before
  that. An Admin's or the Owner's device regrants on sight a member whose
  newest grant doesn't match the role the log gives it, or no longer holds
  (revoked, or through someone removed); a gate refusing such a member sends
  it the fresh grant.
- Content keys as [Content keys](#content-keys) describes: `K0` encrypts
  the log for every member, and each entry and blob is sealed under the
  workspace root's key, a path's or a group's, each replaced lazily after
  someone who held it leaves.
- Folders and files shared with members (`shareWithMember`,
  `unshareWithMember`, `admitToPath`, `holdersOf`, `moveShared`), and
  invites to a path (`createInvite({ role, path })`): see
  [join-by-link.md](./join-by-link.md) § Claiming an invite.
- Groups (`src/groups.ts`), as [Groups](#groups) describes: `group` records
  in the log (`/workspace/manage/groups`: create, rename, add, remove,
  delete, and a role on the whole workspace), checked in `apply` for reach.
  A Manager that isn't a writer appends them optimistically, as it does
  member records. Each group's key is minted in the log, replaced lazily
  after someone leaves. A folder or file is given to a group, or taken back
  from it, with `shareWithGroup` and `unshareWithGroup`. In the SDK and over
  IPC: `createGroup`, `renameGroup`, `addToGroup`, `removeFromGroup`,
  `deleteGroup`, `setGroupRole`, `shareWithGroup`, `unshareWithGroup`,
  `listGroups`, and `write(…, {group})`. `listMembers` gives each member's
  `groups`, and `joined` and `left`. Row audiences for tables are not built.
- Taking access back is the log's `remove` record: every member's gate
  refuses the device, and those it vouched for, and ends their open
  connections as the record reaches it, and their writes stop counting. The
  Owner's device also revokes the person's delegations (`/ucan/revoke`).
- Forms inside the workspace ([Forms](#forms), 16 Dec 2026): `publishForm`,
  `unpublishForm`, `publishedForm`, `formsFor`, `sendFormEntry`,
  `formEntries` and `entryTaken` in the SDK and over IPC (`wsForm`), with
  `apply`'s checks on publishing, sending and taking an entry.


## Order of work

1. The five roles on the whole workspace: Owner transfer, Admin and Manager
   grants, Collaborators sharing with existing members only.
2. Folder sharing: folder keys, path checks in `apply`, path grants.
3. File sharing: the same at file level.
4. `.table` rows and columns, groups, and adding rows without reading the
   rest.

## Open questions

1. **Excluding a subfolder** from someone who holds the folder above it
   (a "deny"), and what it costs to re-key.
2. **Owner transfer**: the record that names a new root key, and what
   happens to grants chained to the old one.
3. **Published totals**: who keeps a published value current when the rows
   under it change, and how a reader can tell how recent it is.
4. **Replication by scope**: sending a device only the data it was given,
   needed before outside parties (agencies, clients) are invited.
