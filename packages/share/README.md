# @workspace.sh/share

> **Pre-alpha. Do not use this.** It has not been reviewed, and its link
> format and wire protocol will change without notice.

The sharing side of live share. It shares a folder on this device, or some
of its files, as a link that opens in a browser (the Workspace web client).
Whoever holds the link reads the files, or edits them if the link allows it,
on this device itself, through a relay. Nothing is copied anywhere else, so a
share is open only while this runs.

It is an application made from the libraries, as the relay is made from its
core:

| Part | Where |
|---|---|
| Link format | `@workspace.sh/workspace/share` (`link.ts`) |
| Grant | `@workspace.sh/ucan-boundary` (`issueShareGrant`, `checkShareGrant`) |
| File service, one connection | `@workspace.sh/workspace/share` (`serve.ts`) |
| The guest's side, `connect(link)` | `@workspace.sh/workspace/share/guest` |
| Relay client | `@workspace.sh/p2p-runtime/relay` |

## How a share works

1. Making a share makes a key for its guest and signs a grant to that key:
   which share, view or edit, and until when. The link carries the relay,
   this device's public key, the guest key and the grant, in the fragment
   (`#share=…`), which a browser never sends to a server.
2. This device waits at the relay under a meeting key only it and the guest
   can compute, the same scheme devices use to meet each other there. The
   browser does the same over a WebSocket, so the relay pairs them without
   learning who they are.
3. Both run the Noise handshake end to end, so the relay passes bytes it
   cannot read, and each checks the other is the key it expected.
4. The browser presents the grant. This device checks it, then answers file
   requests, and checks every request again: the share is still on, the
   grant has not expired, the path is one the share covers, and a write
   comes from an edit grant. A workspace's `.workspace` folder is never
   served.
5. The connection is a share connection only. It is never handed to the
   workspace's gate or to replication, so a guest key cannot reach a
   workspace's logs or keys.

When the share is turned off or expires, the browser is told why. When this
device goes away, the browser tries once more and then shows the share as
offline.

## Run it

```sh
npm start -- <folder> --relay wss://relay.example [--path notes/plan.md] [--edit] [--for 2h] [--web https://web.example/]
```

It prints the link and serves it until stopped.

## Not yet

- A single-file `.table` is served as the file it is, not in its folder form.
- Guests working together while this device is offline (#135).

A link is for one person: the relay pairs one guest per meeting, so a second
browser holding the same link waits until the first leaves. Several people on
one file each get a link of their own; they are served at once, and each
hears of the others' saves.
