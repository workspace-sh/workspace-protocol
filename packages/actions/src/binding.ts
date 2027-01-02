// The engine, as a host calls it through its binding. Nothing here is a
// platform's own: Node loads its binding in `node.ts`, and an app on another
// platform passes its own (a native module over the C call).

/**
 * The engine, as its binding gives it: one call, an operation's name and
 * JSON text in, JSON text out (workspace-protocol's `crates/actions`,
 * `api.rs`). Everything about actions is decided in there; this package only
 * performs what an action asks for and passes the results back.
 */
export interface ActionsBinding {
    /** Run an operation now. For everything quick: reading, planning, answering, writing back. */
    call(op: string, input: string): string;
    /** Run an operation on a worker thread, stopped after `timeoutMs`: for `run` and `check`. */
    callWithin(op: string, input: string, timeoutMs: number): Promise<string>;
}

/**
 * One choice of a question, checked by the engine and always in this shape, whatever the action wrote
 * (docs/actions/reference.md, "What a choice looks like").
 */
export interface Choice {
    /** What the action is told when it's the one taken: pass it back as it is. */
    value: unknown;
    /** What it's called: one line of plain text, and all that's read out. */
    label: string;
    /** `#rrggbb`, or one of the 14 names a `.table`'s choices have. */
    color?: string;
    /** An emoji, or one of `CHOICE_ICONS`. Shown in place of the colour's dot, and a named one in that colour. */
    icon?: string;
    /** A picture's path from the document, never from the web or hidden. That it stays in the workspace is for the app to check. Shown in place of the icon. */
    image?: string;
}

/** What an action may ask for, declared by it or granted by a device. */
export interface Needs {
    fetch: string[];
    read: string[];
    locate: boolean;
    ask: boolean;
    /** Whether a run is told who is running it. */
    who: boolean;
    /** The `.table`s a run may add a row to. */
    add: string[];
}

export type Trigger = "open" | "tap" | "edit" | "change" | "at" | "cron" | "none" | "unknown";

export interface Described {
    id: string;
    /** The action's content, hashed: what a device grants it by. */
    hash: string;
    /** `any` for a set of triggers, `#{:open :tap}`: each is in `triggers`. */
    on: Trigger | "any";
    /** The field, file or moment its trigger names, if it names one. */
    of: string | null;
    /** Every trigger it runs on: one, or each of a set. */
    triggers: { on: Trigger; of: string | null }[];
    /** What a person can do to one of its values, in order: a tap runs the first, and a press and hold offers them all. */
    commands: { name: string; label: string }[];
    /** What heads those commands, in the document's own words: one line of plain text. Without one they have no heading. */
    title: string | null;
    fresh: string | null;
    needs: Needs;
    /** The choices of each question it asks, where they're written in it: what a value one of them filled in looks like. Those worked out as it runs aren't here. */
    asks: Choice[][];
}

function result<T>(op: string, out: string): T {
    const parsed = JSON.parse(out) as T & { error?: string };
    if (typeof parsed.error === "string") throw new Error(`actions ${op}: ${parsed.error}`);
    return parsed;
}

/** Call an operation and read its answer. Throws with the engine's message when it refuses the input. */
export function op<T>(b: ActionsBinding, name: string, input: unknown): T {
    return result<T>(name, b.call(name, JSON.stringify(input)));
}

/** The same, for an operation that runs an action. */
export async function opWithin<T>(b: ActionsBinding, name: string, input: unknown, timeoutMs: number): Promise<T> {
    return result<T>(name, await b.callWithin(name, JSON.stringify(input), timeoutMs));
}

/** Read an action without running it. */
export function describe(b: ActionsBinding, edn: string): Described {
    return op<Described>(b, "describe", { edn });
}
