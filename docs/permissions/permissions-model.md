# Permissions Model — Hypercore + UCAN + Autobase

The technical design for Workspace's P2P permission model. This is the
spike-side companion to
[`table-file-format/docs/PERMISSIONS.md`](https://github.com/workspace-sh/table-file-format/blob/develop/docs/PERMISSIONS.md),
which is the consumer-facing view. This document captures the
underlying cryptographic and protocol choices.

**Status:** design + partial implementation. Built
(`@workspace.sh/p2p-runtime`, `@workspace.sh/ucan-boundary`,
`@workspace.sh/portable-bootstrap`): the wrap primitive, the UCAN
boundary (UCAN 1.0 through `iso-ucan`), root attestation, bootstrap
envelopes, the live key delivery log (#9), transparent log
encryption, and the connection-time membership gate with its
revocation check (#10), revocation blocks, and the Autobase multi-writer
base (#11, `packages/workspace/src/base.ts`). Still to build: rotating
the workspace key and the discovery topic when someone leaves (#10), per-tier
keys, and the per-entity merge decided in
[ADR 0002](../adr/0002-autobase-merge-strategy.md) (#12). Tracked in
[issue #5](https://github.com/workspace-sh/workspace-protocol/issues/5).

---

## Goals

- Encrypt data at rest and in transit, with **per-tier** access within a
  single document (e.g. an employee's salary and team name in the same
  record, readable by different sets of peers).
- Distribute keys peer-to-peer with **no required third-party
  infrastructure**. Self-hosted relays for NAT traversal are acceptable
  and expected; data and key paths must not require them.
- Support **multi-writer collaboration** (Alice edits her own contact
  info; HR edits salary; manager edits notes) without a central writer.
- Support **forward-only revocation** honestly. Once a peer has received
  and decrypted data, that exposure is accepted; revocation prevents
  access to future data.
- Stay **standards-aligned** for identity and capability tokens:
  `did:key:z6Mk…` ed25519, UCAN delegation, IETF MLS as an upgrade path.

---

## Two layers of keys

Every document uses two unrelated kinds of cryptographic key. Conflating
them is the most common source of confusion in this design.

### Layer 1 — Hypercore writer keypair (ed25519)

- Generated when the log is created
- **Public half** = the log's 32-byte address; the discovery handle
- **Secret half** = held only by the writer; signs each appended block
- Replication: peers exchange blocks based purely on the public address;
  no content inspection
- Determines **who can write** and **how the log is discovered**

### Layer 2 — symmetric encryption keys (`K0`, `K1`, `K2`, …)

- Independent of the Hypercore keypair
- AES-256 (or equivalent) symmetric keys
- Used to encrypt the *contents* of blocks before they're appended
- Multiple tiers coexist in one log: different fields encrypted with
  different keys
- Distributed peer-to-peer via UCAN delegation + wrapped key blobs
- Determines **who can read what**

A block on disk:

```
[ block header — signed with Hypercore writer secret key ]
[ block body   — ciphertext( contents, encrypted with K_n ) ]
```

Replication checks the signature. Decryption uses the symmetric key.
**Two independent gates.**

**Layer 2 has two levels** (workspace-protocol#186):

- **`K0_org`, the log key.** It encrypts the whole log, so every member holds
  it: `apply` reads every block to decide who may do what. It opens no
  document.
- **Content keys.** Each document entry is sealed again
  (XSalsa20-Poly1305, `seal.ts`) under the key of the scope that covers it,
  and its block carries an open header naming that key. A content key is
  minted in a `key` record in the log and reaches each holder in a box
  sealed to that holder's device. Today there is one scope, the workspace
  root's, which every whole-workspace role holds; a folder's, a file's and
  a group's follow the same record
  ([`roles-and-sharing.md`](./roles-and-sharing.md) § Content keys).

---

## Multi-writer — Autobase

A single Hypercore has exactly one writer. The employee database
requires multiple writers; this is what **Autobase** is for.

- Each contributing peer keeps their own Hypercore log of edits
- The "document" is a *merged view* computed locally on every peer
- Conflict resolution is configurable (LWW by timestamp, custom, or
  CRDTs on top)

```
Alice's edits  → Hypercore A  ┐
HR's edits     → Hypercore H  ├── Autobase merge → "Alice's current record"
Manager's edits→ Hypercore B  ┘
```

Encryption tiers still apply: each writer encrypts their fields with
the appropriate `K_n` before appending to their own log.

Autobase is part of the Holepunch stack, in production at Keet. Same
DHT, same Hyperswarm, no central server. Built in this repo: a workspace
is an Autobase base (`packages/workspace/src/base.ts`). Per-tier keys are
not: the base is encrypted with `K0_org` as a whole.

---

## Key distribution — UCAN + wrapped keys

UCAN delegations and the symmetric keys they authorise are *two
different artefacts*. Conflating them is the second most common source
of confusion in this design.

### What UCAN carries

A signed capability token:

> *"Issued by `did:key:zABC…` (admin), the peer `did:key:zXYZ…` (new
> employee) is authorised to access resource `<log-address>` at tier
> `K1`."*

UCANs are short-lived, chainable, verifiable offline. They carry
**authorisation**, not the key itself.

### How the symmetric key actually arrives

Delivered as a **wrapped key blob**: the key material encrypted to the
recipient's ed25519 public key via X25519 ECDH. Only the recipient's
matching secret key can unwrap it.

Each delivery is one self-contained payload:

```
{
  ucan:        <signed delegation token>,
  wrapped_key: <symmetric key, sealed to recipient's public key>,
  resource:    <hypercore log address this key applies to>
}
```

### Two carriers — bundled envelopes and the live key delivery log

The same payload shape travels two ways, picked by context:

#### Carrier 1 — Bundled envelopes (offline first-contact)

Inside the `.workspace` bundle itself: `.workspace/envelopes/` holds
one envelope per intended recipient, sealed to their DID. When the
bundle is delivered offline (USB stick, AirDrop, email attachment,
even just dragged into a shared folder), the recipient's app finds
their envelope locally and unwraps the keys without needing to be
online with the original sender.

Implemented in `@workspace.sh/portable-bootstrap`. Used when:

- Inviting a new member who is not yet on the swarm
- Distributing a workspace snapshot via offline channels
- First-contact delivery, where neither sender nor recipient may be
  online simultaneously

See [`workspace-format.md`](../format/workspace-format.md) for the on-disk
shape.

#### Carrier 2 — Live key delivery Hypercore log (steady-state churn)

A "key delivery" Hypercore log replicated to every workspace member.
Each block is one delivery payload addressed to one peer's DID. New
invites, key rotations, and ongoing membership changes ride this
channel. Peers scan from their last-seen position for blocks
addressed to them, unwrap, and ignore the rest.

```
Key delivery Hypercore log (replicated to all org peers):

Block 0: { kind: "workspace/key-delivery@1", envelope: { recipient: zABC…, ucan, wrappedKey, … } }
Block 1: { kind: "workspace/key-delivery@1", envelope: { recipient: zDEF…, ucan, wrappedKey, … } }
Block 2: <revocation block — see Revocation below>
...
```

Each block is a tagged record. The `kind` tag lets the log carry more
than key deliveries later (revocation blocks the obvious next variant);
scanners skip records of a `kind` they don't recognise. The `envelope`
is byte-identical to a bundle envelope — same `createEnvelope` produces
it, same `consumeEnvelope` validates and unwraps it.

**Implemented** in `@workspace.sh/portable-bootstrap`
([#9](https://github.com/workspace-sh/workspace-protocol/issues/9)):
`publishDelivery(log, envelope)` appends; `scanDeliveries(log, {selfDid,
selfSecretKey, rootDid, fromCursor})` reads from a cursor, returns the
deliveries addressed to this peer (validated + unwrapped) plus a new
cursor to resume from. A block that fails validation routes to an
`onError` callback rather than aborting the scan — deliveries arrive
over time and one bad block shouldn't blind a peer to the rest.

Used when:

- An admin invites someone after the workspace is already live
- Tier keys rotate (e.g. after a departure)
- Existing members need new envelopes (a new tier is created, an
  existing tier's key is rotated)

**Where deliveries live now.** The key delivery log has one writer: the
device that created the workspace, which holds the root key. An Admin or
Manager can admit people and change roles from its own device, so its
deliveries can't go there. They go in the workspace's base instead, the
multi-writer log every member already replicates, as a system record:

```
{ t: "deliver", envelope: "<base64 of the key-delivery block above>" }
```

A writer's device appends it as any record; an Admin's or Manager's device
that isn't a writer yet appends it optimistically, as it does its other
managing records. Every
device's `apply` keeps one only when the envelope's chain verifies to the
workspace's root, its recipient is a current member that was not removed, it
gives exactly the role the log gives that member at that point, and its issuer
manages and reaches that role. A member's device takes up the newest grant
addressed to it, from the base or, for a workspace made before deliveries
moved, from the key delivery log, and only one sealed with the workspace's
key and whose chains still hold. The root's device publishes each delivery
on the key delivery log as well, for members on builds that read only that
log, and the log still carries revocation blocks (below).

#### Properties shared by both carriers

- Sender and recipient never need to be online simultaneously
- No central infrastructure — both rest on Hypercore replication
- Wrapped key blobs are tiny (~100 bytes each)
- Same `wrap` primitive, same UCAN format, same validation rules

The choice of carrier is transport-only. The payload, the
cryptographic guarantees, and the recipient's local handling are
identical.

---

## Worked example — 54-person org

> 1 admin, 3 managers, 50 employees, with HR as a separate role.

### Keys

```
K0_org         — 1 key,  all 54 people hold it
K1_<manager>   — 1 key per manager, 3 total
K2_<employee>  — 1 key per employee, 50 total
─────────────────────────────────────────────
54 symmetric keys
```

Admin is the peer who issued all the others; "admin" is a role, not a
separate key tier.

### Who holds what

| Role     | Keys held                          | Can read                                                        |
|----------|------------------------------------|-----------------------------------------------------------------|
| Admin    | `K0_org` + all `K1`s + all `K2`s   | Everything, for everyone                                        |
| Manager  | `K0_org` + `K1_<self>`             | Public info (everyone's) + sensitive info (own reports only)    |
| Employee | `K0_org` + `K2_<self>`             | Public info (everyone's) + own private info                     |
| HR       | `K0_org` + all `K2`s               | Public info (everyone's) + private info (everyone's)            |

### Lifecycle events

**New employee joins:**
1. Admin issues UCAN+wrapped-`K0_org` to new employee → key delivery log
2. Admin issues UCAN+wrapped-`K2_<new_employee>` to new employee
3. Admin issues UCAN+wrapped-`K2_<new_employee>` to HR

Three UCANs, three wrapped keys. New employee's manager already holds
the relevant `K1` — no extra work there.

**Manager leaves:**
1. Rotate `K1_<departing_manager>` — generate `K1_v2` for future writes
2. Issue UCAN+wrapped-`K1_v2` to the replacement manager (and admin)
3. Drop the departing peer from the Hyperswarm topic (topic-layer
   revocation, see below)
4. Historical tier-1 blocks remain encrypted with the old `K1` — the
   departing manager still has the old key on their device but no
   forward access

**Employee leaves:**
1. Optionally rotate `K2_<departing_employee>` for new HR members later
2. Drop them from the Hyperswarm topic
3. Their device retains historical keys; this is the accepted contract

---

## Revocation — two levers

Revocation is forward-only at every layer. What an ex-peer already
received cannot be unsent. The design provides two independent levers
to control what they receive next.

### Lever 1 — Encryption-layer

**Not built yet.** Revoking a member does not rotate any key today.

- The departing peer's UCAN is invalidated.
- The affected symmetric key is **rotated for future writes**. New
  blocks use a fresh key, distributed via the key delivery log.
- Past blocks remain encrypted with the previous key — Hypercore is
  append-only; we cannot "re-encrypt history."
- The departing peer retains the old key locally; can still decrypt
  historical blocks they had previously replicated; cannot decrypt any
  new writes.

### Lever 2 — Topic-layer

Even without decryption, a peer who knows the Hypercore public
addresses and the Hyperswarm topic identifier can:
- Connect to the swarm
- Observe block arrival timing, log lengths, write patterns
- Identify writers (with Autobase)

To close this lever:
1. Drop the departing peer from the Hyperswarm topic via connection-time
   authentication — org peers reject connections from peers that cannot
   present a current valid UCAN proving org membership.
2. Rotate the topic identifier alongside `K0_org` on departure to
   invalidate the discoverability path entirely.

**Encryption alone is not sufficient for full post-departure revocation.
Topic membership is the second lever** — network-layer access, distinct
from encryption-layer access.

**Implemented (#10).** Connection-time authentication works end-to-end:

- The runtime derives its Hyperswarm Noise keypair from the same seed as
  its `did:key` (`CreateRuntimeOptions.identitySeed`), so a peer's
  authenticated connection key *is* its DID. This binding is what makes
  the proof unspoofable.
- `CreateRuntimeOptions.auth` gates replication: on each connection the
  runtime exchanges membership proofs over a `workspace/auth@1` channel
  (on the connection's shared Protomux, alongside replication) and calls
  the `verify` hook before replicating. Reject or timeout drops the
  connection.
- What a peer presents is a UCAN invocation of `/workspace/files/read/connect`
  ([Invocation 1.0](https://github.com/ucan-wg/invocation)), signed by its own
  key, naming the peer it connects to as executor, expiring within a minute,
  with its membership delegations as proofs, in a
  [UCAN container](https://github.com/ucan-wg/container)
  (`presentMembership`). Each side makes a fresh one per connection
  (`ConnectionAuth.present`).
- `verifyMembership` (`@workspace.sh/portable-bootstrap`) is the decision,
  on `iso-ucan`'s `Invocation.from` through `checkInvocation`. It admits a
  peer only when all of these hold:
  - every token is signed by the key its issuer DID encodes, each delegation
    is issued by the audience of the one above it, the chain starts at the
    workspace's root, and every command on it covers connecting;
  - it has no arguments. A live share's view grant is `/workspace/files/read`,
    which covers this command too, narrowed by a policy on `.share`: with no
    `share` to satisfy it, a link is not a membership;
  - the invocation names this peer as executor, has not expired and lives no
    longer than a minute, and has not been seen before (a replay store);
  - no delegation on the chain is revoked (`isRevoked`, by CID, from the
    revocations read off the key delivery log, below);
  - its issuer is the key the Noise handshake authenticated.

  An invocation copied off another connection names another issuer and
  another executor; one replayed on the same connection is in the replay
  store.

  Who issued each delegation, to whom, about what and for which command is
  settled before any policy is evaluated, here and for every invocation
  `checkInvocation` checks. A policy can be written to take a long time (a
  [glob](https://github.com/ucan-wg/delegation#glob-matching) may hold any
  number of `*`), so a stranger's is never run: only those on a chain from the
  workspace's root.

The remaining piece is **topic rotation** (point 2) — rotating the
discovery topic alongside `K0_org` on departure so a revoked peer can't
even rediscover the swarm. Tracked with the broader rotation work.

### Revocation notice block on the key delivery log

When a peer is revoked, the root revokes every membership it gave that
peer: a [UCAN Revocation](https://github.com/ucan-wg/revocation)
(1.0.0-rc.1) of each delegation, by CID, appended to the key delivery log:

```json
{
  "kind": "workspace/revocation@2",
  "revocation": "<base64 UCAN container: the /ucan/revoke invocation, its path witness, and the chain above it>"
}
```

- **Who may revoke.** Any issuer in the revoked delegation's chain: the root
  for a membership it gave, a member for a device it linked. The path witness
  runs from a delegation the revoker issued down to the revoked one, and the
  invocation's `meta.at` says when, signed.
- **What it cuts.** Every chain through the revoked delegation: a member's
  linked devices fall with it. A revocation is never withdrawn; letting
  someone back in is a new delegation, which the device finds where
  join-by-link finds one.
- **Which workspace.** The chain's root, carried in the container, must be
  this workspace's: a revocation cannot be lifted into another.

#### This is enforced, not advisory

The block is checked at the membership gate: `verifyMembership` takes an
`isRevoked` predicate, and a workspace answers it from the revocations
it has read. A revoked device is refused when it presents its proof, so
a modified client gains nothing by ignoring its own revocation — the
refusal happens on the other device.

What remains cooperative is only the local cleanup a revoked peer's own
app does on seeing the block. The revoked device reads the block too when it
is connected at the time, and the apps say so — "Access revoked" in place
of a peer count, which for a revoked device is misleading
(workspace-sh/workspace#600, #602). A device revoked while offline can't
read the block from anyone, since every member refuses it. It learns of
it from the refusal instead: the refusing member sends the signed
revocations its chain runs through (below).

#### What it does not do

Forward-only is not the whole of it, and the rest is easy to miss:

- **It ends open connections as the revocation is read.** The gate keeps
  the CIDs each admitted peer's membership rests on; when a revocation
  names one of them, the connection ends, and the device meets the gate
  again on its next one and is refused. Either way it is told why: the
  refusing side sends the signed revocations its chain runs through, and
  the device believes one only if it checks (a revocation of this
  workspace, by someone entitled to make it), so a device cut off before
  the revocation's block reaches it, or offline when it was revoked, still
  learns it was revoked. The whole connection ends, not
  only this workspace's channel, because replication runs over the whole
  connection; another workspace that device belongs to meets it again on
  its next round. Measured on a local testnet: the admin's own connection
  to a revoked member ends as the revocation is published, and the admin's
  next write does not reach it.
- **It is not simultaneous.** Each member enforces a revocation once the
  block reaches *its* replica of the log. A member that admitted the
  revoked device before reading it goes on serving that device until it
  does — so a revocation propagates at the speed of the log, not of the click.
  Every member keeps the whole key delivery log downloading as it grows,
  so a connected member has the block within moments (about 200 ms on a
  local testnet). Before workspace-sh/workspace#599 no member did: a
  replica fetches no block unless asked, the scan read only what was
  local, and only the root's own device ever held a revocation.
- **It recalls nothing.** Whatever already replicated is on that device.
- **It does not re-key.** Writes made before a rotation stay readable to
  anyone already holding `K0_org`, which is why the two levers in this
  section are two.

A member answers every proof it checks, yes or no, even when it has no
reason to give. When every member a device has reached since it opened the
workspace refused it, its status says since when (`refusedAt`). That is what
the device saw, not proof that it was removed: only a signed revocation or
removal is that, and then `accessRevokedAt` is given instead. It goes as soon
as one member lets the device in, it is absent while none has been reached,
and only members are believed, so nobody outside the workspace can make a
device think it was turned away. It is kept in memory and written nowhere.

A gate refusal is therefore "this device gets nothing further from me,
from now on", and an interface that says "removed" while any of the
above is true is claiming more than happened.

The revocation block being part of the replicated log means a
revoked peer cannot escape it by deleting their local copy — next
sync restores the canonical state.

### Removal in the log, at the gate

Only the Owner's device can revoke a membership the root gave: UCAN
Revocation 1.0.0-rc.1 lets only an issuer in a delegation's chain revoke it.
An Admin or Manager removes someone with a `remove` record in the workspace's
base instead, an invocation of `/workspace/manage/members/remove` chained to
the root, which `apply` keeps only when its issuer reaches the member's role
(an Admin anyone but the Owner, a Manager up to Managers). The record is the
authority, and every member holds it:

- **The gate refuses on it.** Each device reads from its copy of the log who is
  removed: the member, and every device that member had vouched for. Its
  connection gate refuses those devices whatever their delegations say, and
  any device whose chain passes through one of them (a grant a removed
  Manager made, before or after its removal), and ends their open connections
  as the record arrives, as it does for a revocation. Removing is also what
  the Owner's device does, alongside its `/ucan/revoke`.
- **Members downstream are regranted.** A member whose grant was made by
  the removed or revoked member is cut off with it. The Owner's device, or
  another Admin's, sees that member's newest grant no longer holds and
  delivers a fresh one in the log; a gate refusing the member sends it that
  grant with the refusal, and the member checks it (addressed to it, chained
  to the root, sealed with the workspace's key, every link still holding)
  before presenting it.
- **The removed device is told why.** The refusing side sends the signed
  invocation the record carries. The device believes it only if it is a valid
  removal, chained to this workspace's root, of itself or of the member that
  vouched for it, by someone its own copy of the log says reaches that far;
  then it says its access was taken back, until its log says otherwise.
- **Letting someone back is a record too.** A `member` record after the
  removal takes them off every gate's list, and the same devices connect again
  on the grants they hold. A UCAN revocation, by contrast, is never withdrawn:
  someone the Owner's device revoked comes back with a new grant.

The limits are those of a revocation: it propagates as the log does, it
recalls nothing that already replicated, and it re-keys nothing.

---

## Scaling

The simple `K0_org` model — one key, all members, rotated on every
membership change — scales roughly:

| Org size       | Approach                                              |
|----------------|-------------------------------------------------------|
| ≤ 500          | Simple `K0_org` + peer-to-peer UCAN delivery          |
| 500 – 10,000   | Same + asynchronous key delivery via Hypercore log    |
| 10,000+        | Add MLS for `K0` group key agreement                  |

`K0_org` rotation cost is O(n) — n peers, n wrapped-key deliveries per
event. At 100 peers, trivial. At 100,000, daily turnover means constant
rotation and the simple model breaks down.

**[MLS (RFC 9420)](https://datatracker.ietf.org/doc/rfc9420/)** is the
IETF standard for group key agreement with frequent membership changes,
used by Signal/WhatsApp/Wickr. It does the same job in O(log n) per
change. Composes cleanly with the rest of the design: replace the
`K0_org` distribution mechanism with MLS group state; everything else
stays the same.

For Workspace's likely audience (small-to-medium teams), the simple
model is sufficient. Enterprise scale gets MLS as the upgrade path.
Both keep the system P2P.

---

## Metadata leakage — what's still observable

Encryption hides contents. It does not hide:

- The existence of a Hypercore log (the public address is visible to
  any peer on the topic)
- Log length and growth rate
- Block size and timing
- Writer identity (with Autobase, each writer's contributions are
  identifiable by their log)

**Within the org:** acceptable. Active members already have legitimate
insight into colleagues' activity (you can see when documents are being
updated; you just can't read them).

**Post-departure:** the topic-layer revocation (above) cuts off this
observation channel. Ex-employees lose topic membership. They keep
`K0_org` until it is rotated, and rotation is not built yet.

**For documents whose existence is itself sensitive** (severance
discussions, redundancy planning, board-level material): a separate
Hyperswarm topic with restricted membership. The document's Hypercore
address is never shared with the wider org.

---

## What's resolved vs. what remains

### Resolved (implemented in this repo)

- **Identity** — `did:key:z6Mk…` derived from Hypercore ed25519
  (`packages/p2p-runtime/src/did.ts`)
- **DID encode/decode** — `didFromPublicKey` / `publicKeyFromDid`
  for the bidirectional mapping needed by the wrap primitive and
  attestation flow
- **Sync layer** — Hypercore + Hyperswarm
- **macOS IPC** — NSTask + JSON-RPC
- **Wrap primitive** — X25519 ECDH sealing for delivery envelopes
  (`packages/p2p-runtime/src/wrap.ts`)
- **Root attestation** — sign + verify over `(workspaceId, createdAt,
  formatVersion, topicId, logs)` (`packages/p2p-runtime/src/attestation.ts`)
- **UCAN boundary** — UCAN 1.0 delegations through `iso-ucan`:
  issueDelegation; validateDelegation verifying every link's signature,
  delegation, subject, segment-bounded command, resource policy and
  validity window up to the self-issued root; serialise; whole-second
  expiry handling (`packages/ucan-boundary`, ADR 0001)
- **Bootstrap envelopes** — bundle creation, consumption, JSON
  serialisation, tamper detection (`packages/portable-bootstrap`)
- **Live key delivery log (#9)** — `publishDelivery` / `scanDeliveries`
  over a replicated Hypercore; the steady-state carrier for peers who
  join after creation (`packages/portable-bootstrap/src/key-delivery.ts`)
- **Transparent log encryption** — `encryptedLog(log, key)` seals on
  append / opens on get, so tier-gated content rides the same
  replication path as ciphertext (`packages/p2p-runtime/src/encrypted-log.ts`)
- **Topic-layer auth (#10)** — `verifyMembership`
  (`packages/portable-bootstrap/src/membership.ts`) + the runtime's
  connection gate (`CreateRuntimeOptions.auth` + Noise-key/DID binding via
  `identitySeed`); rejects non-member connections before replication

### Resolved (design + accepted contracts)

- **Multi-writer** — Autobase: built in
  `packages/workspace/src/base.ts`, with writers, roles and membership
  records checked in `apply`
- **Forward-only revocation** — accepted contract, two cryptographic
  levers plus the cooperative policy hint
- **Two carriers for envelope delivery** — bundled (offline) +
  live key delivery log (steady-state)

### Open engineering work

- **Key delivery log — remaining polish (#9)** — core implemented;
  still want scan-efficiency tuning (index by recipient) and GC of
  superseded delivery blocks for long-lived workspaces
- **Topic rotation on departure** — the second half of topic-layer auth
  (#10): rotate the discovery topic alongside `K0_org` so a revoked peer
  can't rediscover the swarm. (Connection-time membership auth itself is
  implemented — see above.)
- **Merge (#12)** — the multi-writer base is built (#11); the merge rule
  is decided (last writer wins per format-defined entity,
  [ADR 0002](../adr/0002-autobase-merge-strategy.md)), not built
- **Key rotation on departure** — Lever 1 above; nothing rotates `K0_org`
  today
- **Policy enforcement** — the revocation block is built and enforced at
  the gate; app-side honour-the-policy logic is not
- **Workspace policy file** — schema defined in
  [`workspace-format.md`](../format/workspace-format.md); to be honoured by
  apps at revocation, key rotation, workspace deletion events. No client
  reads it yet

### Upgrade path (out of scope for v1)

- **MLS integration** — for enterprise-scale orgs (10k+ peers). Design
  must not foreclose this. Issue to file.

### Genuinely accepted limitations (contracts, not gaps)

- Revocation is forward-only — same as any system that delivers data
  to a client
- Metadata is observable to peers on the same Hyperswarm topic — the
  topic lever closes this post-departure
- Pre-quantum encryption assumption — the protocol layer is replaceable
  beneath the `@workspace.sh/p2p-runtime` interface when post-quantum
  migration becomes relevant

---

## Cross-references

- [`threat-model.md`](../security/threat-model.md) — the contract this protocol
  serves (what Workspace protects, what it doesn't, forward-only
  revocation, audit trail = delegation chain, cooperative-client
  policy)
- [`workspace-format.md`](../format/workspace-format.md) — the `.workspace`
  container format that distributes the artefacts this protocol
  produces (folder-as-unit, `workspace://` URI, hidden schema
  entries, policy file)
- [`risks.md`](../security/risks.md) — where this could fail and what we're
  doing about it
- [`lighthouse.md`](../lighthouse/README.md) — the always-on-node concept;
  participates in the same UCAN + replication layer as any other peer
- [`discovery-layers.md`](../network/discovery-layers.md) — how peers find
  each other (local / LAN / WAN) before this protocol takes over
- [`FINDINGS.md`](../../FINDINGS.md) — spike verdict + extraction checklist
- [`docs/permissions/ucan-prior-research.md`](./ucan-prior-research.md) — UCAN
  library notes from the earlier spike (library comparison; ucanto
  specifics predate the move to iso-ucan)
- [`table-file-format/docs/PERMISSIONS.md`](https://github.com/workspace-sh/table-file-format/blob/develop/docs/PERMISSIONS.md) —
  consumer-side view of this same model, per file type
- [Issue #5](https://github.com/workspace-sh/workspace-protocol/issues/5) —
  UCAN + Hypercore identity bridge (now expanded by this doc)
- [Issue #6](https://github.com/workspace-sh/workspace-protocol/issues/6) —
  mobile path

---

Up: [Permissions and identity](./README.md) · [All docs](../README.md)
