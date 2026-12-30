//! How far actions can go (`docs/actions/running.md`, Changes and Totals):
//! chains that end, on one device and across several, and what many runs add
//! up to.

use serde_json::{json, Value as J};
use workspace_actions::{api, chain};

fn op(name: &str, input: J) -> J {
    let out: J = serde_json::from_str(&api::call(name, &input.to_string(), &mut || false)).unwrap();
    assert_eq!(out["error"], J::Null, "{name}: {out}");
    out
}

/// A document whose actions each run when `watches` changes.
fn doc(ids: &[&str], on: &str) -> String {
    ids.iter()
        .map(|id| {
            format!("<!--action {{:id :{id} :on {on} :fn (fn [r env ctx] {{:keep 1}})}}-->\n\n<!--[kept {id}]-->\n<!--[kept/end]-->\n\n")
        })
        .collect()
}

fn plan(text: &str, path: &str, event: J, chain: J) -> J {
    op(
        "plan",
        json!({ "format": "markdown", "text": text, "path": path, "event": event, "chain": chain,
                "now": "2026-12-30T18:00:00Z", "zone": null, "ctx": {}, "grants": {} }),
    )
}

const ON: &str = "[:change \"x.md\"]";

fn changed() -> J {
    json!({ "change": "x.md" })
}

// ------------------------------------------------------------------ chains

#[test]
fn a_chain_that_comes_back_stops_whichever_devices_it_crossed() {
    // Each plan is a device that knows nothing but what the change carries.
    let a = plan(&doc(&["t/a"], ON), "a.md", changed(), J::Null);
    let first = a["runs"][0]["chain"].clone();
    assert_eq!(first.as_array().unwrap().len(), 1);
    let b = plan(&doc(&["t/b"], ON), "b.md", changed(), first);
    let second = b["runs"][0]["chain"].clone();
    assert_eq!(second.as_array().unwrap().len(), 2);
    let back = plan(&doc(&["t/a"], ON), "a.md", changed(), second.clone());
    assert_eq!(back["runs"], json!([]));
    assert!(back["held"][0]["why"]
        .as_str()
        .unwrap()
        .contains("led to this change"));
    assert_eq!(back["stopped"], json!(false));
    // Another action there isn't in the chain, nor the same name in another document.
    assert_eq!(
        plan(&doc(&["t/c"], ON), "a.md", changed(), second.clone())["runs"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        plan(&doc(&["t/a"], ON), "c.md", changed(), second)["runs"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn a_write_by_several_actions_stands_for_them_all() {
    let both = plan(&doc(&["t/a", "t/b"], ON), "a.md", changed(), J::Null);
    let back = plan(
        &doc(&["t/a", "t/b"], ON),
        "a.md",
        changed(),
        both["chain"].clone(),
    );
    assert_eq!(back["runs"], json!([]));
    assert_eq!(back["held"].as_array().unwrap().len(), 2);
}

#[test]
fn a_chain_ends_however_many_documents_it_has() {
    let mut carried = J::Null;
    let mut runs = 0;
    for n in 0..50 {
        let p = plan(&doc(&["t/a"], ON), &format!("{n}.md"), changed(), carried);
        if p["runs"] == json!([]) {
            assert_eq!(p["stopped"], json!(true));
            break;
        }
        runs += 1;
        carried = p["runs"][0]["chain"].clone();
    }
    assert_eq!(runs, chain::STEPS);
}

#[test]
fn what_is_not_a_chain_starts_nothing() {
    let step = chain::step("b.md", "t/b");
    for bad in [
        json!([]),
        json!("none"),
        json!({}),
        json!([1]),
        json!(["B.md"]),
        json!([step.to_uppercase()]),
        json!([format!("{step}0")]),
        json!(vec![step.clone(); chain::STEPS]),
    ] {
        let p = plan(&doc(&["t/a"], ON), "a.md", changed(), bad.clone());
        assert_eq!(
            (&p["runs"], &p["stopped"]),
            (&json!([]), &json!(true)),
            "{bad}"
        );
    }
}

#[test]
fn a_person_starts_again_whatever_led_there() {
    let own = json!([chain::step("a.md", "t/a")]);
    let text = doc(&["t/a"], &format!("#{{:tap :open {ON}}}"));
    for event in [json!({ "tap": "m:0" }), json!("open")] {
        let p = plan(&text, "a.md", event, own.clone());
        assert_eq!(
            p["runs"][0]["chain"], own,
            "a chain of its own, one step long"
        );
    }
}

#[test]
fn a_step_says_nothing_of_what_it_stands_for() {
    let step = chain::step("Pay/Sam.md", "pay/total");
    assert_eq!(step.len(), 16);
    assert!(step.bytes().all(|b| b.is_ascii_hexdigit()));
    // The document's name can't run into the action's.
    assert_ne!(chain::step("a", "b/c"), chain::step("a\0b", "/c"));
}

// ------------------------------------------------------------------ totals

fn spend(used: J, now: &str, more: J) -> J {
    op("spend", json!({ "now": now, "used": [used], "more": more }))["used"][0].clone()
}

fn spent(of: &str, used: &J, now: &str, lower: J) -> J {
    op(
        "spent",
        json!({ "now": now, "lower": lower, "of": [{ "of": of, "used": used }] }),
    )["spent"]
        .clone()
}

#[test]
fn an_hour_s_runs_run_out_and_come_back() {
    let most = op("limits", json!({}))["action"]["runs"]["hour"]
        .as_u64()
        .unwrap();
    let now = "2026-12-30T18:20:00Z";
    let nearly = spend(json!({}), now, json!({ "runs": most - 1 }));
    assert_eq!(spent("action", &nearly, now, J::Null), J::Null);
    let all = spend(nearly, now, json!({ "runs": 1 }));
    let s = spent("action", &all, now, J::Null);
    assert_eq!(s["until"], "2026-12-30T19:00:00Z");
    assert!(s["why"].as_str().unwrap().contains("runs"));
    assert_eq!(
        spent("action", &all, "2026-12-30T19:00:00Z", J::Null),
        J::Null
    );
}

#[test]
fn a_day_s_total_waits_for_its_oldest_hours() {
    let limits = op("limits", json!({}));
    let (hour, day) = (
        &limits["action"]["rows"]["hour"],
        &limits["action"]["rows"]["day"],
    );
    let (hour, day) = (hour.as_u64().unwrap(), day.as_u64().unwrap());
    let mut used = json!({});
    let mut h = 0;
    while h * (hour - 1) < day {
        used = spend(
            used,
            &format!("2026-12-30T{h:02}:10:00Z"),
            json!({ "rows": hour - 1 }),
        );
        h += 1;
    }
    let now = format!("2026-12-30T{h:02}:00:00Z");
    let s = spent("action", &used, &now, J::Null);
    assert!(s["why"].as_str().unwrap().contains("today"), "{s}");
    let until = s["until"].as_str().unwrap();
    assert!(
        until.starts_with("2026-12-31T00") || until.starts_with("2026-12-31T01"),
        "{s}"
    );
    assert_eq!(spent("action", &used, until, J::Null), J::Null);
}

#[test]
fn a_device_can_lower_a_limit_and_not_raise_it() {
    let now = "2026-12-30T18:20:00Z";
    let used = spend(json!({}), now, json!({ "requests": 5 }));
    let to = |n: u64| json!({ "site": { "requests": { "hour": n } } });
    assert_ne!(spent("site", &used, now, to(5)), J::Null);
    assert_eq!(spent("site", &used, now, to(6)), J::Null);
    let many = spend(json!({}), now, json!({ "requests": 1_000_000 }));
    assert_ne!(spent("site", &many, now, to(u64::MAX)), J::Null);
}

#[test]
fn hours_from_a_wrong_clock_or_long_ago_are_dropped() {
    let used =
        json!({ "1": { "runs": 9 }, "99999999": { "runs": 9 }, "x": { "runs": 9 }, "496050": 3 });
    assert_eq!(spend(used, "2026-12-30T18:20:00Z", json!({})), json!({}));
}

#[test]
fn a_run_says_what_it_used() {
    let edn = r#"{:id :t/a :needs {:fetch ["Example.com"]} :fn (fn [r env ctx] {:keep (env/fetch "https://Example.com/a" {})})}"#;
    let input = r#"{:request nil :ctx {} :granted {:fetch ["Example.com"]}}"#;
    let out = op("run", json!({ "edn": edn, "input": input }));
    assert!(out["computeUs"].is_u64());
    assert_eq!(out["request"]["site"], "example.com", "{out}");
    let answer = op(
        "answer",
        json!({ "requestEdn": out["requestEdn"], "status": 200, "body": "[1, 2]" }),
    );
    assert_eq!(answer["bytes"], 6);
}

#[test]
fn a_value_shows_only_so_many_pictures() {
    let text = "<!--action {:id :t/a :as [:p (for [n (range value)] [:img {:src \"a.png\"}])] :fn (fn [r env ctx] 1)}-->\n\n<!--[kept t/a]-->\n<!--[kept/end]-->\n";
    let most = op("limits", json!({}))["value"]["pictures"]
        .as_u64()
        .unwrap();
    let draw = |n: u64| {
        op(
            "apply",
            json!({ "format": "markdown", "text": text, "shown": true,
                    "results": [{ "key": "m:0", "action": "t/a", "inputs": "nil",
                                  "at": "2026-12-30T18:00:00Z", "keepEdn": n.to_string() }] }),
        )["problems"]
            .clone()
    };
    assert_eq!(draw(most), json!([]));
    assert!(draw(most + 1)[0]["message"]
        .as_str()
        .unwrap()
        .contains("pictures"));
}
