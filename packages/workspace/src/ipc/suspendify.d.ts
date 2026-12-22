// The part of Holepunch's `suspendify` used here; it ships no types.
declare module 'suspendify' {
  export default class Suspendify {
    constructor(opts: { suspend?(): Promise<void>; resume?(): Promise<void> });
    /** Whether what was last asked for is no longer what is being done. */
    readonly interrupted: boolean;
    suspend(lingerMs?: number): Promise<void>;
    resume(): Promise<void>;
  }
}
