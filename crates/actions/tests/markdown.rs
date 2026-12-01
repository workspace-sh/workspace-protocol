//! Markdown's placement (`docs/actions/in-files.md`), as written there.

use workspace_actions::markdown::{
    action_block, apply, check, escape_comment, kept_text, line_start_marker, marker, read_doc,
    reconnect, unescape_comment,
};
use workspace_actions::place::Update;
use workspace_actions::Value;
use workspace_edn::read;

const DOC: &str = r#"## Trip

Dublin: <!--[kept geo/place {:q "Dublin"} :at #inst "2026-11-25T09:00Z"]-->53.3498, -6.2603<!--[kept/end]-->
Galway: <!--[kept geo/place {:q "Galway"}]-->not looked up yet<!--[kept/end]-->

<!--action
{:id :geo/place :on :open :fresh {:days 1}
 :needs {:fetch ["nominatim.openstreetmap.org"]}
 :fn (fn [{:keys [q]} env ctx] {:keep q})}
-->
"#;

#[test]
fn reads_the_actions_and_every_place() {
    let doc = read_doc(DOC);
    assert!(doc.problems.is_empty(), "{:?}", doc.problems);
    assert_eq!(doc.actions.len(), 1);
    assert_eq!(doc.actions[0].id, "geo/place");
    assert_eq!(doc.places.len(), 2);
    let dublin = &doc.places[0];
    assert_eq!(dublin.key, "m:0");
    assert_eq!(dublin.inputs, read(r#"{:q "Dublin"}"#).unwrap());
    assert_eq!(dublin.at.as_deref(), Some("2026-11-25T09:00:00Z"));
    assert_eq!(dublin.value, Value::Str("53.3498, -6.2603".into()));
    assert_eq!(
        doc.places[1].at, None,
        "a place that hasn't run has no time"
    );
}

#[test]
fn writes_a_value_back_and_touches_nothing_else() {
    let update = Update {
        key: "m:1".into(),
        action: "geo/place".into(),
        inputs: read(r#"{:q "Galway"}"#).unwrap(),
        at: "2026-11-27T10:00:00Z".into(),
        keep: read("[53.2707 -9.0568]").unwrap(),
    };
    let (out, skipped) = apply(DOC, &[update]);
    assert!(skipped.is_empty());
    assert_eq!(
        out,
        DOC.replace(
            r#"<!--[kept geo/place {:q "Galway"}]-->not looked up yet<!--[kept/end]-->"#,
            r#"<!--[kept geo/place {:q "Galway"} :at #inst "2026-11-27T10:00:00Z"]-->53.2707, -9.0568<!--[kept/end]-->"#,
        )
    );
}

#[test]
fn a_place_whose_inputs_changed_while_it_ran_is_left_alone() {
    let update = Update {
        key: "m:1".into(),
        action: "geo/place".into(),
        inputs: read(r#"{:q "Cork"}"#).unwrap(),
        at: "2026-11-27T10:00:00Z".into(),
        keep: Value::Str("x".into()),
    };
    let (out, skipped) = apply(DOC, &[update]);
    assert_eq!(out, DOC);
    assert_eq!(skipped, ["m:1"]);
}

#[test]
fn markers_inside_code_are_text_about_actions_not_actions() {
    let doc = read_doc(
        "Write `<!--[kept a/b]-->x<!--[kept/end]-->` like this:\n\n```markdown\n<!--[kept a/b]-->x<!--[kept/end]-->\n<!--action\n{:id :a/b :fn (fn [] {:keep 1})}\n-->\n```\n\nReal: <!--[kept a/b]-->y<!--[kept/end]-->\n",
    );
    assert_eq!(doc.actions.len(), 0);
    assert_eq!(doc.places.len(), 1);
    assert_eq!(doc.places[0].value, Value::Str("y".into()));
}

#[test]
fn an_action_that_cant_be_read_is_a_problem_and_the_rest_still_reads() {
    let doc = read_doc("<!--action\n{:id \"no\"}\n-->\n<!--action\n{:id :a/b :fn (fn [] {:keep 1})}\n-->\nA <!--[kept a/b {:x]-->1<!--[kept/end]--> B <!--[kept a/b]-->2<!--[kept/end]-->");
    assert_eq!(doc.actions.len(), 1);
    assert_eq!(doc.places.len(), 1);
    assert_eq!(doc.problems.len(), 2);
}

#[test]
fn a_string_with_angle_brackets_cant_end_the_comment() {
    let edn = r#"{:id :t/x :fn (fn [] {:keep "a --> b <!-- c"})}"#;
    let block = action_block(edn).unwrap();
    assert_eq!(
        block.matches("-->").count(),
        1,
        "only the comment's own end: {block}"
    );
    assert!(!block[4..].contains("<!--"));
    let doc = read_doc(&block);
    assert_eq!(
        doc.actions[0].edn, edn,
        "and it reads back as it was written"
    );
    assert_eq!(unescape_comment(&escape_comment(edn).unwrap()), edn);
}

#[test]
fn a_comment_ender_outside_a_string_is_refused() {
    assert!(action_block("{:id :t/x :fn (fn [a-->b] {:keep 1})}").is_err());
}

#[test]
fn kept_text_is_what_a_person_would_write() {
    let t = |s: &str| kept_text(&read(s).unwrap());
    assert_eq!(t(r#""Total: £19,263""#), "Total: £19,263");
    assert_eq!(t("[53.3498 -6.2603]"), "53.3498, -6.2603");
    assert_eq!(t("42"), "42");
    assert_eq!(t("nil"), "");
    assert_eq!(t(r#""a < b & c""#), "a &lt; b &amp; c");
    assert_eq!(t("{:a 1}"), "{:a 1}");
    assert_eq!(
        marker("a/b", "", None, "x"),
        "<!--[kept a/b]-->x<!--[kept/end]-->"
    );
}

#[test]
fn a_value_with_entities_reads_back_as_itself() {
    let doc = read_doc("<!--[kept a/b]-->a &lt; b &amp; c<!--[kept/end]-->");
    assert_eq!(doc.places[0].value, Value::Str("a < b & c".into()));
}

const AT: &str = "2026-11-29T09:00:00Z";

fn keep(key: &str, v: &str) -> Update {
    Update {
        key: key.into(),
        action: "trip/people".into(),
        inputs: Value::Nil,
        at: AT.into(),
        keep: Value::Str(v.into()),
    }
}

/// The document `text`, where `@` is a place that has never run, after a run keeps `v`.
fn after(text: &str, v: &str) -> String {
    let pair = "<!--[kept trip/people]--><!--[kept/end]-->";
    let (out, skipped) = apply(&text.replace('@', pair), &[keep("m:0", v)]);
    assert!(skipped.is_empty(), "{text}");
    out
}

fn single(v: &str) -> String {
    line_start_marker("trip/people", "", Some(AT), v)
}

fn pair(v: &str) -> String {
    marker("trip/people", "", Some(AT), v)
}

#[test]
fn a_comment_never_comes_first_on_a_line() {
    for text in [
        "@ **people** came\n",
        "- @ **people**\n",
        "* @\n",
        "1. @ p\n",
        "12) @ p\n",
        "- [ ] @ p\n",
        "> @ p\n",
        "> - @ p\n",
        "- a\n  - @ p\n",
        "- a\n  @ p\n",
        "We had\n@ there\n",
        "# @ p\n",
        "| @ | Dublin |\n",
        "@|y\n-|-\n",
        "@ p\n===\n",
    ] {
        assert_eq!(
            after(text, "42"),
            text.replace('@', &single("42")),
            "{text}"
        );
    }
    for text in [
        "There are @ here\n",
        "- Guests: @\n",
        "| About @ | x |\n",
        "a-@\n",
        "x|@\n",
    ] {
        assert_eq!(after(text, "42"), text.replace('@', &pair("42")), "{text}");
    }
}

#[test]
fn a_line_start_value_reads_back_and_is_replaced() {
    let text = after("- @ **people** came\n", "42");
    let doc = read_doc(&text);
    assert!(doc.problems.is_empty());
    let p = &doc.places[0];
    assert_eq!(
        (p.action.as_str(), &p.value, p.at.as_deref(), p.edited),
        ("trip/people", &Value::Str("42".into()), Some(AT), false)
    );
    let (again, _) = apply(&text, &[keep("m:0", "42")]);
    assert_eq!(again, text, "the same value changes nothing");
    let (next, _) = apply(&text, &[keep("m:0", "50")]);
    assert_eq!(next, format!("- {} **people** came\n", single("50")));
}

#[test]
fn inputs_stay_with_a_line_start_value() {
    let text = "- <!--[kept trip/people {:trip \"Dublin\"}]-->0<!--[kept/end]--> p\n";
    let mut u = keep("m:0", "42");
    u.inputs = read(r#"{:trip "Dublin"}"#).unwrap();
    let (out, skipped) = apply(text, &[u]);
    assert!(skipped.is_empty());
    assert!(
        out.starts_with(
            "- 42<!--[kept/end trip/people {:trip \"Dublin\"} :at #inst \"2026-11-29T09:00:00Z\" :check "
        ),
        "{out}"
    );
    assert_eq!(
        read_doc(&out).places[0].inputs,
        read(r#"{:trip "Dublin"}"#).unwrap()
    );
}

#[test]
fn text_typed_in_or_before_a_line_start_value_is_never_replaced() {
    for (from, to) in [
        ("42<", "43<"),
        ("42<", "1,042<"),
        ("42<", "About 42<"),
        ("42<", "<"),
        ("42<", "4 2<"),
    ] {
        let text = after("- @ **people** came\n", "42").replace(from, to);
        assert!(read_doc(&text).places[0].edited, "{text}");
        let (out, skipped) = apply(&text, &[keep("m:0", "50")]);
        assert_eq!(out, text);
        assert_eq!(skipped, ["m:0"]);
    }
}

#[test]
fn a_change_of_formatting_or_wrapping_isnt_an_edit() {
    assert_eq!(check("*42* people"), check("_42_\n  people"));
    assert_eq!(check("a\\\nb"), check("a b"));
    assert_ne!(check("snake_case"), check("snakecase"));
    assert_ne!(check("5*3"), check("53"));
    let text = after("- @ p\n", "12 High Street, Dublin");
    let wrapped = text.replace("Street, Dublin", "Street,\n  Dublin");
    let p = &read_doc(&wrapped).places[0];
    assert!(!p.edited);
    let (out, _) = apply(&wrapped, &[keep("m:0", "x")]);
    assert_eq!(
        out,
        format!("- {} p\n", single("x")),
        "all of its lines are replaced"
    );
}

#[test]
fn a_value_of_several_lines_is_found_and_replaced_whole() {
    for text in ["@ p\n", "- @ p\n", "> @\n", "before\n@ p\n"] {
        let out = after(text, "12 High Street\nDublin\n\nIreland");
        let p = &read_doc(&out).places[0];
        assert!(!p.edited, "{out}");
        assert_eq!(
            p.value,
            Value::Str("12 High Street\nDublin\n\nIreland".into())
        );
        let (next, _) = apply(&out, &[keep("m:0", "x")]);
        assert_eq!(next, text.replace('@', &single("x")));
    }
    assert!(after("# @\n", "a\nb").starts_with("# a b<!--"));
    assert!(after("| @ | x |\n", "a\nb").starts_with("| a b<!--"));
}

#[test]
fn an_empty_line_start_value_is_a_dash() {
    let text = after("- @ p\n", "");
    assert!(text.starts_with("- \u{2014}<!--[kept/end "), "{text}");
    assert_eq!(read_doc(&text).places[0].value, Value::Str(String::new()));
    // As a person writes one that hasn't run.
    let (out, _) = apply(
        "- \u{2014}<!--[kept/end trip/people]--> p\n",
        &[keep("m:0", "42")],
    );
    assert_eq!(out, format!("- {} p\n", single("42")));
    let words = "- my words<!--[kept/end trip/people]--> p\n";
    assert_eq!(
        apply(words, &[keep("m:0", "42")]).1,
        ["m:0"],
        "what a person wrote isn't replaced"
    );
}

#[test]
fn two_values_on_a_line() {
    let text =
        "- 42<!--[kept/end trip/people]--> in <!--[kept trip/people]-->7<!--[kept/end]--> rooms\n";
    let doc = read_doc(text);
    assert!(doc.problems.is_empty());
    assert_eq!(doc.places.len(), 2);
    assert_eq!(doc.places[1].value, Value::Str("7".into()));
}

#[test]
fn a_pair_an_editor_moved_to_the_start_of_a_line_is_tidied() {
    let moved = format!("There were\n{} here\n", pair("42"));
    let (out, _) = apply(&moved, &[keep("m:0", "50")]);
    assert_eq!(out, format!("There were\n{} here\n", single("50")));
}

#[test]
fn a_value_is_only_text() {
    for (v, start) in [
        ("- milk", "\\- milk"),
        ("2026.", "2026\\."),
        ("# a", "\\# a"),
        ("> a", "\\> a"),
        ("+ a", "\\+ a"),
        ("a *b*", "a \\*b\\*"),
        ("![](x)", "!\\[\\](x)"),
        ("2026-11-29", "2026-11-29"),
        ("3.5 kg", "3.5 kg"),
        ("-5", "-5"),
        ("a_b", "a_b"),
        ("```", "\\`\\`\\`"),
        ("a\n\n# b", "a\\\n\\\n\\# b"),
    ] {
        let out = after("@ z\n", v);
        assert!(
            out.starts_with(&format!("{start}<!--[kept/end ")),
            "{v:?}: {out}"
        );
        assert_eq!(read_doc(&out).places[0].value, Value::Str(v.into()));
    }
    assert!(after("| x @ |\n", "a|b").contains("a\\|b"));
}

#[test]
fn a_value_cant_hide_its_marker() {
    for v in [
        "a\n\n```\nb",
        "~~~\na",
        "`",
        "``` ` ```",
        "a\\",
        "<!--",
        "-->",
        "    code",
        "\t\n\n\n",
        "[/kept]",
    ] {
        for text in [
            "@ z\n\nand `x`\n",
            "Hi @ z\n\nand `x`\n",
            "- @\n",
            "> Hi: @\n",
        ] {
            let out = after(text, v);
            let doc = read_doc(&out);
            assert!(doc.problems.is_empty(), "{v:?} {out}");
            assert_eq!(doc.places.len(), 1, "{v:?} {out}");
            assert!(!doc.places[0].edited, "{v:?} {out}");
            assert_eq!(apply(&out, &[keep("m:0", v)]).0, out, "{v:?}");
        }
    }
}

#[test]
fn a_backtick_on_its_own_hides_nothing_after_its_paragraph() {
    let doc =
        read_doc("A stray ` here.\n\nDublin: <!--[kept a/b]-->y<!--[kept/end]-->\n\nAnother `.\n");
    assert_eq!(doc.places.len(), 1);
}

#[test]
fn a_stopped_value_is_reconnected() {
    for (from, to) in [("42<", "About 1,042<"), ("42<", "<")] {
        let text = after("- @ **people**\n", "42").replace(from, to);
        let back = reconnect(&text, "m:0").unwrap();
        let p = &read_doc(&back).places[0];
        assert!(!p.edited && p.at.is_none(), "{back}");
        let (out, _) = apply(&back, &[keep("m:0", "50")]);
        assert_eq!(out, format!("- {} **people**\n", single("50")));
    }
    assert!(
        reconnect(&after("- @\n", "42"), "m:0").is_err(),
        "one that's still connected"
    );
}

#[test]
fn a_bar_in_inputs_never_ends_a_cell() {
    let text = "| x <!--[kept trip/people {:a \"b|c\"}]-->0<!--[kept/end]--> |\n";
    let mut u = keep("m:0", "42");
    u.inputs = read(r#"{:a "b|c"}"#).unwrap();
    let (out, skipped) = apply(text, &[u]);
    assert!(
        skipped.is_empty() && out.contains(r#"{:a "b\u007cc"}"#),
        "{out}"
    );
    assert_eq!(
        read_doc(&out).places[0].inputs,
        read(r#"{:a "b|c"}"#).unwrap()
    );
}

#[test]
fn a_place_in_a_table_row_says_so() {
    let text = "a @\n\nx | y\n-|-\n@ | 2\n\n- b \\| @\n"
        .replace('@', "<!--[kept a/b]--><!--[kept/end]-->");
    let rows: Vec<bool> = read_doc(&text).places.iter().map(|p| p.apart).collect();
    assert_eq!(rows, [false, true, false]);
    let rows: Vec<bool> = read_doc(&text).places.iter().map(|p| p.row).collect();
    assert_eq!(rows, [false, true, false]);
}

#[test]
fn a_value_that_starts_its_line_is_in_it() {
    // So that a view marks it, and a tap can run it the first time.
    for (text, apart) in [
        ("<!--[kept a/b]-->tap me<!--[kept/end]-->", false),
        ("<!--[kept a/b]-->0<!--[kept/end]--> coffees", false),
        ("- <!--[kept a/b]-->0<!--[kept/end]-->", false),
        ("> <!--[kept a/b]-->0<!--[kept/end]-->", false),
        ("## <!--[kept a/b]-->0<!--[kept/end]-->", false),
        ("<!--[kept a/b]-->\n<!--[kept/end]-->", true),
        ("<!--[kept a/b]-->\ntwo\n<!--[kept/end]-->", true),
    ] {
        assert_eq!(read_doc(text).places[0].apart, apart, "{text}");
        assert!(!read_doc(text).places[0].row, "{text}");
    }
}

#[test]
fn a_value_in_an_html_block_is_html() {
    let put = |doc: &str, v: &str| {
        let d = read_doc(doc);
        let (out, skipped) = apply(
            doc,
            &[Update {
                key: d.places[0].key.clone(),
                action: "a/b".into(),
                inputs: Value::Nil,
                at: "2026-11-29T09:00:00Z".into(),
                keep: Value::Str(v.into()),
            }],
        );
        assert!(skipped.is_empty(), "{doc}");
        let again = read_doc(&out);
        assert_eq!(again.places.len(), 1, "{out}");
        assert!(!again.places[0].edited, "{out}");
        out.replace(" :at #inst \"2026-11-29T09:00:00Z\"", "")
    };
    let m = "<!--[kept a/b]-->x<!--[kept/end]-->";
    let k = |v: &str| format!("<!--[kept a/b]-->{v}<!--[kept/end]-->");
    for (doc, html) in [
        (
            "<details><summary>Now @</summary>\n\nBody\n\n</details>\n",
            true,
        ),
        ("<details>\n<summary>\n@\n</summary>\n", true),
        ("<div align=\"center\">\n@ here\n</div>\n", true),
        ("- <p>a @</p>\n", true),
        ("<div>\n@\n\nMore\n", true),
        ("> <p>a @</p>\n", true),
        ("<span>\na @\n</span>\n", true),
        ("<pre>\n\na @</pre>\n", true),
        ("<!--action\n{:id :x/y}\n\n<div>\n-->\n\na @ c\n", false),
        ("```html\n<div>\n```\na @ c\n", false),
        ("<div>\n\na @ c\n", false),
        ("a <b>@</b> c\n", false),
        ("text\n<span>\na @\n", false),
        ("<pre>x</pre>\n\na @\n", false),
        ("# a <p>@</p>\n", false),
    ] {
        let want = if html {
            "1 * 2 &lt;b&gt;&amp; <br>3"
        } else {
            "1 \\* 2 &lt;b>&amp;"
        };
        let out = put(&doc.replace('@', m), "1 * 2 <b>&\n3");
        assert!(out.contains(want), "{doc:?}\n{out}");
        if html {
            assert_eq!(out, doc.replace('@', &k("1 * 2 &lt;b&gt;&amp; <br>3")));
        }
    }
}

#[test]
fn a_template_in_an_html_block_is_html() {
    let doc = "<summary><!--[kept a/b :as [:span [:strong value] \" \" [:a {:href \"https://example.org/?a=1&b=2\"} \"go\"] [:code \"<x>\"]]]-->x<!--[kept/end]--></summary>\n";
    let (out, _) = apply(
        doc,
        &[Update {
            key: read_doc(doc).places[0].key.clone(),
            action: "a/b".into(),
            inputs: Value::Nil,
            at: "2026-11-29T09:00:00Z".into(),
            keep: Value::Str("42".into()),
        }],
    );
    assert!(
        out.contains("<strong>42</strong> <a href=\"https://example.org/?a=1&amp;b=2\">go</a><code>&lt;x&gt;</code><!--[kept/end]--></summary>"),
        "{out}"
    );
}
