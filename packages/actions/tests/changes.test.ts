// Runs on changes, against the real engine: held, followed up, and stopped
// when they keep setting each other off (docs/actions/running.md, Changes).
import assert from "node:assert/strict";
import { test } from "node:test";
import { CHANGE_CHAIN, ChangeLog, hostPerformer, op, refresh, type Perform } from "../src/index.ts";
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

test("two documents that watch each other run a few times, and no more", async () => {
    const log = new ChangeLog();
    const docs = { a: doc("t/a", "b.md"), b: doc("t/b", "a.md") };
    log.noteEdit("/b.md");
    let runs = 0;
    let stopped = false;
    let turn: "a" | "b" = "a";
    for (let n = 0; n < 200; n++) {
        const other: "a" | "b" = turn === "a" ? "b" : "a";
        const r = await change(docs[turn], `${other}.md`, log, `/${turn}.md`, `/${other}.md`);
        runs += r.results.length;
        stopped ||= r.stopped;
        // A file that isn't written doesn't change.
        if ((r.doc as { text: string }).text === docs[turn]) break;
        docs[turn] = (r.doc as { text: string }).text;
        turn = other;
        clock += 61_000; // Long enough that no floor holds it.
    }
    assert.equal(runs, CHANGE_CHAIN);
    assert.ok(stopped);
});

test("a person's change starts them again", async () => {
    const log = new ChangeLog();
    const t = doc("t/a", "b.md");
    log.noteWrite("/b.md", CHANGE_CHAIN, clock);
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
