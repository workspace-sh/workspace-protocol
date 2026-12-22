// Stopping when the app goes to the background, and carrying on when it's back.
//
// BareKit tells the worklet (`Bare.on('suspend')`) and holds a background task
// until it goes idle. iOS allows that task about 30 seconds and then ends the
// whole app, so a worklet that never goes idle takes the app down each time
// it's left (#236). Holepunch's own way: suspend the swarm, then the store, then
// `Bare.idle()`, in turns kept by `suspendify`, as someone switching apps
// quickly suspends and resumes faster than either finishes.

import Suspendify from 'suspendify';

/** Of what the system allows, what is kept for stopping: the rest is for changes still on their way out. */
const TO_STOP_MS = 20_000;
/** Stopping that takes longer than this is given up on, and the worklet goes idle as it is. */
const STOP_WITHIN_MS = 10_000;

/** The worklet's own lifecycle (Bare's globals). */
export interface HostLifecycle {
  on(event: 'suspend', cb: (linger: number) => void): unknown;
  on(event: 'resume', cb: () => void): unknown;
  /** Stop running until resumed, whatever is still waiting. */
  idle(): void;
}

export function suspendWithHost(
  host: HostLifecycle,
  runtimes: { suspend(): Promise<void>; resume(): Promise<void> },
  timings: { toStopMs?: number; stopWithinMs?: number } = {},
): void {
  const { toStopMs = TO_STOP_MS, stopWithinMs = STOP_WITHIN_MS } = timings;
  const turns: Suspendify = new Suspendify({
    async suspend() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, stopWithinMs);
      });
      await Promise.race([runtimes.suspend().catch(failed('stop')), late]);
      clearTimeout(timer);
      // Back already: resuming comes next, and an idle worklet would not get to it.
      if (!turns.interrupted) host.idle();
    },
    async resume() {
      await runtimes.resume().catch(failed('carry on'));
    },
  });
  host.on('suspend', (linger) => void turns.suspend(Math.max((linger || 0) - toStopMs, 0)));
  host.on('resume', () => void turns.resume());
}

const failed = (what: string) => (e: unknown) => console.error(`[ws-worklet] could not ${what} with the app:`, e);
