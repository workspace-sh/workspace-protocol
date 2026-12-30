// What actions have used on this device over the last day: runs, computing
// time, bytes fetched and written, and rows added, for each action and each document, and
// requests to each site across all of them (docs/actions/running.md, Totals).
// The engine holds the numbers and does the counting; this keeps what's been
// used, for the app to save between launches.
import { op, type ActionsBinding } from "./binding.ts";

/** How much is allowed, by what it's counted against. A device may lower a number, never raise it. */
export type TotalLimits = Record<"action" | "document" | "site", Record<string, { hour?: number; day?: number }>>;

/** Something has used all it may, and when there's room again. */
export interface Spent {
    why: string;
    until: string;
}

/** What one step of a run used. */
export interface Used {
    runs?: number;
    computeUs?: number;
    fetchedBytes?: number;
    writtenBytes?: number;
    rows?: number;
}

/** One action's running, in one document, held to its totals. */
export interface Spending {
    /** Why it may not run now, or null when it may. */
    spent(): Spent | null;
    /** The same for one request to `site`. When it may, the request is counted. */
    request(site: string): Spent | null;
    note(used: Used): void;
}

export class Totals {
    private readonly b: ActionsBinding;
    private readonly lower: Partial<TotalLimits> | undefined;
    private used: Map<string, unknown>;
    private readonly now: () => Date;

    /** `saved` is what `save` gave, from this device's last launch. */
    constructor(b: ActionsBinding, o: { saved?: Record<string, unknown>; lower?: Partial<TotalLimits>; now?: () => Date } = {}) {
        this.b = b;
        this.lower = o.lower;
        this.used = new Map(Object.entries(o.saved ?? {}));
        this.now = o.now ?? (() => new Date());
    }

    /** What's been used in the last day, for the app to keep on this device. Never synced: it's this device's own. */
    save(): Record<string, unknown> {
        const keys = [...this.used.keys()];
        const { used } = op<{ used: Record<string, unknown>[] }>(this.b, "spend", { now: this.now().toISOString(), used: [...this.used.values()], more: {} });
        this.used = new Map(keys.map((k, n) => [k, used[n]!] as const).filter(([, u]) => Object.keys(u).length > 0));
        return Object.fromEntries(this.used);
    }

    /** `action` in the document at `doc`, by its whole path on this device. */
    of(doc: string, action: string): Spending {
        const both: [string, string][] = [["action", `action\n${doc}\n${action}`], ["document", `document\n${doc}`]];
        return {
            spent: () => this.spent(both),
            request: (site) => {
                const key = `site\n${site}`;
                const spent = this.spent([...both, ["site", key]]);
                if (spent === null) this.add([key], { requests: 1 });
                return spent;
            },
            note: (used) => this.add(both.map(([, key]) => key), used),
        };
    }

    private spent(of: [string, string][]): Spent | null {
        return op<{ spent: Spent | null }>(this.b, "spent", { now: this.now().toISOString(), lower: this.lower, of: of.map(([kind, key]) => ({ of: kind, used: this.used.get(key) })) }).spent;
    }

    private add(keys: string[], more: Used & { requests?: number }): void {
        const { used } = op<{ used: unknown[] }>(this.b, "spend", { now: this.now().toISOString(), used: keys.map((k) => this.used.get(k) ?? {}), more });
        keys.forEach((k, n) => this.used.set(k, used[n]));
    }
}
