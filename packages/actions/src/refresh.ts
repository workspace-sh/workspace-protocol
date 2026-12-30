// Something happened to a document (it opened, a cell was edited, a file it
// reads changed): run what the engine says runs, and write what each run
// keeps back into the document. Each place is its own run with its own
// result, so one failure leaves the others alone and keeps its last value.
import { describe, op, type ActionsBinding, type Needs } from "./binding.ts";
import type { ChangeLog } from "./changes.ts";
import { runToEnd, type Outcome, type Perform, type PlannedRun, type RowToAdd, type RunLimits } from "./run.ts";
import type { Spending, Totals } from "./totals.ts";

/** A document, as the format keeps it. A `.table` is refreshed one rows file at a time. */
export type Doc =
    /** `files` are its action files, path within its assets folder to text: `actions/geo/place.edn`. */
    | { format: "markdown"; text: string; files?: Record<string, string> }
    | { format: "canvas"; text: string }
    | { format: "table"; schema: string; rows: string };

export type DocEvent = "open" | "tick" | Tap | { edit: string; row?: string } | { change: string };

/** A tap on a value: its place, the `id` of the element it landed on, and the command chosen from its menu, if one was. */
export interface Tap {
    tap: string;
    part?: string;
    command?: string;
}

/** What an action put aside on this device for one value: by its id and inputs, so two markers alike share it. */
export interface State {
    action: string;
    inputs: string;
    stateEdn: string;
}

export interface RefreshOptions {
    event: DocEvent;
    now: Date;
    /** This member's IANA zone, for `:tz :local`. */
    zone: string | null;
    /** What the app knows about a run: its locale, the member, the device. Every run's `ctx` starts from it. */
    ctx?: Record<string, unknown>;
    /**
     * What this device grants each action of this document, by the action's
     * `hash`. Never by its id: that's only a name, and a rewritten action
     * keeps it.
     */
    grants: Record<string, Partial<Needs>>;
    /** Whether an action (its id, and its `hash`) may run at all here, whatever it needs: every one, when not given. */
    mayRun?: (action: string, hash: string) => boolean;
    /** What this device put aside for this document's actions, as `Refreshed.states` gave it. */
    states?: State[];
    perform: Perform;
    /** Each run's timeout. */
    timeoutMs: number;
    /** What this device lets a run hold and keep. */
    limits?: RunLimits;
    /**
     * What this device remembers of runs on changes, kept for as long as the
     * app runs and shared by every document; this document, by its whole
     * path; and, for a change, the file that changed, by its.
     */
    changes?: { log: ChangeLog; doc: string; cause?: string };
    /**
     * This document's path in its workspace, the same on every device: with
     * the action's name, what a step of a chain is. Its whole path, for one
     * outside a workspace.
     */
    path?: string;
    /**
     * The runs that led to this event, as the change that brought it carries
     * them: another device's, from the workspace's log. A change with none is
     * a person's. Left out, what `changes` remembers of this device's own.
     */
    chain?: string[] | null;
    /** What this device's actions have used over the last day, and this document's whole path. */
    totals?: { log: Totals; doc: string };
}

export interface Problem {
    about: string;
    message: string;
}

export interface Ungranted extends Needs {
    action: string;
    hash: string;
    /** The places waiting on it. */
    keys: string[];
}

export interface Held {
    key: string;
    action: string;
    why: string;
    until: string | null;
}

interface Planned {
    runs: PlannedRun[];
    held: Held[];
    ungranted: Ungranted[];
    problems: Problem[];
    stopped: boolean;
    chain: string[];
}

export interface Refreshed {
    /** The document with every kept value written back. The same object when nothing was. */
    doc: Doc;
    /** What the document's change carries in the workspace's log, when runs wrote to it. A change with a person's own edits in it carries none. */
    chain: string[] | null;
    /** The rows runs asked to have added, for the host to add, in the order they ran. */
    adds: (RowToAdd & { key: string; action: string; /** What the row's change carries in the workspace's log. */ chain: string[] })[];
    /** Each run and how it came out. */
    results: { run: PlannedRun; outcome: Outcome; record: string }[];
    /** What runs put aside: replace what's held for the same action and inputs, and drop it when `stateEdn` is `"nil"`. */
    states: State[];
    /** Places whose value was made for inputs that changed while it ran: left as they were. */
    skipped: string[];
    held: Held[];
    /** What each action needs that this device hasn't granted: what the app asks about. */
    ungranted: Ungranted[];
    problems: Problem[];
    /** Too many runs led to this change, one after another, so nothing ran on it. */
    stopped: boolean;
}

export async function refresh(b: ActionsBinding, doc: Doc, o: RefreshOptions): Promise<Refreshed> {
    const now = o.now.toISOString();
    const changed = typeof o.event === "object" && "change" in o.event;
    const at = o.now.getTime();
    const led = o.chain !== undefined ? o.chain : changed && o.changes?.cause !== undefined ? o.changes.log.chainOf(o.changes.cause, at) : null;
    const planned = op<Planned>(b, "plan", { ...doc, event: o.event, now, zone: o.zone, ctx: o.ctx ?? {}, grants: o.grants, states: o.states ?? [], path: o.path ?? o.changes?.doc ?? "", chain: led });
    const results: Refreshed["results"] = [];
    const kept: { key: string; action: string; inputs: string; at: string; keepEdn: string }[] = [];
    const heldHere: Held[] = [];
    const sizes = new Map<string, { totals: Spending | undefined; about: number }>();
    for (const run of planned.runs) {
        if (o.mayRun && !o.mayRun(run.action, run.hash)) continue;
        if (changed && o.changes) {
            const { log, doc: id } = o.changes;
            const until = log.heldUntil(id, run.key, describe(b, run.edn).fresh !== null, at);
            if (until !== null) {
                heldHere.push({ key: run.key, action: run.action, why: "it ran on a change a moment ago; this change waits for its next run", until: new Date(until).toISOString() });
                continue;
            }
            // However it comes out: one that fails leaves nothing in the document to hold it back.
            log.noteRun(id, run.key, at);
        }
        const totals = o.totals?.log.of(o.totals.doc, run.action);
        const spent = totals?.spent() ?? null;
        if (spent !== null) {
            heldHere.push({ key: run.key, action: run.action, ...spent });
            continue;
        }
        const outcome = await runToEnd(b, run, { timeoutMs: o.timeoutMs, ...(o.limits ? { limits: o.limits } : {}), ...(totals ? { totals } : {}) }, o.perform);
        const { record } = op<{ record: string }>(b, "record", {
            action: run.action,
            key: run.key,
            input: run.input,
            at: now,
            slot: run.slot ?? undefined,
            outcome,
        });
        results.push({ run, outcome, record });
        if (outcome.status === "done" && outcome.keepEdn !== null) {
            // About what it takes, so the next run is held once there's no more room; what it took is known below.
            const about = outcome.keepEdn.length + run.inputs.length;
            totals?.note({ writtenBytes: about });
            sizes.set(run.key, { totals, about });
            kept.push({ key: run.key, action: run.action, inputs: run.inputs, at: now, keepEdn: outcome.keepEdn });
        }
    }
    let out = doc;
    let skipped: string[] = [];
    if (kept.length > 0) {
        const applied = op<{ text?: string; rows?: string; skipped: string[]; problems?: { about: string; message: string }[]; written?: Record<string, number> }>(b, "apply", { ...doc, results: kept });
        skipped = applied.skipped;
        for (const [key, took] of Object.entries(applied.written ?? {})) {
            const s = sizes.get(key);
            if (s && took > s.about) s.totals?.note({ writtenBytes: took - s.about });
        }
        // A value its template couldn't show: that run failed, and the place is as it was.
        for (const p of applied.problems ?? []) {
            const r = results.find((x) => x.run.key === p.about);
            if (r) r.outcome = { status: "failed", reason: "failed", message: p.message, suggestions: [], asked: "[]" };
        }
        out = doc.format === "table" ? { ...doc, rows: applied.rows ?? doc.rows } : { ...doc, text: applied.text ?? doc.text };
    }
    // One action's own chain, or the whole document's when several wrote at once.
    const wrote = new Set(kept.filter((k) => !skipped.includes(k.key)).map((k) => k.action));
    const chain = out === doc ? null : wrote.size === 1 ? planned.runs.find((r) => wrote.has(r.action))!.chain : planned.chain;
    if (chain !== null && o.changes) o.changes.log.noteWrite(o.changes.doc, chain, at);
    // A run that failed, or whose place changed under it, adds nothing.
    const adds = results.flatMap(({ run, outcome }) => (outcome.status === "done" && outcome.add && !skipped.includes(run.key) ? [{ ...outcome.add, key: run.key, action: run.action, chain: run.chain }] : []));
    const states = results.flatMap(({ run, outcome }) => (outcome.status === "done" && outcome.stateEdn !== null ? [{ action: run.action, inputs: run.inputs, stateEdn: outcome.stateEdn }] : []));
    return { doc: out, chain, adds, states, results, skipped, held: [...planned.held, ...heldHere], ungranted: planned.ungranted, problems: planned.problems, stopped: planned.stopped };
}
