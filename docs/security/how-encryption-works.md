# How encryption works today

A starting point for a security reviewer: what the code does at commit
`a6eaf57`, where to read it, and where it stops. The design documents
([permissions model](../permissions/permissions-model.md),
[threat model](threat-model.md), [risks](risks.md),
[key storage](../permissions/key-storage.md)) say what we intend. This page
says what is built, and every claim names the code it comes from.

Each section is marked:

- **Built**: in this repository and used by the apps.
- **Partly built**: some of it is in the code; what isn't is said.
- **Designed only**: written down, not in the code. Its issue is linked.

Paths are under `packages/`.

## Contents

1. [Primitives](#1-primitives)
2. [Identities and keys](#2-identities-and-keys)
3. [The workspace's logs](#3-the-workspaces-logs)
4. [Joining and key delivery](#4-joining-and-key-delivery)
5. [Roles, grants and the gate](#5-roles-grants-and-the-gate)
6. [Removing a member](#6-removing-a-member)
7. [Forms](#7-forms)
8. [Share and form links](#8-share-and-form-links)
9. [What the relay sees](#9-what-the-relay-sees)
10. [Where to look first](#10-where-to-look-first)

## 1. Primitives

**Built.** Everything is libsodium through `sodium-universal` (native in
Node and on devices, `sodium-javascript` in browsers), plus the Holepunch
stack's own use of it.

| Use | Construction | Code |
|---|---|---|
| Identity and signing | Ed25519 key pairs from a 32-byte seed (`hypercore-crypto.keyPair(seed)`) | `p2p-runtime/src/did.ts` `keyPairFromSeed` |
| Symmetric sealing | `crypto_secretbox_easy` (XSalsa20-Poly1305), a random 24-byte nonce prepended | `p2p-runtime/src/seal.ts` `seal`, `open` |
| Sealing to a device | `crypto_box_seal` (X25519 with an ephemeral key, XSalsa20-Poly1305), Ed25519 keys converted to Curve25519 | `p2p-runtime/src/wrap.ts` `wrap`, `unwrap` |
| Key ids, derived keys | SHA-256 and BLAKE2b (`crypto_generichash`) under fixed context strings | `workspace/src/keys.ts` `keyId`, `workspace/src/share/guest-key.ts` |
| Transport | Hyperswarm's secret stream: a Noise handshake that authenticates each side's static Ed25519 key, then an encrypted stream | Holepunch `hyperswarm`, `@hyperswarm/secret-stream` |
| Capabilities | UCAN 1.0 delegations and invocations, signed with Ed25519, in DAG-CBOR containers | `ucan-boundary/src/index.ts` (on `iso-ucan`) |
| Log encryption | Hypercore's block encryption, given a 32-byte key per log | Holepunch `hypercore`, `autobase` |

A device identifies as `did:key:z6Mk…`: the multibase form of its Ed25519
public key.

## 2. Identities and keys

**Built**, apart from storage, which each app does (see below).

| Key | Made | Held by | What it does |
|---|---|---|---|
| **Device identity** | A 32-byte seed, made on the device | That device | Signs UCANs and the Noise handshake; receives sealed keys (`wrap`) |
| **Workspace root** | An Ed25519 pair, at creation | The Owner's device | The root of every delegation chain. The workspace's id is its public key |
| **K0** ("K0_org") | 32 random bytes, at creation (`workspace/src/index.ts`, in `create`) | Every member's device | Encrypts the data log and blob logs as a whole (section 3) |
| **Content keys** | 32 random bytes, per scope and epoch | Whoever the scope's `key` records box it to | Seal what each document entry says (section 3) |
| **Form sealing pair** | An Ed25519 pair per form, per epoch of the key covering its table | Its seed is sealed under that covering key | Form entries are sealed to it (section 7) |
| **Invite key** | A 32-byte seed per invite | Whoever holds the invite link | Claims the invite once (section 4) |
| **Link guest key** | BLAKE2b-256 keyed with the making device's identity seed, over a label and the share id | Whoever holds the share link | Authenticates the link's visitor (section 8) |

**Storage.** This repository takes seeds as arguments and stores none of
them. Where each app keeps them is in
[key-storage.md](../permissions/key-storage.md): Keychain on Apple
platforms, Keystore on Android, and on Linux, today, `0600` files (the
Secret Service is planned). Each app's own code is the authority for what
it does.

## 3. The workspace's logs

**Built.** A workspace is an Autobase: one multi-writer data log, plus a
blob log per device for binary content.

**Two layers.**

1. **K0 over everything.** The data log is opened with K0 as Autobase's
   `encryptionKey`. Each blob log is wrapped in `encryptedLog`
   (`p2p-runtime/src/encrypted-log.ts`), which `seal`s each block under K0.
   What replicates and what is stored is ciphertext to anyone without K0.
   Every member holds K0, because `apply` must read every block to build
   the shared view.
2. **Content keys inside.** A document entry is sealed again under the
   *narrowest* content key that covers every path it touches: a file's, a
   folder's, a group's, or the root's (`workspace/src/keys.ts` `sealBlock`;
   `workspace/src/index.ts` `write`; `workspace/src/access.ts`
   `keyForWrite`). The block is `0xb1 ‖ header length ‖ header JSON ‖
   sealed entry`. The header is readable to anyone holding K0: it names the
   paths and the key's scope, epoch and id. **Holding K0 alone opens no
   document.** Blobs written under a path's key are sealed again in the same
   way.

**Key records.** A content key is minted in a `key` record in the log: its
scope, epoch, id, and *boxes*. A box is the key either sealed to one device
(`to`, `wrap`) or sealed under another key the reader already holds
(`under`, `seal`). The id is a SHA-256 of the key under a fixed context, so
a box that opens to any other key is ignored (`openKeyring`). A device
opens what it can, repeating until nothing more opens.

**Which key a writer uses.** The lowest id at the highest epoch it holds
for the scope (`Keyring.current`). Two devices minting the same epoch at
once still agree. A key is minted only at the next epoch for its scope or at
the newest one; `apply` refuses one further ahead.

**Every device checks every block.** A block whose writer may not edit all
of its paths is dropped by every device in `apply`, not only by the reader.

## 4. Joining and key delivery

**Built.** Three ways in, one envelope.

**The envelope** (`portable-bootstrap/src/index.ts` `createEnvelope`,
`consumeEnvelope`) is a UCAN chain (root → … → recipient, one delegation
per command the role carries) plus K0 sealed to the recipient's DID
(`wrap`). Delegations expire after one year by default
(`defaultExpiration`). It reaches the recipient by one of two carriers:

- **Live:** the key delivery log (`portable-bootstrap/src/key-delivery.ts`),
  a replicated log every member holds. Each block is one envelope addressed
  to one DID. The recipient scans for its own.
- **Offline:** a bundle of envelopes in a folder (`createBundle`).

**1. Invite link.** `workspace://v1/<id>#invite=<seed>`, the seed in
z-base-32 (`portable-bootstrap/src/invites.ts`). The invite is a UCAN
delegation of `/workspace/manage/members/invite` to a key made for it, its
policy fixing the role and its `exp` the expiry. The link carries only that
key's seed. Claiming is an invocation signed with the seed and naming the
claiming device. An admin checks it as any invocation: the chain to the
root, the policy, revocation and replay. Holding the seed is the whole
claim. What limits it is its role, its expiry, a claim count each admin
keeps by the delegation's CID, and taking it back with `/ucan/revoke`. The
seed is in the URL fragment, so a browser never sends it to a server.

**2. Asking to join** (`portable-bootstrap/src/requests.ts`). A device with
no grant asks an admin over a connection that has *not* passed the gate.
Both screens show a six-digit code, and the people compare it over a channel
they already share. The code is 20 bits, so the exchange commits first: the
joiner sends SHA-256 of its nonce, the admin sends its nonce, then the
joiner reveals. Neither side can grind for a matching code. The asker's
display name is shown as their claim, never trusted.

**3. Grant records on the DHT** (`portable-bootstrap/src/grants.ts`). A
device holding only `workspace://v1/<id>` finds its envelope in a DHT index
signed by the root and stored under the root key. Each grant record is
encrypted under SHA-256 of a context, the root key and the device key. This
stops someone who knows only the workspace id from listing its devices. It
does not hide a grant from someone who already knows both public keys, and
the envelope inside is sealed to the device anyway.

**The welcome** (`portable-bootstrap/src/welcome.ts`). After a new device's
proof passes the gate, a member sends it the manifest and the root's
attestation. The device checks both against the root its link named before
using them.

## 5. Roles, grants and the gate

**Built.**

**Roles** are sets of UCAN commands (`ROLE_COMMANDS`):

| Role | Commands |
|---|---|
| Admin | `/workspace` |
| Manager | `/workspace/manage`, `/workspace/files` |
| Editor | `/workspace/files` |
| Viewer | `/workspace/files/read` |

A grant limited to a folder or a file carries a UCAN policy on `.path`
(`workspace/src/keys.ts` `pathPolicy`). An Admin or Manager gives only what
its own chain covers, extended by one link. A person's other device gets a
powerline delegation (no subject), so it holds what the person holds.

**The gate** (`portable-bootstrap/src/membership.ts`). Encryption keeps a
non-member from reading; the gate keeps them from connecting. A connecting
peer presents an invocation of `/workspace/files/read/connect` with its
membership chain as proofs. The Noise handshake has authenticated its key,
so the invocation must be signed by that key, name the accepting peer as
executor, expire within a minute, and never have been seen before. Only
then does replication start.

## 6. Removing a member

**Partly built.** This is the area to read most carefully.

**What happens** (`workspace/src/index.ts` `revokeMember`;
`portable-bootstrap/src/revocations.ts`):

- The Owner's device publishes a UCAN `/ucan/revoke` of each delegation the
  root gave the member, by CID, on the key delivery log. Any device the
  member vouched for falls with it, since its chain passes through the
  revoked delegation. A revocation is never withdrawn.
- Members refuse the device at the gate from then on, and close its open
  connections as each one reads the record. A member that hasn't read it
  yet still serves the device until it does.
- **Content keys move on, lazily.** After a removal, the next write under
  any scope the removed device held first mints a new epoch of that key,
  boxed to those who remain (`workspace/src/access.ts` `needsNewEpoch`).
  What is written afterwards is sealed under keys the removed device never
  receives. Older epochs stay readable to those who held them, and a
  member of the whole workspace who joins later is given every epoch of the
  root's key, so it reads what was written before the removal too.

**What it does not do:**

- It does not recall what already replicated. Whatever reached the device
  stays on it ([threat model](threat-model.md), "Forward-only revocation").
- **K0 is not rotated.** A removed device keeps K0, so it can still decrypt
  the outer layer of any log blocks it obtains later (block headers: paths,
  key ids), though not the entries inside. Rotating K0 is designed, not
  built (#5, #17).
- An older build that doesn't know the revocation record keeps admitting the
  device until its delegation expires (one year by default).

## 7. Forms

**Built.**

**Inside a workspace** (`workspace/src/forms.ts`). A `form` record publishes
a table's form view: where its definition is (a value for every member), who
may send, and the form's sealing key. The sealing key is an Ed25519 pair whose seed is sealed under the
content key covering the table's path, so exactly the table's readers can
open entries. A `form-entry` record is the sender's own invocation of
`/workspace/files/submit`. Its content travels beside it, sealed to the
form's public key (`keys.ts` `sealBlockTo`: a fresh key boxed to each
reader). A sender needs no key of the table's. When the covering key moves
to a new epoch, publishing the form again makes a new pair; readers keep
the old ones.

**From a form link** (`workspace/src/share/form-*.ts`): see section 8.

## 8. Share and form links

**Built.** Links are written in z-base-32 and carry their secrets in the
URL fragment (`workspace/src/share/link.ts`; workspace ids:
`workspace/src/link-id.ts`).

**A share link** carries the relay to meet at, the sharing device's public
key, the guest's 32-byte key seed and the share's id. Whoever holds it is
the guest. The rest (what it covers, the access, the expiry, the signed
grant) comes over the connection once the guest's key is proven.

- The guest key is derived, not random (`share/guest-key.ts`): BLAKE2b-256
  keyed with the making device's identity seed. Only that device can make
  the same link again. Other members see the guest's public key in the
  record, so they can serve the link and turn it off, but can't open it.
- The grant (`share/grant.ts`) extends the sharing member's own chain to the
  guest's key: `/workspace/files/read`, plus `/workspace/files/edit` for an
  edit link, each naming the share in its policy rather than a path. It
  never includes `/workspace/files/share`, so a guest can't share onward.
- Serving (`share/serve.ts`). The guest's connection is a Noise stream to
  exactly the guest's key. It is never handed to the gate or to replication,
  so a guest never touches the workspace's logs or keys. Every request is an
  invocation checked again: the chain to the root, the policy, revocation,
  expiry and replay, and that the share is still on and covers the path.
- The guest's side (`share/guest.ts`) is the web page at the share site. It
  reads files from the serving member, one request at a time, and keeps
  nothing.

**A form link** carries the workspace's root public key, the link's seed and
the share id. It is public: anyone with it may answer.

- The visitor checks that the grant it is sent leads back to that root
  (`share/form-grant.ts`). The grant delegates `/workspace/files/read/form`
  and `/workspace/files/edit/add` to the link's key. The visitor's page
  makes its own key, and the link's key delegates the add command to it, one
  hop only.
- Serving (`share/form-serve.ts`, `share/form-wire.ts`). One channel, one
  request per connection, size limits, and a fixed list of refusal reasons.
- **The serving member receives the visitor's answer in the clear inside the
  Noise stream.** Any member may serve a form link. What it then writes is
  up to the application (`FormHost.add`), which is outside this repository.

## 9. What the relay sees

**Built.** The relay (`relay/src/core.ts`, deployed by
`relay/src/cloudflare.ts`) pairs WebSockets by a 32-byte meeting key and
passes binary frames it can't read. The devices run the same Noise
handshake inside, and for workspace connections the same gate.

**What it can see:** client IP addresses, meeting keys, connection times,
frame sizes and timing, and how meetings end. It stores only a served key's
waiting meetings while they wait, plus optional daily counts of how
meetings ended. A per-address connection cap can be turned on.

**Meeting keys:**

- *Between two devices:* derived from an X25519 exchange of their identity
  keys and the current hour (`p2p-runtime/src/relay.ts`). Only those two
  can compute it, and it changes hourly, so the key alone doesn't link one
  hour's meetings to the next. Addresses still can.
- *For a link:* derived from the link's seed. Members wait under it to
  serve; the visitor reaches it. The relay can't derive the seed from it.

**What it can't do:** read content, or impersonate a device. Every
connection authenticates the other end's key with Noise. It can refuse
service, delay or drop traffic, and observe metadata.

## 10. Where to look first

Where we think the risk is highest:

1. **The share page's code.** Link secrets live in the URL fragment, and the
   page that reads them is served from the share site. Whoever can change
   what that site serves can read every link opened there.
2. **Form-link answers** are plaintext to whichever member serves the link
   (section 8). Check what the application does with them.
3. **Removal is forward-only and K0 is never rotated** (section 6).
4. **Clock use.** Invocations expire within a minute, forms check `closes`
   against the time an entry claims, and delegations last a year by default.
5. **Parsers of untrusted input:** block headers (`keys.ts` `readBlock`, 16
   KiB cap), key records (`readBoxes`), UCAN containers (`ucan-boundary`),
   the share and form wire protocols.
6. **Hypercore block encryption** is Holepunch's. We rely on it without
   wrapping it, except for the blob logs.

Open design issues: #5 (permissions epic), #10 (topic-layer auth), #17
(identity recovery and key rotation), #26 (transparent log encryption),
#167 (field-level encryption).
