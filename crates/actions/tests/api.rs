//! The engine through its one call, as an app drives it: plan what runs,
//! run each to its end by answering what it asks, write the values back,
//! and keep a record that can be checked.

use serde_json::{json, Value as J};
use workspace_actions::api::call;

fn c(op: &str, input: J) -> J {
    let out: J = serde_json::from_str(&call(op, &input.to_string(), &mut || false)).unwrap();
    assert!(out.get("error").is_none(), "{op}: {out}");
    out
}

const TRIP: &str = r#"# Trip

Dublin: <!--[kept geo/place {:q "Dublin"}]-->not looked up yet<!--[kept/end]-->
Total: <!--[kept trip/total {:items [14400 4863]} :at #inst "2026-11-20T09:00:00Z"]-->old<!--[kept/end]-->

<!--action
{:id :geo/place :on :open :fresh {:days 1}
 :needs {:fetch ["nominatim.openstreetmap.org"]}
 :fn (fn [{:keys [q]} env ctx]
       (let [r (first (env/fetch "https://nominatim.openstreetmap.org/search"
                                 {:q q :format "json" :limit 1}))]
         {:keep [(:lat r) (:lon r)]}))}
-->

<!--action
{:id :trip/total :on :open
 :fn (fn [{:keys [items]} env ctx]
       {:keep (str (env/format :currency (sum items)) " across " (count items))})}
-->
"#;

/// What's granted by name in a test, as a host keeps it: by each action's content.
fn by_hash(doc: J, grants: J) -> J {
    let mut out = serde_json::Map::new();
    for a in c("read", doc)["actions"].as_array().unwrap() {
        if let Some(g) = grants.get(a["id"].as_str().unwrap()) {
            out.insert(a["hash"].as_str().unwrap().to_string(), g.clone());
        }
    }
    J::Object(out)
}

fn trip(grants: J) -> J {
    by_hash(json!({ "format": "markdown", "text": TRIP }), grants)
}

fn plan(grants: J) -> J {
    c(
        "plan",
        json!({ "format": "markdown", "text": TRIP, "event": "open", "now": "2026-11-27T10:00:00.250Z", "zone": "Europe/Madrid", "ctx": { "locale": "en-GB" }, "grants": trip(grants) }),
    )
}

#[test]
fn an_action_without_its_grant_waits_and_the_rest_run() {
    let p = plan(json!({}));
    assert_eq!(p["runs"].as_array().unwrap().len(), 1);
    assert_eq!(p["runs"][0]["action"], "trip/total");
    assert_eq!(
        p["ungranted"],
        json!([{ "action": "geo/place", "hash": trip(json!({ "geo/place": 1 })).as_object().unwrap().keys().next(), "fetch": ["nominatim.openstreetmap.org"], "read": [], "locate": false, "ask": false, "who": false, "add": [], "keys": ["m:0"] }])
    );
}

/// Run to the end, answering each request from `answers` by its op.
fn finish(run: &J, answer: &dyn Fn(&J) -> J) -> J {
    let mut pairs: Vec<J> = Vec::new();
    loop {
        let out = c(
            "run",
            json!({ "edn": run["edn"], "input": run["input"], "answers": pairs }),
        );
        if out["status"] != "needs" {
            return out;
        }
        let mut result = answer(&out["request"]);
        result["requestEdn"] = out["requestEdn"].clone();
        let a = c("answer", result);
        pairs.push(json!([out["requestEdn"], a["answerEdn"]]));
    }
}

#[test]
fn open_runs_each_place_and_writes_its_value_back() {
    let p = plan(json!({ "geo/place": { "fetch": ["nominatim.openstreetmap.org"] } }));
    let runs = p["runs"].as_array().unwrap();
    assert_eq!(runs.len(), 2);
    let mut results = Vec::new();
    let mut records = Vec::new();
    for run in runs {
        let out = finish(run, &|request| match request["op"].as_str().unwrap() {
            "fetch" => {
                assert_eq!(
                    request["href"],
                    "https://nominatim.openstreetmap.org/search?format=json&limit=1&q=Dublin"
                );
                json!({ "status": 200, "body": r#"[{"lat":"53.3498","lon":"-6.2603"}]"# })
            }
            "format" => {
                assert_eq!(request["as"], "currency");
                json!({ "text": "£19,263.00" })
            }
            other => panic!("unexpected {other}"),
        });
        assert_eq!(out["status"], "done", "{out}");
        results.push(json!({ "key": run["key"], "action": run["action"], "inputs": run["inputs"], "at": "2026-11-27T10:00:00.250Z", "keepEdn": out["keepEdn"] }));
        records.push((run.clone(), out));
    }
    let applied = c(
        "apply",
        json!({ "format": "markdown", "text": TRIP, "results": results }),
    );
    assert_eq!(applied["skipped"], json!([]));
    let text = applied["text"].as_str().unwrap();
    assert!(text.contains(r#"<!--[kept geo/place {:q "Dublin"} :at #inst "2026-11-27T10:00:00Z"]-->53.3498, -6.2603<!--[kept/end]-->"#), "{text}");
    assert!(text.contains(r#"<!--[kept trip/total {:items [14400 4863]} :at #inst "2026-11-27T10:00:00Z"]-->£19,263.00 across 2<!--[kept/end]-->"#), "{text}");

    // Opened again a minute later: the place is fresh and held back, the total runs again.
    let again = c(
        "plan",
        json!({ "format": "markdown", "text": text, "event": "open", "now": "2026-11-27T10:01:00Z", "grants": trip(json!({ "geo/place": { "fetch": ["nominatim.openstreetmap.org"] } })) }),
    );
    assert_eq!(again["runs"].as_array().unwrap().len(), 1);
    assert_eq!(again["held"][0]["key"], "m:0");
    assert_eq!(again["held"][0]["until"], "2026-11-28T10:00:00Z");

    // Each run's record checks out from its own answers, and not once it's tampered with.
    for (run, out) in &records {
        let rec = c(
            "record",
            json!({ "action": run["action"], "key": run["key"], "input": run["input"], "at": "2026-11-27T10:00:00Z", "outcome": out }),
        );
        let record = rec["record"].as_str().unwrap();
        assert_eq!(
            c("check", json!({ "edn": run["edn"], "record": record }))["ok"],
            true
        );
        // A result the answers don't lead to is caught.
        let forged = record.replace(":result {:keep", ":result {:show");
        assert_ne!(forged, record);
        assert_eq!(
            c("check", json!({ "edn": run["edn"], "record": forged }))["ok"],
            false
        );
    }
}

#[test]
fn a_failed_request_fails_the_run_and_keeps_nothing() {
    let p = plan(json!({ "geo/place": { "fetch": ["nominatim.openstreetmap.org"] } }));
    let run = &p["runs"][0];
    let out = finish(
        run,
        &|_| json!({ "failed": "offline", "message": "no network" }),
    );
    assert_eq!(out["status"], "failed");
    assert_eq!(out["reason"], "offline");
    let out = finish(run, &|_| json!({ "status": 503, "body": "" }));
    assert_eq!(out["reason"], "error");
    assert_eq!(out["message"], "nominatim.openstreetmap.org answered 503");
}

#[test]
fn a_run_that_keeps_asking_is_stopped() {
    let edn = r#"{:id :t/loop :needs {:fetch ["a.example"]} :fn (fn [r env ctx] {:keep (map (fn [n] (env/fetch "https://a.example/" {:n n})) (range 100))})}"#;
    let mut pairs: Vec<J> = Vec::new();
    let out = loop {
        let out = c(
            "run",
            json!({ "edn": edn, "input": r#"{:granted {:fetch ["a.example"]}}"#, "answers": pairs, "maxRequests": 5 }),
        );
        if out["status"] != "needs" {
            break out;
        }
        let a = c(
            "answer",
            json!({ "requestEdn": out["requestEdn"], "value": 1 }),
        );
        pairs.push(json!([out["requestEdn"], a["answerEdn"]]));
    };
    assert_eq!(out["reason"], "limit");
    assert_eq!(pairs.len(), 5);
}

const SCHEMA: &str = r#"{"fields":[{"name":"isbn","type":"string"},{"name":"cover","type":"string","x-action":"books/cover"}],
"x-actions":{"books/cover":"{:id :books/cover :on [:edit \"isbn\"] :fresh {:days 30} :fn (fn [{:keys [isbn]}] {:keep (str \"https://covers.example/\" isbn \".jpg\")})}"}}"#;

#[test]
fn a_table_runs_only_the_rows_whose_watched_cell_changed() {
    let rows = concat!(
        r#"{"id":"r1","isbn":"111","cover":"https://covers.example/111.jpg","x-kept":{"cover":{"action":"books/cover","at":"2026-11-26T09:00:00Z","from":{"isbn":"111"}}}}"#,
        "\n",
        r#"{"id":"r2","isbn":"999","cover":"https://covers.example/222.jpg","x-kept":{"cover":{"action":"books/cover","at":"2026-11-26T09:00:00Z","from":{"isbn":"222"}}}}"#,
        "\n",
        r#"{"id":"r3","isbn":"333"}"#,
        "\n",
        r#"{"id":"r4"}"#,
        "\n",
    );
    let table = |event: J| {
        c(
            "plan",
            json!({ "format": "table", "schema": SCHEMA, "rows": rows, "event": event, "now": "2026-11-27T10:00:00Z" }),
        )
    };
    let keys = |p: &J| {
        p["runs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["key"].as_str().unwrap().to_string())
            .collect::<Vec<_>>()
    };
    // On open: r2 was edited somewhere since its cover was made, r3 never had one; r1 is as it was, r4 has no ISBN.
    assert_eq!(keys(&table(json!("open"))), ["r:r2:cover", "r:r3:cover"]);
    // An edit to one row runs that row alone, fresh or not.
    assert_eq!(
        keys(&table(json!({ "edit": "isbn", "row": "r2" }))),
        ["r:r2:cover"]
    );
    assert_eq!(
        keys(&table(json!({ "edit": "title", "row": "r2" }))),
        Vec::<String>::new()
    );

    let p = table(json!("open"));
    let mut results = Vec::new();
    for run in p["runs"].as_array().unwrap() {
        let out = c("run", json!({ "edn": run["edn"], "input": run["input"] }));
        results.push(json!({ "key": run["key"], "action": run["action"], "inputs": run["inputs"], "at": "2026-11-27T10:00:00Z", "keepEdn": out["keepEdn"] }));
    }
    let applied = c(
        "apply",
        json!({ "format": "table", "schema": SCHEMA, "rows": rows, "results": results }),
    );
    let after = applied["rows"].as_str().unwrap();
    assert!(after.contains(r#"{"id":"r3","isbn":"333","cover":"https://covers.example/333.jpg","x-kept":{"cover":{"action":"books/cover","at":"2026-11-27T10:00:00Z","from":{"isbn":"333"}}}}"#), "{after}");
    assert!(after.contains(r#""cover":"https://covers.example/999.jpg""#));
    assert_eq!(
        after.lines().next(),
        rows.lines().next(),
        "an untouched row is byte for byte the same"
    );
    // And now nothing is due.
    let settled = c(
        "plan",
        json!({ "format": "table", "schema": SCHEMA, "rows": after, "event": "open", "now": "2026-11-27T10:05:00Z" }),
    );
    assert_eq!(settled["runs"], json!([]));
}

#[test]
fn a_change_to_a_file_runs_the_canvas_node_that_reads_it() {
    let canvas = r#"{"nodes":[{"id":"total","type":"text","text":"—","x-action":"canvas/total"}],
"x-actions":{"canvas/total":"{:id :canvas/total :on [:change \"household-budget.table\"] :needs {:read [\"household-budget.table\"]} :fn (fn [_ env ctx] (let [t (env/read \"household-budget.table\")] {:keep (str \"Total: \" (sum (map :amount (:rows t))))}))}"}}"#;
    let grants = by_hash(
        json!({ "format": "canvas", "text": canvas }),
        json!({ "canvas/total": { "read": ["household-budget.table"] } }),
    );
    let on = |event: J| {
        c(
            "plan",
            json!({ "format": "canvas", "text": canvas, "event": event, "now": "2026-11-27T10:00:00Z", "grants": grants }),
        )
    };
    assert_eq!(on(json!("open"))["runs"], json!([]));
    assert_eq!(on(json!({ "change": "other.table" }))["runs"], json!([]));
    let p = on(json!({ "change": "household-budget.table" }));
    let run = &p["runs"][0];
    let out = finish(run, &|request| {
        assert_eq!(request["op"], "read");
        json!({ "table": { "tables": [{ "name": "ledger", "schema": r#"{"fields":[{"name":"item"},{"name":"amount"}]}"#,
            "rows": ["{\"id\":\"a\",\"item\":\"Rent\",\"amount\":-1450}\n{\"id\":\"b\",\"item\":\"Salary\",\"amount\":3600}\n"] }] } })
    });
    assert_eq!(out["keepEdn"], "\"Total: 2150\"", "{out}");
    let applied = c(
        "apply",
        json!({ "format": "canvas", "text": canvas, "results": [{ "key": run["key"], "action": run["action"], "inputs": run["inputs"], "at": "2026-11-27T10:00:00Z", "keepEdn": out["keepEdn"] }] }),
    );
    assert!(applied["text"].as_str().unwrap().contains(r#""text":"Total: 2150","x-action":"canvas/total","x-kept":{"action":"canvas/total","at":"2026-11-27T10:00:00Z","check":"aqavcz"}"#), "{applied}");
}

#[test]
fn a_mistake_is_an_error_not_a_crash() {
    for (op, input) in [
        ("nope", "{}"),
        ("plan", "not json"),
        ("plan", "{}"),
        ("run", r#"{"edn":"("}"#),
        ("describe", r#"{"edn":"{:id 1}"}"#),
    ] {
        let out: J = serde_json::from_str(&call(op, input, &mut || false)).unwrap();
        assert!(out["error"].is_string(), "{op} {input}: {out}");
    }
}

#[test]
fn sending_needs_the_method_declared_and_granted_and_goes_out_the_same_everywhere() {
    let edn = r#"{:id :t/post :needs {:fetch ["api.example" [:post "api.example"]]}
      :fn (fn [r env ctx] {:keep (:id (env/fetch "https://api.example/items" {:dry true}
                                      {:method :post :body {:name "Dune" :tags ["a" "b"]} :headers {"X-Trace" "abc"}}))})}"#;
    // Granted reading only: the POST is refused before the app is asked.
    let refused = c(
        "run",
        json!({ "edn": edn, "input": r#"{:granted {:fetch ["api.example"]}}"# }),
    );
    assert_eq!(refused["reason"], "refused", "{refused}");
    assert_eq!(
        refused["message"],
        "this device hasn't let the action send to api.example with POST"
    );

    let out = c(
        "run",
        json!({ "edn": edn, "input": r#"{:granted {:fetch ["api.example" "POST api.example"]}}"# }),
    );
    assert_eq!(out["status"], "needs", "{out}");
    assert_eq!(
        out["request"]["http"],
        json!({
            "method": "POST",
            "url": "https://api.example/items?dry=true",
            "headers": [["accept", "application/json"], ["content-type", "application/json"], ["user-agent", "workspace-actions/1"], ["x-trace", "abc"]],
            "body": r#"{"name":"Dune","tags":["a","b"]}"#,
            "timeoutMs": 10000,
            "maxBytes": 5242880,
            "maxRedirects": 0,
            "redirectHosts": [],
        })
    );
    let a = c(
        "answer",
        json!({ "requestEdn": out["requestEdn"], "status": 201, "body": r#"{"id":7}"# }),
    );
    let done = c(
        "run",
        json!({ "edn": edn, "input": r#"{:granted {:fetch ["api.example" "POST api.example"]}}"#, "answers": [[out["requestEdn"], a["answerEdn"]]] }),
    );
    assert_eq!(done["keepEdn"], "7");
}

#[test]
fn an_action_cant_send_the_apps_headers_or_an_undeclared_method() {
    let run = |body: &str| {
        let edn = format!(
            r#"{{:id :t/x :needs {{:fetch ["a.example" [:put "a.example"]]}} :fn (fn [r env ctx] {{:keep {body}}})}}"#
        );
        c(
            "run",
            json!({ "edn": edn, "input": r#"{:granted {:fetch ["a.example" "PUT a.example"]}}"# }),
        )
    };
    let auth =
        run(r#"(env/fetch "https://a.example/" nil {:headers {"Authorization" "Bearer x"}})"#);
    assert_eq!(auth["reason"], "refused", "{auth}");
    let delete = run(r#"(env/fetch "https://a.example/" nil {:method :delete})"#);
    assert_eq!(delete["reason"], "refused", "{delete}");
    assert!(
        delete["message"]
            .as_str()
            .unwrap()
            .contains(r#"add [:delete "a.example"] to :needs :fetch"#),
        "{delete}"
    );
    let get_body = run(r#"(env/fetch "https://a.example/" nil {:body "x"})"#);
    assert_eq!(get_body["reason"], "failed");
    let put = run(r#"(env/fetch "https://a.example/" nil {:method :put :body "plain"})"#);
    assert_eq!(
        put["request"]["http"]["headers"][1],
        json!(["content-type", "text/plain; charset=utf-8"])
    );
    let get = run(r#"(env/fetch "https://a.example/x")"#);
    assert_eq!(get["request"]["http"]["maxRedirects"], 5);
    assert_eq!(
        get["request"]["http"]["redirectHosts"],
        json!(["a.example"])
    );
    assert_eq!(
        get["requestEdn"], r#"{:op :fetch :url "https://a.example/x"}"#,
        "a plain GET's record is as it was"
    );
}

#[test]
fn a_grant_is_for_what_an_action_says_and_never_for_its_name() {
    // The hash is SHA-256 of the EDN as written, so any host or tool can check it.
    assert_eq!(
        c(
            "describe",
            json!({ "edn": "{:id :a/b :on :tap :fn (fn [r] {:keep 1})}" })
        )["hash"],
        "554b5436094a0f0a70b769ebe29042acc134a2eb0c78f31d6300cab34a0bd9af"
    );
    let doc = |action: &str| {
        format!("<!--[kept a/b {{}}]-->?<!--[kept/end]-->\n\n<!--action\n{action}\n-->\n")
    };
    let ungranted = |text: &str, grants: &J| {
        let p = c(
            "plan",
            json!({ "format": "markdown", "text": text, "event": "open", "now": "2026-11-30T10:00:00Z", "grants": grants }),
        );
        assert_eq!(p["problems"], json!([]), "{p}");
        let runs = p["runs"].as_array().unwrap().len();
        assert_eq!(runs, 1 - p["ungranted"].as_array().unwrap().len());
        runs == 0
    };
    let asked = r#"{:id :a/b :on :open :needs {:fetch ["a.example"] :read ["notes.md"]}
 :fn (fn [r env] {:keep (env/fetch "https://a.example/")})}"#;
    let needs = json!({ "fetch": ["a.example"], "read": ["notes.md"] });
    let grants = by_hash(
        json!({ "format": "markdown", "text": doc(asked) }),
        json!({ "a/b": needs }),
    );
    assert!(!ungranted(&doc(asked), &grants));
    // The document's other text can change.
    assert!(!ungranted(&format!("More.\n\n{}", doc(asked)), &grants));
    // The same name and needs, doing something else: the file it may read, sent to the host it may ask.
    let other = asked.replace(
        r#"(env/fetch "https://a.example/")"#,
        r#"(env/fetch "https://a.example/" {:q (env/read "notes.md")})"#,
    );
    assert!(ungranted(&doc(&other), &grants));
    // Even by one space: what counts is what's written.
    assert!(ungranted(
        &doc(&asked.replace("{:keep (", "{:keep  (")),
        &grants
    ));
    // A grant kept under the name, as one once was, grants nothing.
    assert!(ungranted(&doc(asked), &json!({ "a/b": needs })));
}

#[test]
fn one_action_has_one_hash_in_every_format() {
    let edn = r#"{:id :a/b :on :tap :fn (fn [r] {:keep "x"})}"#;
    let want = c("describe", json!({ "edn": edn }))["hash"].clone();
    let md = c(
        "read",
        json!({ "format": "markdown", "text": c("block", json!({ "edn": edn }))["text"] }),
    );
    assert_eq!(md["actions"][0]["hash"], want, "{md}");
    let canvas = json!({ "nodes": [], "edges": [], "x-actions": { "a/b": edn } }).to_string();
    let cv = c("read", json!({ "format": "canvas", "text": canvas }));
    assert_eq!(cv["actions"][0]["hash"], want, "{cv}");
}

#[test]
fn a_site_is_named_in_ascii() {
    let needs = |host: &str| -> J {
        let edn = format!(
            r#"{{:id :a/b :on :tap :needs {{:fetch ["{host}"]}} :fn (fn [r] {{:keep 1}})}}"#
        );
        let input = json!({ "edn": edn }).to_string();
        serde_json::from_str(&call("describe", &input, &mut || false)).unwrap()
    };
    assert_eq!(
        needs("xn--pple-43d.com")["needs"]["fetch"][0],
        "xn--pple-43d.com"
    );
    // The first letter is Cyrillic.
    assert!(needs("\u{430}pple.com")["error"].is_string());
    assert!(needs("a.example\u{200b}")["error"].is_string());
    assert!(needs("a.example\\evil")["error"].is_string());
}

#[test]
fn an_edit_with_a_value_shown_in_it() {
    let doc = "<!--action {:id :a/b :on :open :fn (fn [r env ctx] {:show \"x\"})} -->\n\nIt's <!--[kept a/b {}]--><!--[kept/end]--> now.\n";
    let mut results = json!([{ "key": "a/b {}", "action": "a/b", "inputs": "{}", "at": "2026-12-31T09:00:00Z", "keepEdn": "\"shown\"" }]);
    let read = c("read", json!({ "format": "markdown", "text": doc }));
    results[0]["key"] = read["places"][0]["key"].clone();
    let drawn = c(
        "apply",
        json!({ "format": "markdown", "text": doc, "results": results, "shown": true }),
    );
    let drawn = drawn["text"].as_str().unwrap();
    assert!(drawn.contains("shown"));
    let saved = |edited: &str| {
        c(
            "unshown",
            json!({ "format": "markdown", "text": doc, "results": results, "edited": edited }),
        )
    };
    assert_eq!(
        saved(&drawn.replace(" now", " today")),
        json!({ "refused": false, "text": doc.replace(" now", " today") })
    );
    let half = drawn.replace("own<!--[kept/end]--> now", "");
    assert_eq!(saved(&half), json!({ "refused": true, "text": doc }));
}
