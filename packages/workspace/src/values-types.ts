// The shapes of values (values.ts), apart from it so the IPC protocol can name
// them without bringing the runtime into an app's bundle or typecheck.

/** Where a value is: its writer's values log, its first block and how many. Nothing of what it says, nor a digest of it. */
export interface ValueRef {
  log: string;
  first: number;
  count: number;
}

/** Who a value is sealed for. */
export type ValueReaders =
  /** Everyone who reads the path. */
  | 'readers'
  /** Everyone who edits it, and no viewer. */
  | 'editors'
  /** Every member of the workspace, whatever they read of it: what a form asks. */
  | 'members'
  /** A group's members. */
  | { group: string }
  /** The holders of these keys (`did:key`s): how someone who reads nothing there gives something. */
  | { to: readonly string[] };

/** How a value stands on this device. */
export type ValueState =
  /**
   * `for`: who it is sealed for now, `to` being the holders of some keys. `old`: it has been sealed again since, and
   * the new one hasn't come: this is what it was. Sealing it again here would be a third, which nothing reads.
   */
  | { state: 'here'; bytes: Uint8Array; for: 'readers' | 'editors' | 'members' | 'group' | 'to'; old?: true }
  /** No peer has brought it yet, or no entry this device has read names it. */
  | { state: 'waiting' }
  /** It is here, and this device holds no key for it. */
  | { state: 'locked' }
  /** It was erased: no device is to have it any more. */
  | { state: 'erased' }
  /** It doesn't read as a value: whoever wrote it wrote something else. */
  | { state: 'damaged' };

/** Values that came, or went, since the last event. A value sealed again comes as each ref that reads as it. */
export interface ValuesChange {
  arrived: ValueRef[];
  gone: ValueRef[];
}
