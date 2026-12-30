// Runs on changes, against the real engine: held, followed up, and stopped
// when they keep setting each other off (docs/actions/running.md, Changes).
import assert from "node:assert/strict";
import { test } from "node:test";
import { ChangeLog, hostPerformer, op, refresh, Totals, type Perform } from "../src/index.ts";
import { findBinding } from "../src/node.ts";

const found = findBinding();
if (found === null) throw new Error("build the binding first: npm run build in crates/actions-node");
const b = found;

const doc = (id: string, watches: string, fn = "{:keep (env/now)}", extra = "") =>
    `Now: <!--[kept ${id}]-->x<!--[kept/end]--> here\n\n<!--action\n{:id :${id} :on [:change "${watches}"] ${extra}\n :fn (fn [_ env ctx] ${fn})}\n-->\n`;

let clock = Date.parse("2026-11-30T09:00:00Z");
const perform: Perform = hostPerformer(b, { locale: "en-GB", currency: "GBP", now: () => new Date(clock) });

async function change(text: string, file: string, log: ChangeLog, id: string, cause: string, p: Perform = perform) {
    return refresh(b, { format: "markdown", text }, { event: { change: file }, now: new Date(clock), zone: null, grants: {}, perform: p, timeoutMs: 5000, changes: { log, doc: id, cause } });
}

test("two documents that watch each other run once each, and no more", async () => {
    const log = new ChangeLog();
    const docs = { a: doc("t/a", "b.md"), b: doc("t/b", "a.md") };
    log.noteEdit("/b.md");
    let runs = 0;
    let turn: "a" | "b" = "a";
    for (let n = 0; n < 200; n++) {
        const other: "a" | "b" = turn === "a" ? "b" : "a";
        const r = await change(docs[turn], `${other}.md`, log, `/${turn}.md`, `/${other}.md`);
        runs += r.results.length;
        // A file that isn't written doesn't change.
        if ((r.doc as { text: string }).text === docs[turn]) break;
        docs[turn] = (r.doc as { text: string }).text;
        turn = other;
        clock += 61_000; // Long enough that no floor holds it.
    }
    assert.equal(runs, 2);
});

test("a person's change starts them again", async () => {
    const log = new ChangeLog();
    const t = doc("t/a", "b.md");
    const own = await change(t, "b.md", log, "/a.md", "/b.md");
    log.noteWrite("/b.md", own.chain!, clock);
    clock += 61_000;
    assert.equal((await change(t, "b.md", log, "/a.md", "/b.md")).results.length, 0);
    log.noteEdit("/b.md");
    assert.equal((await change(t, "b.md", log, "/a.md", "/b.md")).results.length, 1);
});

test("a change soon after a run is held, says until when, and runs then", async () => {
    const log = new ChangeLog();
    const first = await change(doc("t/a", "b.md"), "b.md", log, "/a.md", "/b.md");
    assert.equal(first.results.length, 1);
    const text = (first.doc as { text: string }).text;
    clock += 5_000;
    const held = await change(text, "b.md", log, "/a.md", "/b.md");
    assert.equal(held.results.length, 0);
    const until = Date.parse(held.held[0]!.until!);
    assert.ok(until > clock && until <= clock + 60_000);
    clock = until + 1_000;
    assert.equal((await change(text, "b.md", log, "/a.md", "/b.md")).results.length, 1);
});

test("a run that fails, and a document that says it never ran, are held by the device", async () => {
    const log = new ChangeLog();
    const t = doc("t/a", "b.md", "(nth [1] 9)");
    let runs = 0;
    for (let n = 0; n < 30; n++) {
        runs += (await change(t, "b.md", log, "/a.md", "/b.md")).results.length;
        clock += 1_000;
    }
    assert.equal(runs, 1);
});

test("what a run may hold and keep is the host's to lower", async () => {
    const r = await refresh(b, { format: "markdown", text: doc("t/a", "b.md", '{:keep "0123456789"}') }, { event: { change: "b.md" }, now: new Date(clock), zone: null, grants: {}, perform, timeoutMs: 5000, limits: { keptBytes: 5 } });
    assert.equal(r.results[0]!.outcome.status, "failed");
    assert.match(JSON.stringify(r.results[0]!.outcome), /limit/);
});

test("a read is given the most it may hold", async () => {
    let asked = 0;
    const p = hostPerformer(b, { locale: "en-GB", currency: "GBP", readFile: async (_path, max) => ((asked = max), "x".repeat(max + 1)) });
    const t = doc("t/a", "b.md", '{:keep (env/read "b.md")}', ':needs {:read ["b.md"]}');
    const { hash } = op<{ actions: { hash: string }[] }>(b, "read", { format: "markdown", text: t }).actions[0]!;
    const r = await refresh(b, { format: "markdown", text: t }, { event: { change: "b.md" }, now: new Date(clock), zone: null, grants: { [hash]: { read: ["b.md"] } }, perform: p, timeoutMs: 5000 });
    assert.equal(asked, 5 * 1024 * 1024);
    assert.match(JSON.stringify(r.results[0]!.outcome), /larger than 5 MB/);
});

test("a loop across two devices ends, knowing only what each change carries", async () => {
    const devices = [
        { file: "a.md", watches: "b.md", log: new ChangeLog() },
        { file: "b.md", watches: "a.md", log: new ChangeLog() },
    ];
    let chain: string[] | null = null;
    let runs = 0;
    for (let n = 0; n < 20; n++) {
        const d = devices[n % 2]!;
        const r = await refresh(b, { format: "markdown", text: doc("t/x", d.watches) }, { event: { change: d.watches }, now: new Date(clock), zone: null, grants: {}, perform, timeoutMs: 5000, changes: { log: d.log, doc: `/${d.file}` }, path: d.file, chain });
        runs += r.results.length;
        if (r.chain === null) break;
        chain = r.chain;
        clock += 61_000;
    }
    assert.equal(runs, 2);
});

test("what runs add up to is counted, saved, and held once it's used", async () => {
    const at = new Date(clock);
    const lower = { action: { runs: { hour: 3 } } };
    const text = doc("t/a", "b.md");
    const go = (log: Totals) => refresh(b, { format: "markdown", text }, { event: { change: "b.md" }, now: at, zone: null, grants: {}, perform, timeoutMs: 5000, totals: { log, doc: "/a.md" } });
    const first = new Totals(b, { lower, now: () => at });
    for (let n = 0; n < 2; n++) assert.equal((await go(first)).results.length, 1);
    // The app was closed and opened again.
    const next = new Totals(b, { saved: JSON.parse(JSON.stringify(first.save())), lower, now: () => at });
    assert.equal((await go(next)).results.length, 1);
    const held = await go(next);
    assert.equal(held.results.length, 0);
    assert.match(held.held[0]!.why, /all the runs allowed this hour/);
    assert.ok(Date.parse(held.held[0]!.until!) > clock);
    // Another document's are its own.
    const other = await refresh(b, { format: "markdown", text }, { event: { change: "b.md" }, now: at, zone: null, grants: {}, perform, timeoutMs: 5000, totals: { log: next, doc: "/c.md" } });
    assert.equal(other.results.length, 1);
});

test("requests to one site are counted across every document", async () => {
    const at = new Date(clock);
    const log = new Totals(b, { lower: { site: { requests: { hour: 2 } } }, now: () => at });
    const text = doc("t/a", "b.md", '{:keep (env/fetch "https://example.com/" {})}', ':needs {:fetch ["example.com"]}');
    const { hash } = op<{ actions: { hash: string }[] }>(b, "read", { format: "markdown", text }).actions[0]!;
    let sent = 0;
    const p: Perform = async () => (sent++, { status: 200, body: "1" });
    const said: string[] = [];
    for (const d of ["/a.md", "/b.md", "/c.md"]) {
        const r = await refresh(b, { format: "markdown", text }, { event: { change: "b.md" }, now: at, zone: null, grants: { [hash]: { fetch: ["example.com"] } }, perform: p, timeoutMs: 5000, totals: { log, doc: d } });
        said.push(r.results[0]!.outcome.status);
    }
    assert.deepEqual([sent, said], [2, ["done", "done", "failed"]]);
});

test("a page that never stops writing is stopped by what it has written", async () => {
    let at = clock;
    const log = new Totals(b, { now: () => new Date(at) });
    // A short value whose template makes a long one of it: what's counted is what's written.
    let text = `<!--action {:id :t/a :on :open :as [:p (for [n (range value)] "word ")] :fn (fn [r env ctx] {:keep 10000})}-->\n\n<!--[kept t/a]-->\n<!--[kept/end]-->\n`;
    let written = 0;
    let why = "";
    for (let n = 0; n < 60; n++) {
        const r = await refresh(b, { format: "markdown", text }, { event: "open", now: new Date(at), zone: null, grants: {}, perform, timeoutMs: 5000, totals: { log, doc: "/a.md" } });
        if (r.results.length === 0) {
            why = r.held[0]!.why;
            break;
        }
        assert.equal(r.results[0]!.outcome.status, "done");
        text = (r.doc as { text: string }).text;
        written += text.length;
        at += 1_000;
    }
    assert.match(why, /all the writing allowed this hour/);
    assert.ok(written > 1024 * 1024 && written < 1.2 * 1024 * 1024, `${written}`);
});
