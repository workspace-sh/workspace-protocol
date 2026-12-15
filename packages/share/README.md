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
| Grant | `@workspace.sh/workspace/share` (`grant.ts`: `issueGuestGrant`, `checkGuestRequest`), on `@workspace.sh/ucan-boundary` |
| File service, one connection | `@workspace.sh/workspace/share` (`serve.ts`) |
| The guest's side, `connect(link)` | `@workspace.sh/workspace/share/guest` |
| Relay client | `@workspace.sh/p2p-runtime/relay` |

## How a share works

1. Making a share makes a key for its guest and a UCAN grant to that key:
   `/workspace/files/read`, and `/workspace/files/edit` for an edit link,
   with the share's id in the policy and the expiry. The link carries the
   relay, this device's public key, the guest key's seed, the grant and a
   random 32-byte meeting key, in the fragment (`#share=…`), which a browser
   never sends to a server.
2. This device waits at the relay under the meeting key (`/v1/serve`). The
   browser connects under the same key over a WebSocket (`/v1/reach`), and
   the relay pairs them.
3. Both run the Noise handshake end to end, so the relay passes bytes it
   cannot read. This device checks the browser holds the guest key, and the
   browser checks this device proves it may give what the link gives.
4. Each request is a UCAN invocation signed by the guest key, naming the
   share and the path. This device checks it on every request: the chain,
   the policy, expiry, revocation and replay, then that the share is still
   on, the path is one the share covers, and a write comes from an edit
   grant. A workspace's `.workspace` folder is never served.
5. The connection is a share connection only. It is never handed to the
   workspace's gate or to replication, so a guest key cannot reach a
   workspace's logs or keys.

When the share is turned off or expires, the browser is told why. When this
device goes away, the browser keeps trying while the page is open: after
1 s, then doubling to every 30 s.

## Run it

```sh
npm start -- <folder> --relay wss://relay.example [--path notes/plan.md] [--edit] [--for 2h] [--web https://web.example/]
```

It prints the link and serves it until stopped.

## Not yet

- A single-file `.table` is served as the file it is, not in its folder form.
- Guests working together while this device is offline (#135).

A link is for one person, who may have it open in several windows: this
device serves up to 8 connections per link at once (`WINDOWS`). Several
people on one file each get a link of their own; they are served at once, and
each hears of the others' saves.
