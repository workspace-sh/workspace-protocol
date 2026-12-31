//! Documents that respond to who's reading (`docs/actions/interactive.md`):
//! a tap on one part of a value, commands, state put aside on the device,
//! several triggers, and a clock that counts.

use serde_json::{json, Value as J};
use workspace_actions::{api, markdown, parse_action, place::Update};
use workspace_edn::{print, read, Value};

fn op(name: &str, input: J) -> J {
    let out = api::call(name, &input.to_string(), &mut || false);
    serde_json::from_str(&out).unwrap()
}

/// A document with one action and one value of it.
fn doc(action: &str, marker: &str) -> String {
    format!(
        "<!--action {}-->\n\n{marker}\n",
        markdown::escape_comment(action).unwrap()
    )
}

const LINES: &str = "<!--[kept t/a]-->\n<!--[kept/end]-->";

fn plan(text: &str, event: J, states: J) -> J {
    op(
        "plan",
        json!({ "format": "markdown", "text": text, "event": event, "now": "2026-12-30T18:00:00Z",
                "zone": null, "ctx": {}, "grants": {}, "states": states }),
    )
}

/// One name of the only run's `ctx`.
fn ctx(planned: &J, name: &str) -> Option<String> {
    assert_eq!(planned["runs"].as_array().unwrap().len(), 1, "{planned}");
    let Value::Map(input) = read(planned["runs"][0]["input"].as_str().unwrap()).unwrap() else {
        panic!()
    };
    let key = |k: &str| Value::Keyword(k.into());
    let (_, Value::Map(ctx)) = input.iter().find(|(k, _)| *k == key("ctx")).unwrap() else {
        panic!()
    };
    ctx.iter()
        .find(|(k, _)| *k == key(name))
        .map(|e| print(&e.1))
}

fn shown_as(look: &str, value: &str) -> Result<String, String> {
    written(look, value, LINES, false)
}

fn written(look: &str, value: &str, marker: &str, live: bool) -> Result<String, String> {
    let text = doc(
        &format!("{{:id :t/a :on :tap :as {look} :fn (fn [r env ctx] nil)}}"),
        marker,
    );
    let d = markdown::read_doc(&text);
    let update = Update {
        key: d.places[0].key.clone(),
        action: "t/a".into(),
        inputs: d.places[0].inputs.clone(),
        at: "2026-12-30T18:00:00Z".into(),
        keep: read(value).unwrap(),
    };
    let (out, _, problems, _) = markdown::apply_as(&text, None, &[update], live);
    if let Some(p) = problems.first() {
        return Err(p.message.clone());
    }
    // What was written is found again as the same value, unedited.
    let again = markdown::read_doc(&out);
    assert_eq!(again.places.len(), 1, "{out}");
    assert!(!again.places[0].edited, "{out}");
    Ok(out.split_once("-->\n\n").unwrap().1.trim().to_string())
}

// ---------------------------------------------------------------- commands

const GAME: &str = r#"{:id :t/a :on :open
 :commands [[:reveal "Reveal"] [:flag "Flag"]]
 :fn (fn [r env ctx] {:keep 1})}"#;

#[test]
fn commands_are_read_and_described() {
    let d = op("describe", json!({ "edn": GAME }));
    assert_eq!(
        d["commands"],
        json!([{ "name": "reveal", "label": "Reveal" }, { "name": "flag", "label": "Flag" }])
    );
    for bad in [
        ":commands []",
        ":commands [[:a \"\"]]",
        ":commands [[:a \"two\\nlines\"]]",
        ":commands [[:a \"A\"] [:a \"B\"]]",
        ":commands [:a \"A\"]",
        ":commands [[:a \"A\"] [:b \"B\"] [:c \"C\"] [:d \"D\"] [:e \"E\"] [:f \"F\"] [:g \"G\"]]",
    ] {
        let edn = format!("{{:id :t/a :on :tap {bad} :fn (fn [r env ctx] 1)}}");
        assert!(parse_action(&edn).is_err(), "{bad}");
    }
}

#[test]
fn a_title_is_the_documents_words_on_one_line() {
    let titled = |t: &str| {
        let edn = format!("{{:id :t/a :on :tap {t} :fn (fn [r env ctx] 1)}}");
        op("describe", json!({ "edn": edn }))["title"].clone()
    };
    assert_eq!(titled(""), json!(null));
    assert_eq!(titled(":title \"Daily word\""), json!("Daily word"));
    assert_eq!(titled(":title \" Daily\\n word \""), json!("Daily word"));
    // What would turn the words round it about is left out.
    assert_eq!(titled(":title \"Da\u{202e}ily\""), json!("Daily"));
    let long = titled(&format!(":title \"{}\"", "a".repeat(200)));
    assert_eq!(long, json!(format!("{}…", "a".repeat(39))));
    for bad in [
        ":title 3",
        ":title :daily",
        ":title \"\"",
        ":title \" \\n\"",
    ] {
        let edn = format!("{{:id :t/a :on :tap {bad} :fn (fn [r env ctx] 1)}}");
        assert!(parse_action(&edn).is_err(), "{bad}");
    }
    // It's part of what's allowed: other words are another action.
    let hash = |t: &str| {
        let edn = format!("{{:id :t/a :on :tap {t} :fn (fn [r env ctx] 1)}}");
        op("describe", json!({ "edn": edn }))["hash"].clone()
    };
    assert_ne!(hash(":title \"One\""), hash(":title \"Two\""));
}

#[test]
fn a_tap_runs_the_first_command_and_the_others_by_name() {
    let text = doc(GAME, LINES);
    let p = plan(&text, json!({ "tap": "m:0" }), json!([]));
    assert_eq!(ctx(&p, "trigger").unwrap(), "[:command :reveal]");
    let p = plan(&text, json!({ "tap": "m:0", "command": "flag" }), json!([]));
    assert_eq!(ctx(&p, "trigger").unwrap(), "[:command :flag]");
    // It still runs on what it says it does.
    let p = plan(&text, json!("open"), json!([]));
    assert_eq!(ctx(&p, "trigger").unwrap(), ":open");
}

#[test]
fn a_command_the_action_lacks_runs_nothing() {
    let p = plan(
        &doc(GAME, LINES),
        json!({ "tap": "m:0", "command": "burn" }),
        json!([]),
    );
    assert_eq!(p["runs"], json!([]));
    assert!(p["problems"][0]["message"]
        .as_str()
        .unwrap()
        .contains("no command called :burn"));
}

// ------------------------------------------------------------------- parts

#[test]
fn a_tap_says_which_part_as_text() {
    let text = doc(GAME, LINES);
    let p = plan(&text, json!({ "tap": "m:0", "part": "c4" }), json!([]));
    assert_eq!(ctx(&p, "part").unwrap(), "\"c4\"");
    let p = plan(&text, json!({ "tap": "m:0", "part": "3" }), json!([]));
    assert_eq!(ctx(&p, "part").unwrap(), "\"3\"");
    assert_eq!(
        ctx(&plan(&text, json!({ "tap": "m:0" }), json!([])), "part"),
        None
    );
}

#[test]
fn a_list_names_its_items() {
    let out = shown_as(
        "[:ul (for [c value] [:li {:id (:id c)} (:name c) \" · \" (:votes c)])]",
        r#"[{:id "pizza" :name "Pizza" :votes 3} {:id "sushi" :name "Sushi" :votes 5}]"#,
    );
    assert_eq!(
        out.unwrap(),
        "<!--[kept t/a :at #inst \"2026-12-30T18:00:00Z\"]-->\n\
         - <span id=\"pizza\">Pizza · 3</span>\n\
         - <span id=\"sushi\">Sushi · 5</span>\n\
         <!--[kept/end]-->"
    );
}

#[test]
fn a_word_in_a_sentence_is_named_where_it_is() {
    let look = r#"[:span "Coming? " [:strong {:id :yes} "Yes"] " or " [:span {:id "no"} "No"]]"#;
    let inline = "So: <!--[kept t/a]--><!--[kept/end]--> then.";
    let out = written(look, "1", inline, false).unwrap();
    assert!(
        out.contains("Coming? <span id=\"yes\">**Yes**</span> or <span id=\"no\">No</span>"),
        "{out}"
    );
    // At the start of a line, where the value comes before its only marker.
    let first = r#"[:span [:strong {:id :yes} "Yes"] " or no"]"#;
    let out = written(
        first,
        "1",
        "<!--[kept t/a]--><!--[kept/end]--> then.",
        false,
    )
    .unwrap();
    assert!(
        out.starts_with("<span id=\"yes\">**Yes**</span> or no<!--[kept/end t/a "),
        "{out}"
    );
}

#[test]
fn a_board_is_an_html_table() {
    let out = shown_as(
        "[:table (for [row value] [:tr (for [c row] [:td {:id (:id c) :width 32 :align :center} (:face c)])])]",
        r#"[[{:id "a1" :face "⬜"} {:id "b1" :face "<|>"}] [{:id "a2" :face "🚩"} {:id "b2" :face ""}]]"#,
    )
    .unwrap();
    assert!(
        out.contains(
            "<table>\n\
             <tr><td id=\"a1\" width=\"32\" align=\"center\">⬜</td><td id=\"b1\" width=\"32\" align=\"center\">&lt;|&gt;</td></tr>\n\
             <tr><td id=\"a2\" width=\"32\" align=\"center\">🚩</td><td id=\"b2\" width=\"32\" align=\"center\"></td></tr>\n\
             </table>\n\n<!--[kept/end]-->"
        ),
        "{out}"
    );
}

#[test]
fn a_table_with_nothing_to_name_stays_markdown() {
    let out = shown_as(
        "[:table [:tr [:th {:align :right} \"n\"]] [:tr [:td value]]]",
        "4",
    )
    .unwrap();
    assert!(out.contains("| n |\n| ---: |\n| 4 |"), "{out}");
}

#[test]
fn a_cell_can_span_others() {
    let out = shown_as(
        "[:table [:tr [:td {:colspan 2 :valign :top} value]] [:tr [:td 1] [:td 2]]]",
        "\"wide\"",
    )
    .unwrap();
    assert!(
        out.contains(
            "<tr><td valign=\"top\" colspan=\"2\">wide</td></tr>\n<tr><td>1</td><td>2</td></tr>"
        ),
        "{out}"
    );
}

#[test]
fn a_table_has_only_so_many_places() {
    let board = |across: usize, down: usize| {
        let look = format!("[:table (for [r (range {down})] [:tr (for [c (range {across})] [:td {{:width 9}} 1])])]");
        shown_as(&look, "1")
    };
    assert!(board(50, 50).is_ok());
    let too_many = "at most 2500 places";
    assert!(board(51, 50).unwrap_err().contains(too_many));
    for look in [
        // A few cells that cover a great many.
        "[:table (for [r (range 2)] [:tr (for [c (range 2)] [:td {:colspan 50 :rowspan 50} 1])])]",
        // One wide row and many short ones.
        "[:table [:tr (for [c (range 300)] [:td {:width 9} 1])] (for [r (range 300)] [:tr [:td 1]])]",
    ] {
        assert!(shown_as(look, "1").unwrap_err().contains(too_many), "{look}");
    }
}

#[test]
fn a_block_keeps_markdown_inside() {
    let out = shown_as(
        "[:div {:id \"north\" :align :center :width \"50%\"} [:p \"Go \" [:strong value]]]",
        "\"north\"",
    )
    .unwrap();
    assert!(
        out.contains("<div id=\"north\" width=\"50%\" align=\"center\">\n\nGo **north**\n\n</div>\n\n<!--[kept/end]-->"),
        "{out}"
    );
    let plain = shown_as("[:div [:p value]]", "\"north\"").unwrap();
    assert!(!plain.contains("<div"), "{plain}");
}

#[test]
fn what_cannot_be_an_id_fails_the_run() {
    for (look, says) in [
        (
            "[:ul [:li {:id \"a\"} 1] [:li {:id \"a\"} 2]]",
            "two elements",
        ),
        ("[:p {:id \"a b\"} 1]", "can't be an :id"),
        ("[:p {:id \"\"} 1]", "can't be an :id"),
        ("[:p {:id \"x\\\" onclick=\\\"y\"} 1]", "can't be an :id"),
        (
            "[:p [:a {:id \"a\" :href \"https://example.com\"} 1]]",
            "follows its link",
        ),
        ("[:table [:tr [:td {:width \"9em\"} 1]]]", "whole pixels"),
        (
            "[:div {:align \"justify\"} [:p 1]]",
            "align is left, center, right",
        ),
        ("[:table [:tr [:td {:colspan \"50%\"} 1]]]", "whole number"),
        ("[:table [:tr [:td {:colspan 51} 1]]]", "from 1 to 50"),
        ("[:table [:tr [:td {:rowspan 0} 1]]]", "from 1 to 50"),
    ] {
        let e = shown_as(look, "1").unwrap_err();
        assert!(e.contains(says), "{look}: {e}");
    }
}

#[test]
fn style_and_script_are_never_written() {
    let out = shown_as(
        "[:div {:id \"a\" :style \"color:red\" :class \"x\" :onclick \"y\"} [:p 1]]",
        "1",
    )
    .unwrap();
    assert!(out.contains("<div id=\"a\">"), "{out}");
}

// ------------------------------------------------------------------- state

#[test]
fn state_is_given_back_by_action_and_inputs() {
    let marker = |size: u8| format!("<!--[kept t/a {{:size {size}}}]-->\n<!--[kept/end]-->");
    let text = doc(
        GAME,
        &format!("{}\n\n{}\n\n{}", marker(6), marker(9), marker(6)),
    );
    let states = json!([
        { "action": "t/a", "inputs": "{:size 6}", "stateEdn": "{:mines [1 2]}" },
        { "action": "t/b", "inputs": "{:size 9}", "stateEdn": "{:mines [3]}" },
    ]);
    let at = |key: &str| ctx(&plan(&text, json!({ "tap": key }), states.clone()), "state");
    assert_eq!(at("m:0").unwrap(), "{:mines [1 2]}");
    assert_eq!(at("m:1"), None);
    // Two markers alike are the same game.
    assert_eq!(at("m:2").unwrap(), "{:mines [1 2]}");
}

#[test]
fn a_run_reports_its_state_and_it_is_never_drawn() {
    let run = |body: &str| {
        let edn = format!("{{:id :t/a :on :tap :fn (fn [r env ctx] {body})}}");
        op(
            "run",
            json!({ "edn": edn, "input": "{:request nil :ctx {:state 4} :granted {}}" }),
        )
    };
    let out = run("{:show \"board\" :state (+ 1 (:state ctx))}");
    assert_eq!(
        (&out["stateEdn"], &out["show"]),
        (&json!("5"), &json!("board"))
    );
    assert_eq!(run("{:state nil}")["stateEdn"], json!("nil"));
    assert_eq!(run("{:keep 1}")["stateEdn"], J::Null);
    let big = run("{:state (range 40000)}");
    assert!(
        big["message"].as_str().unwrap().contains("its state"),
        "{big}"
    );
}

// ---------------------------------------------------------------- triggers

#[test]
fn any_of_several_triggers_runs_it() {
    let several =
        r##"{:id :t/a :on #{:open :tap [:change "Votes.table"]} :fn (fn [r env ctx] {:keep 1})}"##;
    let text = doc(several, LINES);
    for (event, says) in [
        (json!("open"), ":open"),
        (json!({ "tap": "m:0" }), ":tap"),
        (
            json!({ "change": "Votes.table" }),
            "[:change \"Votes.table\"]",
        ),
    ] {
        assert_eq!(
            ctx(&plan(&text, event, json!([])), "trigger").unwrap(),
            says
        );
    }
    let other = plan(&text, json!({ "change": "Other.table" }), json!([]));
    assert_eq!(other["runs"], json!([]));
    let d = op("describe", json!({ "edn": several }));
    assert_eq!(d["on"], json!("any"));
    assert_eq!(d["triggers"].as_array().unwrap().len(), 3);
    let one = op("describe", json!({ "edn": GAME }));
    assert_eq!(one["triggers"], json!([{ "on": "open", "of": null }]));
}

#[test]
fn a_clock_in_a_set_says_so_when_it_is_due() {
    let both =
        r##"{:id :t/a :on #{:open [:cron {:minute 0 :hour 9}]} :fn (fn [r env ctx] {:keep 1})}"##;
    let ran = "<!--[kept t/a :at #inst \"2026-12-30T10:00:00Z\"]-->\n1\n<!--[kept/end]-->";
    // Not due again until tomorrow, so opening is what ran it.
    assert_eq!(
        ctx(&plan(&doc(both, ran), json!("open"), json!([])), "trigger").unwrap(),
        ":open"
    );
    let old = ran.replace("30T10", "29T10");
    assert_eq!(
        ctx(&plan(&doc(both, &old), json!("open"), json!([])), "trigger").unwrap(),
        ":clock"
    );
    // A tick isn't an opening.
    let tick = plan(&doc(both, ran), json!("tick"), json!([]));
    assert_eq!(tick["runs"], json!([]));
}

#[test]
fn a_set_is_not_empty_nor_inside_another() {
    for on in ["#{}", "#{#{:open} :tap}"] {
        let edn = format!("{{:id :t/a :on {on} :fn (fn [r env ctx] 1)}}");
        assert!(parse_action(&edn).is_err(), "{on}");
    }
}

// ------------------------------------------------------------------- clock

#[test]
fn a_clock_counts_only_where_it_is_shown() {
    let look = "[:p \"Time: \" [:clock {:from value}]]";
    let at = "\"2026-12-30T18:00:00Z\"";
    let live = written(look, at, LINES, true).unwrap();
    assert!(
        live.contains(
            "Time: <time datetime=\"2026-12-30T18:00:00Z\" data-count=\"up\">0:00</time>"
        ),
        "{live}"
    );
    assert!(written(look, at, LINES, false)
        .unwrap_err()
        .contains("shown, not one that's kept"));
    assert!(written(look, "\"noon\"", LINES, true)
        .unwrap_err()
        .contains(":clock needs"));
}
