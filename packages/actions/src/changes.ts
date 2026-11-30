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
/** How many runs a change may lead to, one document's run writing the file another's watches. */
export const CHANGE_CHAIN = 3;
/** How long a file a run wrote is taken to be that run's doing. */
const CHAIN_MS = 10 * 60_000;

export class ChangeLog {
    private ran = new Map<string, number>();
    private wrote = new Map<string, { depth: number; at: number }>();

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

    /** How many runs led to the change `file` has had: 0 for a person's, or another device's. */
    depthOf(file: string, now: number): number {
        const w = this.wrote.get(file);
        return w === undefined || now - w.at > CHAIN_MS ? 0 : w.depth;
    }

    /** A run wrote `doc`, `depth` runs after the change that began it. */
    noteWrite(doc: string, depth: number, now: number): void {
        this.wrote.set(doc, { depth, at: now });
    }

    /** A person changed `doc`: what it leads to is theirs. */
    noteEdit(doc: string): void {
        this.wrote.delete(doc);
    }
}
