// The types a UI needs to talk to a workspace, and nothing that runs.
//
// Imports nothing. The IPC surface (`./ipc/*`) is what an app process loads —
// the macOS app, the Linux app's parent — and it needs these names but not
// the SDK behind them. Importing them from `./index.ts`, even as types, pulled
// `index.ts` and everything it imports (fs, watchers, the Node runtime) into
// those apps' type graphs, where a React Native app has no Node types (#519).
// Each is re-exported from `./index.ts`, so nothing else changes.

/** How a device was let in. */
export type Admission =
  /** It presented an invite link this device made. */
  | { via: 'invite'; inviteId: string }
  /** It asked to join, the two people compared a code, and this device accepted. */
  | { via: 'request'; claimedName: string }
  /** Its device ID was given to Share… directly. */
  | { via: 'share' }
  /** It is another device of the person at this one, linked to it. */
  | { via: 'device' };

/**
 * Where a join has got to (docs/permissions/join-by-link.md § What the joiner sees).
 *
 * - `finding-grant`: looking on the DHT for this device's grant.
 * - `connecting`: the grant is found; joining the topic to meet a member.
 * - `waiting-for-member`: no member has let this device in yet.
 * - `opening`: a member let it in; writing the folder and opening the logs.
 */
export type JoinStage = 'finding-grant' | 'connecting' | 'waiting-for-member' | 'opening';

/** Where an ask has got to, in order. */
export type AskStage = 'finding-admin' | 'waiting-for-admin' | 'asked' | 'accepted';

/** Why a request is no longer pending. */
export type RequestEnded = 'accepted' | 'declined' | 'expired' | 'gone';

/** A link a member has on (see `Workspace.linkShares`). Its path is from the workspace's folder. */
export interface LinkShare {
  readonly id: string;
  readonly path: string;
  readonly kind: 'file' | 'folder';
  /** `form`: anyone with the link can answer form `view` of the table at `path`, and see nothing else of it. */
  readonly access: 'view' | 'edit' | 'form';
  /** The form view's id, for a form link. */
  readonly view?: string;
  readonly expiresAt: number | null;
  /** The guest's key: who the link was made for. */
  readonly guest: string;
  /** The member whose device made it. */
  readonly madeBy: string;
  readonly updatedAt: number;
  /** Everything else the link covers beside `path` (a document's pictures). */
  readonly also?: readonly string[];
  /** Where any member waits for the guest at the relay: 64 hex characters, as secret as the link. */
  readonly meet?: string;
  /** The guest's grant (a UCAN container, base64): with the guest's key, the link. Not secret alone. */
  readonly grant?: string;
  /**
   * A form link's own host key's seed (64 hex characters, workspace-protocol#213): what members serve it with.
   * Secret: whoever holds it can wait for the link's visitors.
   */
  readonly host?: string;
  /** A form link's: the devices holding its key that may no longer edit its table. Replace the link while any. */
  readonly formerHolders?: readonly string[];
}

