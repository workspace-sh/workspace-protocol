// What a device remembers of the actions it has run on changes, so that they
// can't set each other off without end (docs/actions/running.md, Changes).
// The engine holds a run back by the time its document says it last ran; a
// document can say anything, and a run that failed says nothing, so a device
// keeps its own floor as well. And it knows which files its own runs wrote,
// so it can tell a chain of them from a person's change.
// Memory alone: a chain starts with a change, and an app that has just opened
// has seen none.

/** How long an action waits between runs on a change, on one device. */
export const CHANGE_FLOOR_MS = 60_000;
/** The shortest `:fresh` may make that. */
export const CHANGE_LEAST_MS = 10_000;
/** How long a file a run wrote is taken to be that run's doing. */
const CHAIN_MS = 10 * 60_000;

export class ChangeLog {
    private ran = new Map<string, number>();
    private wrote = new Map<string, { chain: string[]; at: number }>();

    /** When an action in `doc`, at the place `key`, may next run on a change; null when it may now. */
    heldUntil(doc: string, key: string, fresh: boolean, now: number): number | null {
        const last = this.ran.get(`${doc}\n${key}`);
        if (last === undefined || last > now) return null;
        const until = last + (fresh ? CHANGE_LEAST_MS : CHANGE_FLOOR_MS);
        return now < until ? until : null;
    }

    /** It ran on a change, however that came out. */
    noteRun(doc: string, key: string, now: number): void {
        this.ran.set(`${doc}\n${key}`, now);
    }

    /** The runs that led to the change `file` has had, as the engine writes them: null for a person's. */
    chainOf(file: string, now: number): string[] | null {
        const w = this.wrote.get(file);
        return w === undefined || now - w.at > CHAIN_MS ? null : w.chain;
    }

    /** A run wrote `doc`, or another device's did and its change says so: `chain` led to it. */
    noteWrite(doc: string, chain: string[], now: number): void {
        this.wrote.set(doc, { chain, at: now });
    }

    /** A person changed `doc`: what it leads to is theirs. */
    noteEdit(doc: string): void {
        this.wrote.delete(doc);
    }
}
