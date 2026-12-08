# Live share

A share link opens a folder, or some of its files, in a browser: the
Workspace web client. The files are read, and edited when the link allows
it, on the sharing device itself, through a relay. Nothing is copied into the
browser or onto a server, so a share is open only while the sharing device is
online.

Status: first version, December 2026. View and edit while the sharer is
online.

## The parts

| Part | Where | What it does |
|---|---|---|
| Link | `@workspace.sh/workspace/share` (`link.ts`) | Everything a guest needs, in the URL fragment |
| Grant | `@workspace.sh/ucan-boundary` | A UCAN delegation from the sharing device to the guest's key |
| Guest | `@workspace.sh/workspace/share/guest` | `connect(link)`: the files as a TableFs, the access, change and close events. Browser-safe |
| File service | `@workspace.sh/workspace/share` (`serve.ts`) | The sharing device's side of one guest connection |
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

`<web client>#share=<value>`. The value is base64url JSON holding:

- the relay's URL;
- the sharing device's public key;
- a key seed made for this share's guest;
- the grant, signed by the sharing device to the guest's key: the share's
  id, `share/view` or `share/edit`, and the expiry;
- what the share covers, its access and expiry, for the page to show.

The fragment never reaches a server, the web client's host included. Whoever
holds the link holds the guest key, so the link is as secret as the access
it gives.

## Meeting

A browser cannot open UDP, so it cannot hole-punch. Both sides use the relay
devices already fall back to:

1. The meeting key is a Diffie-Hellman exchange between the guest key and
   the sharing device's key, hashed with the hour (`p2p-runtime/relay.ts`,
   the same as between two devices). Only those two can compute it.
2. The sharing device keeps one connection waiting at the relay under that
   key for each share that is on, and opens the next when one ends or the
   relay lets a wait go.
3. The browser opens a WebSocket under the same key, and the relay pairs
   them.
4. Both run Noise (`@hyperswarm/secret-stream`) end to end over the pipe,
   and each checks the other is the key it expected. The relay passes bytes
   it cannot read.

## The share protocol

One Protomux channel, `workspace-share/v1`, carrying frames of a JSON header
and optional bytes:

| From | Frame | |
|---|---|---|
| guest | `hello` | the share's id, and the grant |
| sharer | `ready` | the access the grant gives, its expiry |
| guest | `req` | `list`, `size`, `stamp`, `read` (a range), `write` (a piece of the edit, or with `part: "base"` a piece of what it was made to), `mkdir`, `rename`, `remove` |
| sharer | `res` | the answer, with bytes for a read |
| sharer | `changed` | a covered file changed |
| sharer | `moved` | what was shared at `from` is at `to` now, and the share covers it there |
| sharer | `closed` | `expired` or `revoked`, then the connection ends |

The relay limits a frame to 1 MiB, so reads and writes move in pieces of
256 KiB. A guest writes at most 64 MiB to one file.

## What the sharing device checks

On `hello`, the grant: signed by this device, straight to this guest's key
(never passed on), for this share, and not expired.

On every request:

- the share is still on, and the grant has not expired, whatever the guest's
  clock says;
- the path is one the share covers or is under one, or one the shared
  document shows (see "Everything the document shows" below). It is
  relative, with no `..`, no backslash and no `.workspace` part. A folder
  above what is shared lists only the names that lead to it;
- a write comes from an edit grant, and does not remove or move what was
  shared itself;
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

## What a guest key cannot reach

A share connection is never handed to the workspace's gate or to
replication. The only channel the sharing device opens on it is the share
protocol: a guest that opens `hypercore/alpha`, or a workspace's auth or
request channel, gets no answer. The guest's key is not a member, and its
meeting key is not one any member's device waits under.

## How a share ends

| Reason | When |
|---|---|
| `revoked` | The sharing device turned the share off, or the grant did not check out |
| `expired` | The grant's expiry passed. Both sides keep time, and the sharing device's clock decides |
| `offline` | The sharing device stopped sharing, or the connection dropped and one more try did not reach it |

## Not yet

- A single-file `.table` is served as the file it is, not in its folder form.
- A shared folder covers what is in it; what its documents name outside it
  is not followed.
- An embedded table is covered, but not the other `.table` files its
  relations name beside it.
- One person per link, by design: the relay pairs two connections per
  meeting. Several people on one file each get a link of their own, and all
  of them are served at once.
- Holding a share open while the sharing device is offline (a Lighthouse
  could, later).
- WebRTC directly between browser and device, past the relay.
