//! A canvas card kept by an action (`docs/actions/in-files.md`, JSON Canvas):
//! what's written in it, and when it's the person's own.

use serde_json::{json, Value as J};
use workspace_actions::api::call;

const NOW: &str = "2027-01-01T09:00:00Z";

fn c(op: &str, input: J) -> J {
    let out: J = serde_json::from_str(&call(op, &input.to_string(), &mut || false)).unwrap();
    assert!(out.get("error").is_none(), "{op}: {out}");
    out
}

/// Two cards kept by one action, and a plain one.
fn canvas(say: &str) -> String {
    json!({
        "nodes": [
            { "id": "one", "type": "text", "x": 0, "y": 0, "width": 200, "height": 60, "text": "—", "x-action": "a/say" },
            { "id": "two", "type": "text", "x": 0, "y": 90, "width": 200, "height": 60, "text": "", "x-action": "a/say" },
            { "id": "mine", "type": "text", "x": 300, "y": 0, "width": 200, "height": 60, "text": "Mine" }
        ],
        "edges": [],
        "x-actions": { "a/say": format!("{{:id :a/say :on :open :fn (fn [] {{:keep {say}}})}}") }
    })
    .to_string()
}

fn runs(text: &str) -> Vec<String> {
    let plan = c(
        "plan",
        json!({ "format": "canvas", "text": text, "event": "open", "now": NOW, "grants": {} }),
    );
    let keys = plan["runs"].as_array().unwrap().iter();
    keys.map(|r| r["key"].as_str().unwrap().to_string())
        .collect()
}

fn write(text: &str, keys: &[&str], keep: &str) -> J {
    let results: Vec<J> = keys
        .iter()
        .map(
            |k| json!({ "key": k, "action": "a/say", "inputs": "nil", "at": NOW, "keepEdn": keep }),
        )
        .collect();
    c(
        "apply",
        json!({ "format": "canvas", "text": text, "results": results }),
    )
}

fn kept(text: &str, keep: &str) -> String {
    write(text, &["n:one", "n:two"], keep)["text"]
        .as_str()
        .unwrap()
        .to_string()
}

fn card(text: &str, id: &str) -> J {
    let canvas: J = serde_json::from_str(text).unwrap();
    let nodes = canvas["nodes"].as_array().unwrap();
    nodes.iter().find(|n| n["id"] == id).unwrap().clone()
}

fn with(text: &str, id: &str, change: impl Fn(&mut J)) -> String {
    let mut canvas: J = serde_json::from_str(text).unwrap();
    let nodes = canvas["nodes"].as_array_mut().unwrap();
    change(nodes.iter_mut().find(|n| n["id"] == id).unwrap());
    canvas.to_string()
}

fn edited(text: &str, id: &str) -> bool {
    let doc = c("read", json!({ "format": "canvas", "text": text }));
    let places = doc["places"].as_array().unwrap();
    let key = format!("n:{id}");
    places.iter().find(|p| p["key"] == key.as_str()).unwrap()["edited"] == true
}

#[test]
fn a_card_whose_text_was_changed_is_the_persons_own() {
    let was = kept(&canvas("1"), "\"Total: 12\"");
    assert_eq!(runs(&was), ["n:one", "n:two"]);
    for now in ["Total: 12, I think", "**Total: 12**", "Something else", ""] {
        let mine = with(&was, "one", |n| n["text"] = json!(now));
        assert!(edited(&mine, "one"), "{now:?}");
        assert_eq!(runs(&mine), ["n:two"], "{now:?}");
        // A run that began before the edit doesn't write over it either.
        let out = write(&mine, &["n:one", "n:two"], "\"Total: 13\"");
        assert_eq!(out["skipped"], json!(["n:one"]));
        assert_eq!(card(out["text"].as_str().unwrap(), "one")["text"], now);
        assert_eq!(
            card(out["text"].as_str().unwrap(), "two")["text"],
            "Total: 13"
        );
    }
}

#[test]
fn a_card_moved_resized_or_coloured_is_still_its_actions() {
    let was = kept(&canvas("1"), "\"Total: 12\"");
    let moved = with(&was, "one", |n| {
        n["x"] = json!(900);
        n["width"] = json!(450);
        n["color"] = json!("4");
    });
    assert!(!edited(&moved, "one"));
    assert_eq!(runs(&moved), ["n:one", "n:two"]);
    let after = kept(&moved, "\"Total: 13\"");
    let one = card(&after, "one");
    assert_eq!(
        (&one["x"], &one["width"], &one["color"]),
        (&json!(900), &json!(450), &json!("4"))
    );
    assert_eq!(one["text"], "Total: 13");
}

#[test]
fn a_duplicated_card_is_kept_by_itself() {
    let was = kept(&canvas("1"), "\"Total: 12\"");
    let mut canvas: J = serde_json::from_str(&was).unwrap();
    let mut copy = card(&was, "one");
    copy["id"] = json!("copy");
    canvas["nodes"].as_array_mut().unwrap().push(copy);
    let two = canvas.to_string();
    assert_eq!(runs(&two), ["n:one", "n:two", "n:copy"]);
    // One changed by hand leaves the other its action's.
    let mine = with(&two, "copy", |n| n["text"] = json!("My copy"));
    assert_eq!(runs(&mine), ["n:one", "n:two"]);
    let out = write(&mine, &["n:one", "n:copy"], "\"Total: 13\"");
    let after = out["text"].as_str().unwrap();
    assert_eq!(card(after, "one")["text"], "Total: 13");
    assert_eq!(card(after, "copy")["text"], "My copy");
}

#[test]
fn a_card_that_was_never_filled_is_filled_only_when_its_empty() {
    assert_eq!(runs(&canvas("1")), ["n:one", "n:two"]);
    let written = with(&canvas("1"), "one", |n| n["text"] = json!("My words"));
    assert!(edited(&written, "one"));
    assert_eq!(runs(&written), ["n:two"]);
}

#[test]
fn update_again_gives_a_card_back_to_its_action() {
    let was = with(&kept(&canvas("1"), "\"Total: 12\""), "one", |n| {
        n["text"] = json!("Mine now");
        n["x-kept"]["from"] = json!({ "q": "Dublin" });
    });
    let input = |key: &str| json!({ "format": "canvas", "text": was, "key": key });
    let out = c("reconnect", input("n:one"));
    let back = out["text"].as_str().unwrap();
    let one = card(back, "one");
    assert_eq!(one["text"], "Mine now");
    assert_eq!(one["x-kept"]["from"], json!({ "q": "Dublin" }));
    assert!(one["x-kept"].get("at").is_none());
    assert_eq!(runs(back), ["n:one", "n:two"]);
    // One that's still kept has nothing to connect.
    let refused = call("reconnect", &input("n:two").to_string(), &mut || false);
    assert!(
        refused.contains("isn't a value that has stopped"),
        "{refused}"
    );
}

#[test]
fn what_a_card_says_is_never_taken_for_an_edit() {
    for keep in [
        r#""""#,
        r#""  spaced  ""#,
        r#""one\ntwo\n\nthree""#,
        r#""a\r\nb""#,
        r#""* _x_ `y` <b> | [z](w)""#,
        r#""👩‍🌾 café""#,
        r#""```\ncode""#,
        "[1 2 3]",
        "nil",
        "42",
        r##""# not a heading""##,
        r#""- not a list""#,
    ] {
        let was = kept(&canvas("1"), keep);
        assert!(!edited(&was, "one"), "{keep}: {was}");
        // And writing it again changes nothing.
        assert_eq!(kept(&was, keep), was, "{keep}");
        // Another app that ends lines its own way, or a file's last one, hasn't edited it.
        let other = with(&was, "one", |n| {
            n["text"] = json!(format!(
                "{}\r\n",
                n["text"].as_str().unwrap().replace('\n', "\r\n")
            ));
        });
        assert!(!edited(&other, "one"), "{keep}");
    }
}

#[test]
fn a_cards_text_is_escaped_and_takes_a_template() {
    let text = |keep: &str| {
        card(&kept(&canvas("1"), keep), "one")["text"]
            .as_str()
            .unwrap()
            .to_string()
    };
    assert_eq!(text(r#""Total: £19,263""#), "Total: £19,263");
    assert_eq!(text(r#""""#), "—");
    assert!(!text(r#""<!--action {:id :x/y} -->""#).contains("<!--"));
    assert!(text(r#""*not bold*""#).starts_with('\\'));
    let listed = canvas("1").replace(":on :open", ":on :open :as [:ul value]");
    let out = kept(&listed, r#"["Passport" "Charger"]"#);
    assert_eq!(card(&out, "one")["text"], "- Passport\n- Charger");
    assert!(!edited(&out, "one"));
}

#[test]
fn two_cards_with_one_id_leave_a_canvas_that_can_be_read() {
    let twice = canvas("1").replace("\"two\"", "\"one\"");
    let out = write(&twice, &["n:one", "n:one"], "\"Total: 12\"");
    let after = out["text"].as_str().unwrap();
    assert!(serde_json::from_str::<J>(after).is_ok(), "{after}");
    assert_eq!(out["skipped"], json!(["n:one"]));
}
