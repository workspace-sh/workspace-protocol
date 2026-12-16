// Asking to join, and answering — the two sides of the exchange whose messages
// live in `@workspace.sh/portable-bootstrap` (workspace-p2p-spike
// docs/permissions/join-by-link.md § Requesting access).
//
// This is the part that decides what happens when, and nothing else: no
// network, no storage, no UI. A channel is handed in; what comes back is the
// code both people compare, and a request an admin can accept or decline.
//
// The rules it keeps, each of which exists because a stranger is on the other
// end of the channel:
//
//   - one pending request per device, so a peer cannot fill an inbox;
//   - a name is at most 64 characters and is never treated as an identity;
//   - a nonce revealed must be the one committed to, or the request ends;
//   - a request expires, so an inbox does not accumulate what nobody answered;
//   - an inbox holds at most MAX_PENDING, and a request beyond that is refused
//     rather than displacing one a person may be reading.

import type { ClaimVerdict } from './invites.ts';
import type { Admission } from './members.ts';
import type { ClaimRefusal } from '@workspace.sh/portable-bootstrap';
import {
  commitmentFor,
  commitmentHolds,
  decodeRequestMessage,
  encodeRequestMessage,
  joinCode,
  MAX_REQUEST_NAME,
  type RequestMessage,
} from '@workspace.sh/portable-bootstrap';
import { didFromPublicKey, type Did, type RequestChannel } from '@workspace.sh/p2p-runtime';
import type { AskStage, RequestEnded } from './types.ts';

/** How long a request waits for an answer before it ends itself. */
export const REQUEST_EXPIRY_MS = 10 * 60_000;

/** The most requests an inbox holds at once. */
export const MAX_PENDING = 20;

/** How long `accept` waits after sending the grant before ending the request. */
const FLUSH_BEFORE_CLOSE_MS = 250;

/** A request an admin has been asked to answer. */
export interface PendingRequest {
  /** The asking device, hex. One request per device, so this is also its id. */
  readonly id: string;
  /** That device's DID, which a grant is sealed to on Accept. */
  readonly did: Did;
  /** What the asking person called their device. Their words, never an identity. */
  readonly name: string;
  /** The six digits both screens show. */
  readonly code: string;
  /** When it arrived, epoch ms. */
  readonly at: number;
}

export type { AskStage, RequestEnded } from './types.ts';

export interface InboxCallbacks {
  /** A request is ready to be answered: both nonces are in, so the code exists. */
  onRequest(request: PendingRequest): void;
  /**
   * A request is no longer pending.
   *
   * `gone` means the device is not here at this moment, not that it withdrew:
   * the id is the device's key, so the same device returning raises `onRequest`
   * with the same id. A view should revive its row rather than add a second.
   */
  onEnded(id: string, reason: RequestEnded): void;
}

/** What the inbox needs from the workspace to answer a request. */
export interface InboxWorkspace {
  /** The workspace's root DID, which the code binds. */
  readonly rootDid: Did;
  /** This device's DID: the admin side of the code. */
  readonly did: Did;
  /** A random 32-byte nonce. */
  randomNonce(): Uint8Array;
  /**
   * Seal a grant for `did` and hand back the envelope's parts to send.
   *
   * `admission` says how it was let in, so the workspace can record it: a
   * member is otherwise only a key, and a key cannot tell an admin which
   * person to remove.
   */
  grantFor(did: Did, admission: Admission): Promise<{ ucan: Uint8Array; wrappedKey: Uint8Array }>;
  /**
   * Answer an invite's claim, spending a use if it is good.
   *
   * `invitation` is the `/workspace/manage/members/invite` invocation the claiming
   * device sent, and `claimer` is the device on the other end of the channel,
   * whose key the connection proved: the invocation must name it. Absent means
   * this device answers no invites, and every claim is answered `unknown`.
   */
  claimInvite?(invitation: Uint8Array, claimer: Did): Promise<{ verdict: ClaimVerdict; inviteId: string }>;
  /** An invite's chain, for a joiner that proved it holds the invite's key (workspace-protocol#197); null when this device knows no such invite. */
  inviteChain?(key: Uint8Array, signature: Uint8Array, claimer: Did): Promise<Uint8Array | null>;
}

interface Live {
  request: PendingRequest;
  channel: RequestChannel;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * The admin's side: requests arrive on channels, and become rows to answer.
 *
 * Nothing here grants anything. `accept` is the only path that seals a grant,
 * and it is only reachable for a request whose code was computed from a nonce
 * the asker committed to before it saw ours.
 */
export class RequestInbox {
  private readonly pending = new Map<string, Live>();
  private readonly workspace: InboxWorkspace;
  private readonly callbacks: InboxCallbacks;

  constructor(workspace: InboxWorkspace, callbacks: InboxCallbacks) {
    this.workspace = workspace;
    this.callbacks = callbacks;
  }

  /** The requests waiting, oldest first. */
  list(): PendingRequest[] {
    return [...this.pending.values()].map((live) => live.request).sort((a, b) => a.at - b.at);
  }

  /** Take a channel a stranger opened. */
  receive(channel: RequestChannel): void {
    const id = hex(channel.remotePublicKey);
    // One per device. A second channel from a device that is already waiting is
    // refused rather than replacing what an admin may be reading right now.
    if (this.pending.has(id)) {
      channel.close();
      return;
    }

    const did = didFromPublicKey(channel.remotePublicKey);
    const adminNonce = this.workspace.randomNonce();
    let asked: { name: string; commitment: Uint8Array } | null = null;

    channel.onMessage((bytes) => {
      let message: RequestMessage;
      try {
        message = decodeRequestMessage(bytes);
      } catch {
        // Not something this version reads. The sender has passed no gate, so
        // this is the ordinary case rather than an error to report.
        channel.close();
        return;
      }

      if (message.kind === 'chain-ask') {
        // A joiner holding the invite's seed alone: the chain, so it can claim. An invite this device doesn't
        // know gets nothing, as an unknown claim does, and another device may answer.
        const inviteChain = this.workspace.inviteChain;
        void (inviteChain ? inviteChain(message.key, message.signature, did) : Promise.resolve(null))
          .catch(() => null)
          .then((chain) => {
            if (chain !== null) channel.send(encodeRequestMessage({ kind: 'chain', chain }));
            else {
              channel.send(encodeRequestMessage({ kind: 'refuse', reason: 'unknown' }));
              setTimeout(() => channel.close(), FLUSH_BEFORE_CLOSE_MS);
            }
          });
        return;
      }

      if (message.kind === 'claim') {
        // A bearer invite: its own authority, so there is no conversation to
        // have and nothing for a person to compare. It never enters the
        // inbox — an admin is not asked to answer something already answered
        // by whoever handed out the link.
        const claimInvite = this.workspace.claimInvite;
        void (claimInvite ? claimInvite(message.invitation, did) : Promise.resolve({ verdict: 'unknown' as const, inviteId: '' }))
          .catch(() => ({ verdict: 'unknown' as const, inviteId: '' }))
          .then(({ verdict, inviteId }) => {
            if (verdict !== 'ok') {
              channel.send(encodeRequestMessage({ kind: 'refuse', reason: verdict }));
              // Long enough for the refusal to leave, for the same reason `accept`
              // waits: a message sent and then closed over in the same tick may
              // never reach the wire.
              setTimeout(() => channel.close(), FLUSH_BEFORE_CLOSE_MS);
              return;
            }
            void this.workspace
              .grantFor(did, { via: 'invite', inviteId })
              .then((grant) => {
                channel.send(encodeRequestMessage({ kind: 'grant', ...grant }));
                setTimeout(() => channel.close(), FLUSH_BEFORE_CLOSE_MS);
              })
              .catch(() => {
                // The use is spent either way — an invite that failed to seal is
                // not handed back, because trying again is what a person does and
                // a store that un-spends on every error is a store with no limit.
                channel.close();
              });
          });
        return;
      }

      if (message.kind === 'ask' && asked === null) {
        if (message.name.length > MAX_REQUEST_NAME || this.pending.size >= MAX_PENDING) {
          channel.close();
          return;
        }
        asked = { name: message.name, commitment: message.commitment };
        channel.send(encodeRequestMessage({ kind: 'nonce', nonce: adminNonce }));
        return;
      }

      if (message.kind === 'reveal' && asked !== null && !this.pending.has(id)) {
        if (!commitmentHolds(asked.commitment, message.nonce)) {
          // The nonce revealed is not the one committed to, which is what
          // someone in the middle would have to do to make the codes agree.
          channel.close();
          return;
        }
        const request: PendingRequest = {
          id,
          did,
          name: asked.name,
          code: joinCode({
            rootDid: this.workspace.rootDid,
            joinerDid: did,
            adminDid: this.workspace.did,
            joinerNonce: message.nonce,
            adminNonce,
          }),
          at: Date.now(),
        };
        const timer = setTimeout(() => this.end(id, 'expired'), REQUEST_EXPIRY_MS);
        if (typeof timer.unref === 'function') timer.unref();
        this.pending.set(id, { request, channel, timer });
        this.callbacks.onRequest(request);
        return;
      }

      // Anything else at this point is a stranger talking out of turn.
      channel.close();
    });

    channel.onClose(() => {
      if (this.pending.has(id)) this.end(id, 'gone');
    });
  }

  /** Seal a grant for a waiting device and send it. */
  async accept(id: string): Promise<void> {
    const live = this.pending.get(id);
    if (live === undefined) throw new Error('no request is waiting from that device');
    const grant = await this.workspace.grantFor(live.request.did, {
      via: 'request',
      // Recorded as the asker's claim, never an identity: it is what a
      // stranger typed, and the only thing the admin compared was the code.
      claimedName: live.request.name,
    });
    live.channel.send(encodeRequestMessage({ kind: 'grant', ...grant }));
    // A brief grace period before the connection drops. `send` queues the
    // grant on the underlying stream; closing in the same tick can destroy
    // the connection before that write actually reaches the wire, which is
    // the one message on this channel that must arrive. Everything else this
    // class sends nothing for (decline, expiry), so only this path needs it.
    await new Promise((resolve) => setTimeout(resolve, FLUSH_BEFORE_CLOSE_MS));
    this.end(id, 'accepted');
  }

  /** Refuse it. The asking device is told nothing beyond the channel closing. */
  decline(id: string): void {
    if (this.pending.has(id)) this.end(id, 'declined');
  }

  /** Drop everything, for a workspace closing or requests being switched off. */
  clear(): void {
    for (const id of [...this.pending.keys()]) this.end(id, 'gone');
  }

  private end(id: string, reason: RequestEnded): void {
    const live = this.pending.get(id);
    if (live === undefined) return;
    clearTimeout(live.timer);
    this.pending.delete(id);
    // Accepted closes after the grant is on the wire; the rest close at once.
    live.channel.close();
    this.callbacks.onEnded(id, reason);
  }
}


export interface AskCallbacks {
  onStage(stage: AskStage): void;
  /** The six digits, as soon as they exist. This is the cue to show them. */
  onCode(code: string): void;
  /** The sealed grant, which the caller opens as it would any envelope. */
  onGrant(grant: { ucan: Uint8Array; wrappedKey: Uint8Array }): void;
  /**
   * The channel closed with no grant — declined, ignored, expired, or the
   * connection simply dropped. The wire never says which: a request grants
   * nothing until Accept, and nothing else is communicated back to the
   * asker (docs/permissions/join-by-link.md § Requesting access). Absent means the
   * caller does not distinguish this from still waiting.
   */
  onClosed?(): void;
}

/**
 * The asking side, for one channel.
 *
 * A device with a link and no access opens one of these per admin it meets.
 * The first admin to answer is the one that matters; the rest end when the
 * workspace opens.
 */
export class Ask {
  private readonly nonce: Uint8Array;
  private readonly channel: RequestChannel;
  private readonly callbacks: AskCallbacks;
  private readonly rootDid: Did;
  private readonly selfDid: Did;
  private done = false;

  constructor(args: {
    channel: RequestChannel;
    name: string;
    nonce: Uint8Array;
    rootDid: Did;
    selfDid: Did;
    callbacks: AskCallbacks;
  }) {
    this.channel = args.channel;
    this.callbacks = args.callbacks;
    this.nonce = args.nonce;
    this.rootDid = args.rootDid;
    this.selfDid = args.selfDid;

    const adminDid = didFromPublicKey(args.channel.remotePublicKey);

    args.channel.onMessage((bytes) => {
      if (this.done) return;
      let message: RequestMessage;
      try {
        message = decodeRequestMessage(bytes);
      } catch {
        return;
      }

      if (message.kind === 'nonce') {
        // Reveal only after their nonce is in: that ordering is the whole
        // reason a six-digit code is safe to compare.
        this.channel.send(encodeRequestMessage({ kind: 'reveal', nonce: this.nonce }));
        this.callbacks.onStage('asked');
        this.callbacks.onCode(
          joinCode({
            rootDid: this.rootDid,
            joinerDid: this.selfDid,
            adminDid,
            joinerNonce: this.nonce,
            adminNonce: message.nonce,
          }),
        );
        return;
      }

      if (message.kind === 'grant') {
        this.done = true;
        this.callbacks.onStage('accepted');
        this.callbacks.onGrant({ ucan: message.ucan, wrappedKey: message.wrappedKey });
      }
    });

    args.channel.onClose(() => {
      if (!this.done) this.callbacks.onClosed?.();
    });

    args.channel.send(
      encodeRequestMessage({ kind: 'ask', name: args.name.slice(0, MAX_REQUEST_NAME), commitment: commitmentFor(args.nonce) }),
    );
    args.callbacks.onStage('waiting-for-admin');
  }
}

/**
 * The claiming side, for one channel.
 *
 * `Ask`'s shorter sibling: a device holding an invite link presents the
 * secret and is answered, with no nonces and no code, because there is nobody
 * on the other end being asked to decide. Two outcomes instead of one — a
 * grant, or a refusal that says which kind of no it is, which an `Ask` never
 * gets because a declined request is told nothing at all.
 */
export class Claim {
  private done = false;

  constructor(args: {
    channel: RequestChannel;
    name: string;
    /** Makes the claim: a fresh invocation for each channel, so no admin sees one twice. */
    invitation: () => Promise<Uint8Array>;
    /**
     * When the joiner holds the invite's seed but not yet its chain (workspace-protocol#197): the proof
     * that it holds the key, to be given the chain first. Null once it has the chain, from the DHT or
     * another device, and then it claims at once.
     */
    chainAsk?: () => { key: Uint8Array; signature: Uint8Array } | null;
    /** The chain, as the answering device gave it: kept before the claim is made. */
    onChain?: (chain: Uint8Array) => void;
    callbacks: {
      onGrant(grant: { ucan: Uint8Array; wrappedKey: Uint8Array }): void;
      /** The invite was not honoured, and why. */
      onRefused(reason: ClaimRefusal): void;
      /** The channel ended with neither — dropped, or an admin that stopped answering. */
      onClosed?(): void;
    };
  }) {
    args.channel.onMessage((bytes) => {
      if (this.done) return;
      let message: RequestMessage;
      try {
        message = decodeRequestMessage(bytes);
      } catch {
        return;
      }
      if (message.kind === 'chain' && args.onChain) {
        args.onChain(message.chain);
        claim();
        return;
      }
      if (message.kind === 'grant') {
        this.done = true;
        args.callbacks.onGrant({ ucan: message.ucan, wrappedKey: message.wrappedKey });
        return;
      }
      if (message.kind === 'refuse') {
        this.done = true;
        args.callbacks.onRefused(message.reason);
      }
    });

    args.channel.onClose(() => {
      if (!this.done) args.callbacks.onClosed?.();
    });

    const claim = () =>
      void args
        .invitation()
        .then((invitation) =>
          args.channel.send(
            encodeRequestMessage({
              kind: 'claim',
              name: args.name.slice(0, MAX_REQUEST_NAME),
              invitation,
            }),
          ),
        )
        .catch(() => args.channel.close());
    // Without the chain yet, ask the answering device for it: one more message on a channel that is already up.
    const ask = args.chainAsk?.() ?? null;
    if (ask !== null) args.channel.send(encodeRequestMessage({ kind: 'chain-ask', ...ask }));
    else claim();
  }
}

function hex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}
