# Workspace Protocol

The specification and reference implementation of Workspace's peer-to-peer
layer: how a folder of documents syncs between people's devices without a
server holding it, who may read and change it, and how it is addressed.

Built on [Hypercore, Autobase and Hyperswarm](https://github.com/holepunchto)
for data and connections, and [UCAN 1.0](https://github.com/ucan-wg/spec) for
permissions.

**Pre-alpha.** The code works and is tested, but it has had no security
review, the packages are not published, and formats and wire protocols change
without notice.

## The two ideas that matter

### The folder is the unit

A `.workspace` is a normal folder. Documents sit in it as plain files that any
editor opens. A hidden `.workspace/` directory inside holds what sync needs:
a manifest signed by the workspace's root key, a sealed envelope for each
invited device, and the encrypted logs. Copying the folder copies the
workspace, history included.

The documents themselves are not encrypted on disk: whoever is handed a copy of
the folder can read them. Only a device with an envelope can open the logs.

### `workspace://` is the address

```
workspace://v1/<id>                   the workspace
workspace://v1/<id>#invite=<code>     an invite to it
```

The id is the workspace's root public key. The plain address grants nothing: a
device opening it needs a grant already made for it, or asks to join. An invite
link is a secret, and lets in whoever holds it.

## What it does

**Sync.** Each writing device appends to its own log, and Autobase orders all
of them the same way on every device, including work done offline. Every entry
records which device wrote it. Entries are bytes to these packages; the
application decides what they mean.

**Documents, tables and files.** In the Workspace app, a document entry holds
the whole document. When two devices edit it without seeing each other's
change, the later one in the agreed order takes the path and the other is kept
beside it as a conflict copy. A `.table` entry holds only what changed, and
every device replays those changes in order. Images and other files, up to
256 MiB, go in a separate encrypted log on the device that adds them, with a
reference in the main log.

**Permissions.** Every grant is a UCAN delegation that chains back to the
workspace's root key. Admitting a member, changing a role, becoming a writer or
making a share link is a signed invocation, and every device checks it against
that chain before applying it. A member is a Collaborator, who reads and
writes, or a Viewer, who reads (`editor` and `viewer` in the code).

**Joining.** A device gets in by an invite link (one use and seven days unless
set otherwise), by asking (both people compare a six-digit code and an admin
accepts), or by its ID. A member checks each connection before replicating
anything over it.

**Removal.** Revoking a member ends its connections as each device learns of
it, and its later writes are refused. What it already received stays with it.

**Encryption.** Connections are encrypted end to end with Noise. The document
and file logs are encrypted wherever they are kept, with one key for the whole
workspace, which each envelope seals to one device.

**Share links.** A live share opens a file or folder in a browser, to view or
to edit, with no account and no membership. Any member device online serves it
through a relay. No server keeps a copy, and the link works only while a member
is online. Each link is for one person. A form link is for many: they see a
form's questions and add an answer, and nothing else of the table. The browser
side is a library here; the page itself is not in this repository.

**The relay.** Two devices that can't connect directly, or a browser and a
device, meet at a relay that passes encrypted bytes it can't read. It runs as a
plain Node process or on Cloudflare Workers, and anyone can run one.

**Actions.** Small sandboxed functions kept in a Markdown, JSON Canvas or
`.table` document. An action reaches the network or a file only through its
host, within what it declares and the device has granted. The engine is in Rust.

## What it doesn't hide

This is about owning data, not about anonymity. Peers, the DHT and any relay
see IP addresses and when devices are online. Anyone with a workspace's address
can find its devices on the network, though not read from them. See the
[threat model](./docs/security/threat-model.md).

## Quick start

Needs Node 22.6 or later, and npm.

```sh
git clone https://github.com/workspace-sh/workspace-protocol.git
cd workspace-protocol
npm install
npm run typecheck
npm test -w @workspace.sh/workspace
```

`npm test` runs every package. The tests for `@workspace.sh/actions` also need
the Rust engine's [Node binding](./crates/actions-node/README.md) built first.

Two demos that stay on the local machine:

```sh
# Three members and an outsider, over in-process pipes
npm run demo:acme -w @workspace.sh/p2p-spike-node

# Create, invite, open and sync with the SDK, over a private DHT
npm run demo:workspace -w @workspace.sh/p2p-spike-node
```

### Using the SDK

```ts
import { createRuntime } from '@workspace.sh/p2p-runtime/node';
import { Workspace } from '@workspace.sh/workspace';

// The device that makes the workspace. Seeds are 32 random bytes the app keeps.
const ws = await Workspace.create({
  createRuntime, folder: 'Acme.workspace', storage: 'store-a', rootSeed, identitySeed,
});
await ws.write(new TextEncoder().encode('hello'));
await ws.invite(otherDid);

// Another device, given a copy of the folder.
const other = await Workspace.open({
  createRuntime, folder: 'Acme.workspace', storage: 'store-b', identitySeed: otherSeed,
});
other.on('change', async () => console.log(await other.entries()));
```

Without a `bootstrap` option, both devices use the public Hyperswarm DHT.

## How the layers fit

| Layer | Package |
|---|---|
| Sharing application: holds share links open and serves them | `@workspace.sh/share` |
| Workspace: create, join, write, members, live shares | `@workspace.sh/workspace` |
| Manifest, envelopes, grants, invites, revocations | `@workspace.sh/portable-bootstrap` |
| UCAN delegations, invocations and revocation | `@workspace.sh/ucan-boundary` |
| Logs, swarm, relay client, encryption, `did:key` | `@workspace.sh/p2p-runtime` |

The relay stands apart: devices and browsers connect to it, and it depends on
none of these.

## Repository layout

```
packages/
  p2p-runtime/         Hypercore, Autobase and Hyperswarm behind one interface
  ucan-boundary/       every call to the UCAN library
  portable-bootstrap/  what goes in .workspace/, and how access is delivered
  workspace/           the SDK, and the live share library (src/share/)
  share/               the sharing side of live share, also a command line
  relay/               the blind relay, for Node and Cloudflare Workers
  actions/             runs actions on a host
  ops/                 a private page showing what a relay operator's Cloudflare
                       services carried and cost
crates/
  actions/             the actions engine
  actions-http/        its HTTP client and rules
  actions-node/        its Node binding
  actions-ffi/         its C interface, with a Swift wrapper
apps/
  node/                the demos
  macos/native/        the React Native macOS module that starts the Node child
  macos-probe/         a Swift check of the same path
docs/                  the specification
docker/, scripts/, spikes/   container files, the pre-commit hook, experiments
```

## Status

| Built | |
|---|---|
| Runtime | Node directly; macOS through a Node child process; iOS and Android through a Bare worklet |
| Sync | Many writers, offline edits, files, a portable copy of the logs in the folder |
| Access | Roles on the whole workspace, invites, requests to join, linked devices, revocation |
| Sharing | View, edit and form links, served by members who are online |
| Relay | Node and Cloudflare Workers, with no authentication of who uses it |
| Actions | The engine, its Node, C and Swift bindings, and the host package |

| Designed, not built in this repository | Where |
|---|---|
| Merging inside a document: Markdown by block, canvas by node | [ADR 0002](./docs/adr/0002-autobase-merge-strategy.md) |
| Roles on a folder or file, and on `.table` rows and columns; transferring ownership | [Roles and sharing](./docs/permissions/roles-and-sharing.md) |
| SDK calls to make someone an Admin or Manager (their grants are already honoured) | [Roles and sharing](./docs/permissions/roles-and-sharing.md) |
| Changing the workspace key or topic when someone is removed | [Permissions model](./docs/permissions/permissions-model.md) |
| Recovering an identity after losing every device | [Identity recovery](./docs/permissions/identity-recovery.md) |
| Opening a place inside a workspace from its address, and relay hints in it | [URI scheme](./docs/format/uri-scheme.md) |
| The archive form of a workspace, and its policy file | [Workspace format](./docs/format/workspace-format.md) |
| Finding peers on a local network without the DHT | [Discovery layers](./docs/network/discovery-layers.md) |
| Finding a workspace by domain name | [Discovery](./docs/network/discovery.md) |
| Actions that belong to a whole workspace | [Actions](./docs/actions/README.md) |
| Lighthouse | [Lighthouse](./docs/lighthouse/README.md) |

A **Lighthouse** is an always-on peer that a workspace's owner chooses to
invite, so the workspace can be reached while everyone's devices are asleep. It
would hold the encrypted logs without the key to read them, have no authority
of its own, and be something anyone can run. Until one exists, a change reaches
a device only while another device that has it is online.

Two known gaps: the runtime does not run in a browser or on Windows (both are
stubs), and a view or edit link's page can check that the device answering is a
member, but does not unless told to (see
[live share](./docs/network/live-share.md)).

## Documentation

[`docs/`](./docs/README.md) is the specification, with an index per subject:
[principles](./docs/principles.md), [format](./docs/format/README.md),
[sync](./docs/sync/README.md), [network](./docs/network/README.md),
[permissions](./docs/permissions/README.md),
[security](./docs/security/README.md),
[Lighthouse](./docs/lighthouse/README.md),
[actions](./docs/actions/README.md) and
[decisions](./docs/adr/README.md).

The `.table` format has its own repository,
[`table-file-format`](https://github.com/workspace-sh/table-file-format).

## Contributing

[`AGENTS.md`](./AGENTS.md) has the rules for anyone changing this repository:
it is public, so no secrets and no personal information.

## Licence

[Apache-2.0](./LICENSE).
