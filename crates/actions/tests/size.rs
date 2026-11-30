//! What a run may keep, read and be run by (`docs/actions/running.md`).

use serde_json::{json, Value as J};
use workspace_actions::api::call;
use workspace_actions::size::{over, DOCUMENT_KEPT_BYTES, KEPT_BYTES, READ_BYTES};
use workspace_edn::{print, read, Value};

fn c(op: &str, input: J) -> J {
    let out: J = serde_json::from_str(&call(op, &input.to_string(), &mut || false)).unwrap();
    assert!(out.get("error").is_none(), "{op}: {out}");
    out
}

fn run(body: &str, limits: J) -> J {
    let edn = format!("{{:id :a/b :on :open :fn (fn [_ env ctx] {body})}}");
    c(
        "run",
        json!({ "edn": edn, "input": "{:request nil :ctx {} :granted {}}", "answers": [], "limits": limits }),
    )
}

#[test]
fn the_size_found_is_never_less_than_what_is_printed() {
    for text in [
        "nil",
        "true",
        "12",
        "-3.5",
        "\"\"",
        "\"a\\\"b\\\\c\\n\"",
        ":a/b",
        "[1 2 3]",
        "[]",
        "{}",
        "{:a 1 :b [2 3]}",
        "#{1 2 3}",
        "#inst \"2026-11-30T00:00:00Z\"",
        "{:a {:b {:c \"é👍\"}}}",
        "(a b \"c\")",
        "[[[[]]]]",
        "12345678901234567890N",
        "1.5M",
        "\\a",
    ] {
        let v = read(text).unwrap();
        let n = print(&v).len();
        assert!(over(&v, n.saturating_sub(1)), "{text} isn't over {}", n - 1);
        assert!(!over(&v, n + n / 4 + 4), "{text} takes {n}");
    }
}

#[test]
fn a_result_past_the_limit_fails_and_one_at_it_doesnt() {
    let fits = run(
        "{:keep (str (reduce (fn [a _] (str a a)) \"x\" (range 15)))}",
        J::Null,
    );
    assert_eq!(fits["status"], "done");
    for body in [
        "{:keep (reduce (fn [a _] (str a a)) \"x\" (range 17))}",
        "{:show (reduce (fn [a _] (str a a)) \"x\" (range 17))}",
        "{:keep (range 7000000)}",
        "{:keep (map (fn [n] {:a n}) (range 20000))}",
    ] {
        let out = run(body, J::Null);
        assert_eq!(
            (&out["status"], &out["reason"]),
            (&json!("failed"), &json!("limit")),
            "{body}: {out}"
        );
        assert!(out["message"].as_str().unwrap().contains("64 KB"), "{out}");
    }
}

#[test]
fn a_device_may_lower_a_limit_and_never_raise_it() {
    assert_eq!(
        run("{:keep \"0123456789\"}", json!({ "keptBytes": 5 }))["reason"],
        "limit"
    );
    assert_eq!(
        run(
            "{:keep (reduce (fn [a _] (str a a)) \"x\" (range 17))}",
            json!({ "keptBytes": 1u64 << 40 })
        )["reason"],
        "limit"
    );
    assert_eq!(
        run(
            "{:keep (count (range 100000))}",
            json!({ "heldBytes": 1000 })
        )["reason"],
        "limit"
    );
    assert_eq!(
        run(
            "{:keep (count (range 100000))}",
            json!({ "heldBytes": 1u64 << 50 })
        )["status"],
        "done"
    );
    for bad in [
        json!({ "keptBytes": 0 }),
        json!({ "keptBytes": -1 }),
        json!({ "heldBytes": "x" }),
    ] {
        let edn = "{:id :a/b :on :open :fn (fn [] {:keep 1})}";
        let out = call(
            "run",
            &json!({ "edn": edn, "input": "{}", "limits": bad }).to_string(),
            &mut || false,
        );
        assert!(out.contains("more than 0"), "{out}");
    }
}

const ACTION: &str = "<!--action\n{:id :a/b :on :open :fn (fn [] {:keep 1})}\n-->\n";

fn apply(text: &str, results: &[(&str, String)]) -> J {
    let results: Vec<J> = results
        .iter()
        .map(|(k, v)| json!({ "key": k, "action": "a/b", "inputs": "nil", "at": "2026-11-30T09:00:00Z", "keepEdn": v }))
        .collect();
    c(
        "apply",
        json!({ "format": "markdown", "text": text, "results": results }),
    )
}

#[test]
fn a_value_that_grows_as_its_written_is_measured_as_its_written() {
    let doc = format!("A: <!--[kept a/b]-->old<!--[kept/end]--> x\n\n{ACTION}");
    // Each < is four bytes as Markdown.
    let grows = print(&Value::Str("<".repeat(KEPT_BYTES / 2)));
    let out = apply(&doc, &[("m:0", grows)]);
    assert_eq!(out["text"], doc);
    assert_eq!(out["problems"][0]["about"], "m:0");
    let fits = print(&Value::Str("a".repeat(KEPT_BYTES - 10)));
    let out = apply(&doc, &[("m:0", fits)]);
    assert_eq!(out["problems"], json!([]));
    // A host can't write one past it by mistake, whatever the run was allowed.
    let out = apply(
        &doc,
        &[("m:0", print(&Value::Str("a".repeat(KEPT_BYTES + 1))))],
    );
    assert_eq!(out["text"], doc);
}

#[test]
fn a_document_holds_only_so_much_and_one_past_it_may_shrink() {
    let each = "a".repeat(60_000);
    let n = DOCUMENT_KEPT_BYTES / each.len() + 4;
    let doc: String = (0..n)
        .map(|_| "A: <!--[kept a/b]-->old<!--[kept/end]--> x\n\n".to_string())
        .collect::<String>()
        + ACTION;
    let keys: Vec<String> = (0..n).map(|i| format!("m:{i}")).collect();
    let all: Vec<(&str, String)> = keys
        .iter()
        .map(|k| (k.as_str(), print(&Value::Str(each.clone()))))
        .collect();
    let out = apply(&doc, &all);
    let text = out["text"].as_str().unwrap();
    assert!(
        text.len() < DOCUMENT_KEPT_BYTES + doc.len(),
        "{}",
        text.len()
    );
    assert!(out["problems"].as_array().unwrap().len() >= 3);
    // Past it (written by another app): smaller is kept, larger isn't.
    let past: String = (0..n)
        .map(|_| format!("A: <!--[kept a/b]-->{each}<!--[kept/end]--> x\n\n"))
        .collect::<String>()
        + ACTION;
    let out = apply(&past, &[("m:0", print(&Value::Str("small".into())))]);
    assert_eq!(out["problems"], json!([]));
    assert!(out["text"].as_str().unwrap().len() < past.len());
    let out = apply(&past, &[("m:0", print(&Value::Str("b".repeat(64_000))))]);
    assert_eq!(out["text"], past);
}

#[test]
fn a_value_that_keeps_growing_from_itself_stops() {
    let mut text = "A: <!--[kept a/b]-->x<!--[kept/end]--> x\n\n<!--action\n{:id :a/b :on :open :fn (fn [_ env {:keys [last]}] {:keep (str \"y\" last last)})}\n-->\n".to_string();
    let mut sizes = Vec::new();
    for n in 0..40 {
        let p = c(
            "plan",
            json!({ "format": "markdown", "text": text, "event": "open", "now": format!("2026-11-30T09:{n:02}:00Z"), "grants": {} }),
        );
        let r = &p["runs"][0];
        let out = c(
            "run",
            json!({ "edn": r["edn"], "input": r["input"], "answers": [] }),
        );
        if out["status"] == "done" {
            let applied = c(
                "apply",
                json!({ "format": "markdown", "text": text, "results": [{ "key": "m:0", "action": "a/b", "inputs": r["inputs"], "at": format!("2026-11-30T09:{n:02}:00Z"), "keepEdn": out["keepEdn"] }] }),
            );
            text = applied["text"].as_str().unwrap().to_string();
        }
        sizes.push(text.len());
    }
    assert!(sizes.iter().all(|s| *s < KEPT_BYTES + 1000), "{sizes:?}");
    assert_eq!(sizes[39], sizes[30], "it stopped");
}

#[test]
fn a_canvas_and_a_table_keep_no_more() {
    let canvas = json!({ "nodes": [{ "id": "n", "type": "text", "text": "old", "x-action": "a/b" }], "x-actions": { "a/b": "{:id :a/b :on :open :fn (fn [] {:keep 1})}" } }).to_string();
    let big = print(&Value::Str("\"".repeat(KEPT_BYTES / 2 + 10)));
    let r = |key: &str| json!([{ "key": key, "action": "a/b", "inputs": "nil", "at": "2026-11-30T09:00:00Z", "keepEdn": big }]);
    let out = c(
        "apply",
        json!({ "format": "canvas", "text": canvas, "results": r("n:n") }),
    );
    assert_eq!(out["text"], canvas);
    assert_eq!(out["problems"][0]["about"], "n:n");
    let schema = json!({ "fields": [{ "name": "a" }, { "name": "b", "x-action": "a/b" }], "x-actions": { "a/b": "{:id :a/b :on :open :fn (fn [r] {:keep 1})}" } }).to_string();
    let rows = "{\"id\":\"r1\",\"a\":1}\n";
    let d = c(
        "read",
        json!({ "format": "table", "schema": schema, "rows": rows }),
    );
    let place = &d["places"][0];
    let out = c(
        "apply",
        json!({ "format": "table", "schema": schema, "rows": rows, "results": [{ "key": place["key"], "action": "a/b", "inputs": place["inputs"], "at": "2026-11-30T09:00:00Z", "keepEdn": big }] }),
    );
    assert_eq!(out["rows"], rows);
    assert_eq!(out["problems"].as_array().unwrap().len(), 1, "{out}");
}

#[test]
fn a_file_read_is_no_larger_than_it_may_be() {
    let req = "{:op :read :path \"a.txt\"}";
    let out = c(
        "answer",
        json!({ "requestEdn": req, "text": "x".repeat(READ_BYTES as usize + 1) }),
    );
    assert!(
        out["answerEdn"]
            .as_str()
            .unwrap()
            .contains(":failed :error"),
        "{}",
        &out.to_string()[..200]
    );
    let out = c("answer", json!({ "requestEdn": req, "text": "x" }));
    assert!(out["answerEdn"].as_str().unwrap().contains(":value"));
    let rows = "x".repeat(READ_BYTES as usize / 2 + 1);
    let out = c(
        "answer",
        json!({ "requestEdn": "{:op :read :path \"a.table\"}", "table": { "tables": [{ "name": "a", "schema": "{}", "rows": [rows, rows] }] } }),
    );
    assert!(out["answerEdn"]
        .as_str()
        .unwrap()
        .contains(":failed :error"));
}

#[test]
fn a_change_runs_once_a_minute_or_once_a_fresh_and_a_future_record_holds_no_longer() {
    let doc = |fresh: &str, at: &str| {
        format!("A: <!--[kept a/b{at}]-->x<!--[kept/end]--> x\n\n<!--action\n{{:id :a/b :on [:change \"b.txt\"]{fresh} :fn (fn [] {{:keep 1}})}}\n-->\n")
    };
    let held = |fresh: &str, at: &str, now: &str| {
        let at = if at.is_empty() {
            String::new()
        } else {
            format!(" :at #inst \"{at}\"")
        };
        let p = c(
            "plan",
            json!({ "format": "markdown", "text": doc(fresh, &at), "event": { "change": "b.txt" }, "now": now, "grants": {} }),
        );
        assert_eq!(
            p["runs"].as_array().unwrap().len() + p["held"].as_array().unwrap().len(),
            1,
            "{p}"
        );
        p["held"][0]["until"].as_str().map(str::to_string)
    };
    assert_eq!(held("", "", "2026-11-30T09:00:30Z"), None);
    assert_eq!(
        held("", "2026-11-30T09:00:00Z", "2026-11-30T09:00:30Z").as_deref(),
        Some("2026-11-30T09:01:00Z")
    );
    assert_eq!(
        held("", "2026-11-30T09:00:00Z", "2026-11-30T09:01:00Z"),
        None
    );
    assert_eq!(
        held(
            " :fresh {:minutes 5}",
            "2026-11-30T09:00:00Z",
            "2026-11-30T09:02:00Z"
        )
        .as_deref(),
        Some("2026-11-30T09:05:00Z")
    );
    assert_eq!(
        held(
            " :fresh {:seconds 20}",
            "2026-11-30T09:00:00Z",
            "2026-11-30T09:00:30Z"
        ),
        None
    );
    assert_eq!(
        held(
            " :fresh {:seconds 1}",
            "2026-11-30T09:00:00Z",
            "2026-11-30T09:00:05Z"
        )
        .as_deref(),
        Some("2026-11-30T09:00:10Z")
    );
    assert_eq!(
        held("", "2030-01-01T00:00:00Z", "2026-11-30T09:00:00Z"),
        None
    );
    assert_eq!(
        held("", "2026-11-30T09:00:20Z", "2026-11-30T09:00:00Z").as_deref(),
        Some("2026-11-30T09:01:20Z")
    );
}
