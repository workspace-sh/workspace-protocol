// A run to its end: the engine runs the action until it finishes or asks for
// something, the host performs that, and the engine runs again with every
// answer so far. The engine decides everything; the host only performs.
import { op, opWithin, type ActionsBinding, type Choice } from "./binding.ts";
import type { Spending } from "./totals.ts";

/** A fetch exactly as it goes on the wire; the engine's own client sends it (the `http` operation). */
export interface HttpDescription {
    method: string;
    url: string;
    headers: [string, string][];
    body: string | null;
    timeoutMs: number;
    maxBytes: number;
    maxRedirects: number;
    redirectHosts: string[];
    /** The proxy to send it through (`http://host:port`), added by the host from the system's settings. Left out, the environment's. */
    proxy?: string;
}

/** A request, as the engine hands it to the host. */
export type Request =
    | { op: "fetch"; url: string; query?: Record<string, unknown>; /** The whole address, query included. */ href: string; /** The host it goes to: what its requests are counted by. */ site: string; http: HttpDescription }
    | { op: "read"; path: string; /** The most it may hold: a larger one is answered as a failure, and not read whole. */ maxBytes: number }
    | { op: "now" }
    /** 16 hex digits from the system's secure random source. */
    | { op: "seed" }
    | { op: "format"; as: string; value: unknown }
    | { op: "locate" }
    /** With no `choices` it asks to confirm, and its answer is `true`; otherwise it's the `value` of the one taken. */
    | { op: "ask"; question: string; choices?: Choice[] };

export type FailedReason = "offline" | "timeout" | "denied" | "error";

/** A `.table`, as the host reads it for `env/read`: each table's schema and rows files, as text. */
export interface TableFiles {
    tables: { name: string; schema: string; rows: string[] }[];
}

/** What the host got for a request. The engine turns it into the answer the action is given. */
export type Performed =
    | { failed: FailedReason; message?: string }
    /** A fetch. */
    | { status: number; body: string }
    /** A file's text, the time, a formatted value. */
    | { text: string }
    | { table: TableFiles }
    /** Any JSON value: a place, what someone chose. */
    | { value: unknown };

export type Perform = (request: Request) => Promise<Performed>;

/** One run the engine planned (`plan`), as it gave it. */
export interface PlannedRun {
    key: string;
    action: string;
    /** The action's content, hashed: what it's granted by. */
    hash: string;
    edn: string;
    inputs: string;
    input: string;
    slot: string | null;
    /** What the row it adds, or a file only it wrote, carries: the runs that led here and this one. */
    chain: string[];
}

/** A row an action asks to have added, checked by the engine: the host adds it as any other edit. */
export interface RowToAdd {
    /** The `.table`, by path relative to the document. */
    to: string;
    /** Which of its tables; the first when not said. */
    table?: string;
    row: Record<string, string | number | boolean | null>;
}

export type Outcome =
    /** `stateEdn` is what to put aside on this device for the next run: `"nil"` clears it, `null` leaves it as it was. */
    | { status: "done"; keepEdn: string | null; stateEdn: string | null; showEdn: string | null; show: string | null; addEdn: string | null; add: RowToAdd | null; asked: string }
    | { status: "failed"; reason: string; message: string; suggestions: string[]; asked: string };

type Step = (Outcome | { status: "needs"; requestEdn: string; request: Request; asked: string }) & { computeUs: number };

/** What this device lets a run hold and keep, in bytes. It may lower the engine's limits, never raise them. */
export interface RunLimits {
    /** In all its values at once. */
    heldBytes?: number;
    /** In what it keeps, or shows. */
    keptBytes?: number;
}

export interface RunOptions {
    /** The runner's timeout for the whole run, requests included. */
    timeoutMs: number;
    /** The most requests one run may make; the engine's default when left out. */
    maxRequests?: number;
    limits?: RunLimits;
    /** What this action has used here over the last day (`Totals.of`): what a run uses is counted, and a fetch past them is refused. */
    totals?: Spending;
}

export async function runToEnd(
    b: ActionsBinding,
    run: Pick<PlannedRun, "edn" | "input">,
    options: RunOptions,
    perform: Perform,
): Promise<Outcome> {
    const deadline = Date.now() + options.timeoutMs;
    const answers: [string, string][] = [];
    for (;;) {
        const left = deadline - Date.now();
        if (left <= 0) {
            options.totals?.note({ runs: 1 });
            return { status: "failed", reason: "timeout", message: "it took longer than its timeout", suggestions: [], asked: "[]" };
        }
        const step = await opWithin<Step>(
            b,
            "run",
            { edn: run.edn, input: run.input, answers, maxRequests: options.maxRequests, limits: options.limits },
            left,
        );
        const { computeUs, ...said } = step;
        if (said.status !== "needs") {
            options.totals?.note({ runs: 1, computeUs, rows: said.status === "done" && said.add !== null ? 1 : 0 });
            return said;
        }
        options.totals?.note({ computeUs });
        const spent = said.request.op === "fetch" ? options.totals?.request(said.request.site) : null;
        const performed: Performed = spent ? { failed: "denied", message: spent.why } : await withDeadline(perform(said.request), deadline);
        const { answerEdn, bytes } = op<{ answerEdn: string; bytes: number }>(b, "answer", { requestEdn: said.requestEdn, ...performed });
        if (bytes > 0) options.totals?.note({ fetchedBytes: bytes });
        answers.push([said.requestEdn, answerEdn]);
    }
}

async function withDeadline(p: Promise<Performed>, deadline: number): Promise<Performed> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<Performed>((resolve) => {
        timer = setTimeout(
            () => resolve({ failed: "timeout", message: "the run's timeout passed while this was performed" }),
            Math.max(0, deadline - Date.now()),
        );
    });
    try {
        return await Promise.race([p.catch((e: unknown) => ({ failed: "error" as const, message: String(e) })), late]);
    } finally {
        clearTimeout(timer);
    }
}
