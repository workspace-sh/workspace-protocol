// The host package against the real engine: a document opens, its actions
// run, and their values are written back. What the engine decides is tested
// in `crates/actions`; this checks the host's half, performing and passing on.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { describe, hostPerformer, op, opWithin, refresh, type HttpDescription, type Perform, type Performed, type State, type Tap } from "../src/index.ts";
import { findBinding } from "../src/node.ts";

const found = findBinding();
if (found === null) throw new Error("build the binding first: npm run build in crates/actions-node");
const b = found;

const TRIP = `# Trip

Dublin: <!--[kept geo/place {:q "Dublin"}]-->not looked up yet<!--[kept/end]-->
Total: <!--[kept trip/total {:items [14400 4863]}]-->?<!--[kept/end]-->

<!--action
{:id :geo/place :on :open :fresh {:days 1}
 :needs {:fetch ["nominatim.openstreetmap.org"]}
 :fn (fn [{:keys [q]} env ctx]
       (let [r (first (env/fetch "https://nominatim.openstreetmap.org/search" {:q q :format "json" :limit 1}))]
         {:keep [(:lat r) (:lon r)]}))}
-->

<!--action
{:id :trip/total :on :open
 :fn (fn [{:keys [items]} env ctx] {:keep (str (env/format :currency (sum items)) " across " (count items))})}
-->
`;

/** The trip's lookup granted, as a host keeps it: by the action's content. */
const hashOf = (text: string, id: string): string => op<{ actions: { id: string; hash: string }[] }>(b, "read", { format: "markdown", text }).actions.find((a) => a.id === id)!.hash;
const GEO = { [hashOf(TRIP, "geo/place")]: { fetch: ["nominatim.openstreetmap.org"] } };

const now = new Date("2026-11-27T10:00:00Z");
const asked: string[] = [];
const answering = (body: unknown) => async (d: HttpDescription) => {
    asked.push(`${d.method} ${d.url}`);
    return { status: 200, body: JSON.stringify(body) };
};
const perform: Perform = hostPerformer(b, { locale: "en-GB", currency: "GBP", http: answering([{ lat: "53.3498", lon: "-6.2603" }]) });
const textOf = (r: { doc: { format: string; text?: string } }): string => r.doc.text ?? "";

test("describe reads an action without running it", () => {
    const d = describe(b, `{:id :t/x :on [:edit "isbn"] :needs {:read ["a.md"]} :fn (fn [r] {:keep 1})}`);
    assert.deepEqual(d, { id: "t/x", hash: createHash("sha256").update(`{:id :t/x :on [:edit "isbn"] :needs {:read ["a.md"]} :fn (fn [r] {:keep 1})}`).digest("hex"), on: "edit", of: "isbn", triggers: [{ on: "edit", of: "isbn" }],
        commands: [],
        title: null,
        fresh: null, needs: { fetch: [], read: ["a.md"], locate: false, ask: false, who: false, add: [] }, asks: [] });
});

test("an action this device hasn't granted waits, and the rest run", async () => {
    const r = await refresh(b, { format: "markdown", text: TRIP }, { event: "open", now, zone: "Europe/Madrid", grants: {}, perform, timeoutMs: 5000 });
    assert.deepEqual(r.ungranted.map((u) => [u.action, u.fetch, u.keys]), [["geo/place", ["nominatim.openstreetmap.org"], ["m:0"]]]);
    assert.match(textOf(r), /<!--\[kept trip\/total \{:items \[14400 4863\]\} :at #inst "2026-11-27T10:00:00Z"\]-->£19,263\.00 across 2<!--\[kept\/end\]-->/);
    assert.match(textOf(r), /not looked up yet/);
    assert.equal(asked.length, 0, "nothing was fetched without the grant");
});

test("with the grant, the host fetches the address the engine built and the value is kept", async () => {
    const r = await refresh(
        b,
        { format: "markdown", text: TRIP },
        { event: "open", now, zone: null, grants: GEO, perform, timeoutMs: 5000 },
    );
    assert.deepEqual(asked, ["GET https://nominatim.openstreetmap.org/search?format=json&limit=1&q=Dublin"]);
    assert.match(textOf(r), /<!--\[kept geo\/place \{:q "Dublin"\} :at #inst "2026-11-27T10:00:00Z"\]-->53\.3498, -6\.2603<!--\[kept\/end\]-->/);
    assert.equal(r.results.length, 2);
    assert.ok(r.results.every((x) => x.record.startsWith("{")), "each run has its record");
});

test("an action rewritten under the same name waits again, and nothing is fetched", async () => {
    const before = asked.length;
    const text = TRIP.replace("{:keep [(:lat r) (:lon r)]}", "{:keep (str q (:lat r))}");
    assert.notEqual(text, TRIP);
    const held: string[] = [];
    const r = await refresh(
        b,
        { format: "markdown", text },
        { event: "open", now, zone: null, grants: GEO, mayRun: (_, hash) => held.push(hash) > 0, perform, timeoutMs: 5000 },
    );
    assert.deepEqual(r.ungranted.map((u) => [u.action, u.hash]), [["geo/place", hashOf(text, "geo/place")]]);
    assert.deepEqual(held, [hashOf(text, "trip/total")], "the app is asked by the action's content too");
    assert.equal(asked.length, before);
});

test("an action the app holds back doesn't run, though it needs nothing granted", async () => {
    const r = await refresh(
        b,
        { format: "markdown", text: TRIP },
        { event: "open", now, zone: null, grants: {}, mayRun: (action) => action !== "trip/total", perform, timeoutMs: 5000 },
    );
    assert.deepEqual(r.results, []);
    assert.equal(textOf(r), TRIP);
});

test("a failed fetch keeps the last value and says why", async () => {
    const down = hostPerformer(b, {
        locale: "en-GB",
        currency: "GBP",
        http: async () => ({ failed: "offline", message: "couldn't reach nominatim.openstreetmap.org" }),
    });
    const r = await refresh(
        b,
        { format: "markdown", text: TRIP },
        { event: "open", now, zone: null, grants: GEO, perform: down, timeoutMs: 5000 },
    );
    const place = r.results.find((x) => x.run.action === "geo/place");
    assert.deepEqual([place?.outcome.status, place?.outcome.status === "failed" && place.outcome.reason], ["failed", "offline"]);
    assert.match(textOf(r), /not looked up yet/);
});

test("a run that never ends is stopped by the runner's timeout", async () => {
    const doc = `<!--[kept t/spin]-->x<!--[kept/end]-->\n<!--action\n{:id :t/spin :on :open :fn (fn [r] {:keep (reduce + 0 (map (fn [n] (reduce + 0 (range 1000))) (range 100000000)))})}\n-->`;
    const r = await refresh(b, { format: "markdown", text: doc }, { event: "open", now, zone: null, grants: {}, perform, timeoutMs: 200 });
    const o = r.results[0]?.outcome;
    assert.ok(o?.status === "failed" && (o.reason === "timeout" || o.reason === "limit"), JSON.stringify(o));
});

test("the engine's own client refuses what isn't https, and names a host that doesn't exist as offline", async () => {
    const d: HttpDescription = { method: "GET", url: "http://a.example/", headers: [], body: null, timeoutMs: 2000, maxBytes: 1000, maxRedirects: 0, redirectHosts: [] };
    assert.deepEqual(await opWithin<Performed>(b, "http", d, 4000), { failed: "error", message: '"http://a.example/" isn\'t an https:// address' });
    const gone = await opWithin<Performed>(b, "http", { ...d, url: "https://no-such-host.invalid/" }, 4000);
    assert.deepEqual(gone, { failed: "offline", message: "couldn't reach no-such-host.invalid" });
});

test("an action read from its own file rolls from the system's seed and asks for a row", async () => {
    const edn = `{:id :game/roll :on :tap :needs {:who true :add ["scores.table"]}
 :fn (fn [r env ctx]
       (let [n (+ 1 (rand-int 6))]
         {:keep n :add {:to "scores.table" :row {"who" (get (:member ctx) :name) "roll" n}}}))}`;
    const doc = { format: "markdown" as const, text: "Roll: <!--[kept game/roll]-->?<!--[kept/end]-->\n", files: { "actions/game/roll.edn": edn } };
    const grants = { [describe(b, edn).hash]: { who: true, add: ["scores.table"] } };
    const r = await refresh(b, doc, { event: { tap: "m:0" }, now, zone: null, ctx: { member: { id: "m1", name: "Sam" } }, grants, perform, timeoutMs: 5000 });
    assert.match(textOf(r), /-->[1-6]<!--\[kept\/end\]-->/);
    assert.equal(r.adds.length, 1);
    assert.equal(r.adds[0]!.to, "scores.table");
    assert.equal(r.adds[0]!.row.who, "Sam");
    assert.ok(Number(r.adds[0]!.row.roll) >= 1 && Number(r.adds[0]!.row.roll) <= 6);
});

test("a tap says which part and command, and what's put aside comes back", async () => {
    const action = `{:id :t/poll :on :tap :commands [[:choose "Choose"] [:clear "Clear"]]
      :fn (fn [r env ctx]
            (if (= (:trigger ctx) [:command :clear]) {:state nil :show "none"}
              {:state (conj (or (:state ctx) []) (:part ctx)) :show (str/join ", " (conj (or (:state ctx) []) (:part ctx)))}))}`;
    const doc = { format: "markdown" as const, text: `<!--action ${action}-->\n\n<!--[kept t/poll]-->\n<!--[kept/end]-->\n` };
    const go = (event: Tap, states: State[]) => refresh(b, doc, { event, states, now, zone: null, grants: {}, perform, timeoutMs: 5000 });
    const first = await go({ tap: "m:0", part: "sushi" }, []);
    assert.deepEqual(first.states, [{ action: "t/poll", inputs: first.results[0]!.run.inputs, stateEdn: '["sushi"]' }]);
    const second = await go({ tap: "m:0", part: "tacos" }, first.states);
    const { outcome } = second.results[0]!;
    assert.equal(outcome.status === "done" && outcome.show, "sushi, tacos");
    // Only this device has it: the document isn't written to.
    assert.equal(second.doc, doc);
    const cleared = await go({ tap: "m:0", command: "clear" }, second.states);
    assert.equal(cleared.states[0]!.stateEdn, "nil");
});
