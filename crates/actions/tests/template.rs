//! Templates (`docs/actions/templates.md`): every kind of GitHub text, and where each can go.

use workspace_actions::markdown::{apply, apply_reporting, read_doc};
use workspace_actions::place::Update;
use workspace_actions::{action::evaluate, template};
use workspace_edn::read;

const AT: &str = "2026-11-29T09:00:00Z";

/// `template` given `data`, on lines of its own.
fn block(template: &str, data: &str) -> Result<String, String> {
    let names = match read(data).unwrap() {
        workspace_actions::Value::Map(m) => m,
        _ => vec![],
    };
    let mut scope: Vec<_> = names
        .into_iter()
        .filter_map(|(k, v)| match k {
            workspace_actions::Value::Keyword(k) => Some((k, v)),
            _ => None,
        })
        .collect();
    scope.push(("value".into(), read(data).unwrap()));
    template::block(&evaluate(&read(template).unwrap(), &scope)?)
}

/// `doc` after its first value keeps `data`.
fn after(doc: &str, inputs: &str, data: &str) -> (String, Vec<String>, Vec<String>) {
    let d = read_doc(doc);
    let p = d
        .places
        .first()
        .unwrap_or_else(|| panic!("{:?}\n{doc}", d.problems));
    let u = Update {
        key: p.key.clone(),
        action: p.action.clone(),
        inputs: if inputs.is_empty() {
            p.inputs.clone()
        } else {
            read(inputs).unwrap()
        },
        at: AT.into(),
        keep: read(data).unwrap(),
    };
    let (out, skipped, problems) = apply_reporting(doc, std::slice::from_ref(&u));
    if skipped.is_empty() && problems.is_empty() {
        assert_eq!(
            apply(&out, &[u]).0,
            out,
            "the same value again changes nothing:\n{out}"
        );
    }
    (
        out,
        skipped,
        problems.into_iter().map(|p| p.message).collect(),
    )
}

fn strip(s: &str) -> String {
    s.replace(&format!(" :at #inst \"{AT}\""), "")
}

#[test]
fn every_kind_of_github_text() {
    for (t, data, md) in [
        ("[:strong value]", "42", "**42**"),
        ("[:em value]", "42", "*42*"),
        ("[:strong [:em value]]", "42", "***42***"),
        ("[:del value]", "42", "~~42~~"),
        ("[:p \"a\" [:strong \" b \"] \"c\"]", "nil", "a **b** c"),
        ("[:p \"a\" [:strong \"(b)\"] \"c\"]", "nil", "a<strong>(b)</strong>c"),
        ("[:p \"a \" [:strong \"\u{20ac}4\"] \".\"]", "nil", "a **\u{20ac}4**."),
        ("[:p \"H\" [:sub 2] \"O\" [:sup 3]]", "nil", "H<sub>2</sub>O<sup>3</sup>"),
        ("[:ins value]", "42", "<ins>42</ins>"),
        ("[:code value]", "\"a`b\"", "``a`b``"),
        ("[:a {:href \"a b.md#x\"} value]", "\"To\"", "[To](a%20b.md#x)"),
        ("[:img {:src \"m.png\" :alt \"A [map]\"}]", "nil", "![A \\[map\\]](m.png)"),
        ("[:p \"a\" [:br] \"b\"]", "nil", "a\\\nb"),
        ("[:h1 value]", "42", "# 42"),
        ("[:h6 value]", "42", "###### 42"),
        ("[:hr]", "nil", "---"),
        ("[:ul (for [x value] [:li x])]", "[1 2]", "- 1\n- 2"),
        ("[:ul value]", "[1 2]", "- 1\n- 2"),
        ("[:ol {:start 3} value]", "[1 2]", "3. 1\n4. 2"),
        ("[:ul [:li \"a\" [:ol [:li \"b\"]]] [:li \"c\"]]", "nil", "- a\n  1. b\n- c"),
        ("[:ul [:li {:checked true} \"a\"] [:li {:checked false} \"b\"]]", "nil", "- [x] a\n- [ ] b"),
        ("[:blockquote \"a\\nb\"]", "nil", "> a\\\n> b"),
        ("[:blockquote {:alert :warning} \"Hot\"]", "nil", "> [!WARNING]\n> Hot"),
        ("[:pre {:lang \"js\"} value]", "\"let a\"", "```js\nlet a\n```"),
        ("[:pre value]", "\"```\"", "````\n```\n````"),
        ("[:pre {:lang :mermaid} value]", "\"graph TD\"", "```mermaid\ngraph TD\n```"),
        ("[:table [:tr [:th {:align :right} \"A\"] [:th \"B\"]] (for [r value] [:tr (for [c r] [:td c])])]", "[[1 \"x|y\"] [2 nil]]", "| A | B |\n| ---: | --- |\n| 1 | x\\|y |\n| 2 |  |"),
        ("[:details {:open true} [:summary \"More\"] [:p \"a\"]]", "nil", "<details open>\n<summary>More</summary>\n\na\n\n</details>"),
        ("[:div [:h2 \"A\"] [:p \"b\"]]", "nil", "## A\n\nb"),
        ("(if (empty? value) [:p \"None\"] [:ul value])", "[]", "None"),
        ("[:p \"a\" (when false \"b\") nil \"c\"]", "nil", "ac"),
        ("[:p a \" \" (count b)]", "{:a 1 :b [1 2]}", "1 2"),
    ] {
        assert_eq!(block(t, data).as_deref(), Ok(md), "{t}");
    }
}

#[test]
fn data_is_never_formatting() {
    for (d, md) in [
        ("# a", "\\# a"),
        ("*a*", "\\*a\\*"),
        ("[a](b)", "\\[a\\](b)"),
        ("<b>", "&lt;b>"),
        ("- a", "\\- a"),
        ("1. a", "1\\. a"),
    ] {
        assert_eq!(block("[:p value]", &format!("{d:?}")).as_deref(), Ok(md));
    }
    assert!(block("[:a {:href value} \"x\"]", "\"javascript:alert(1)\"").is_err());
    assert!(block("[:a {:href value} \"x\"]", "\"//evil.example\"").is_err());
    assert_eq!(
        block("[:a {:href value} \"x\"]", "\"a)(b\"").as_deref(),
        Ok("[x](a%29%28b)")
    );
    assert!(block("[:pre value]", "\"<!--[kept/end]-->\"").is_err());
}

#[test]
fn a_mistake_says_what_it_is() {
    for (t, says) in [
        ("[:stong 1]", "Did you mean :strong?"),
        ("[:strong vallue]", "Did you mean value?"),
        ("(env/now)", "can't ask"),
        ("(env/read \"a\")", "can't ask"),
        ("[:math \"x\"]", "isn't supported yet"),
        ("[:blockquote {:alert :hot} 1]", "there is no :hot alert"),
        ("(reduce + (range 100000000))", ""),
    ] {
        let e = block(t, "1").unwrap_err();
        assert!(e.contains(says), "{t}: {e}");
    }
}

const ACT: &str = "\n<!--action\n{:id :t/x :on :open :fn (fn [] {:keep 1})}\n-->\n";

fn with(doc: &str) -> String {
    format!("{doc}{ACT}")
}

#[test]
fn where_a_list_goes() {
    let l = "\"[:ul value]\"";
    let l = l.trim_matches('"');
    for (doc, want) in [
        // In a sentence: commas.
        (
            format!("Take <!--[kept t/x :as {l}]--><!--[kept/end]--> to Rome.\n"),
            format!("Take <!--[kept t/x :as {l}]-->a, b<!--[kept/end]--> to Rome.\n"),
        ),
        // Ends its paragraph: below it.
        (
            format!("Take: <!--[kept t/x :as {l}]--><!--[kept/end]-->\n\nAfter\n"),
            format!("Take: <!--[kept t/x :as {l}]-->\n\n- a\n- b\n\n<!--[kept/end]-->\n\nAfter\n"),
        ),
        // Ends a bullet: indented.
        (
            format!("- Bag: <!--[kept t/x :as {l}]--><!--[kept/end]-->\n- z\n"),
            format!("- Bag: <!--[kept t/x :as {l}]-->\n  - a\n  - b\n  <!--[kept/end]-->\n- z\n"),
        ),
        // On its own lines.
        (
            format!("<!--[kept t/x :as {l}]-->\n<!--[kept/end]-->\n"),
            format!("<!--[kept t/x :as {l}]-->\n- a\n- b\n<!--[kept/end]-->\n"),
        ),
        // Alone, as a person writes one.
        (
            format!("A\n\n\u{2014}<!--[kept/end t/x :as {l}]-->\n\nB\n"),
            format!("A\n\n<!--[kept t/x :as {l}]-->\n- a\n- b\n<!--[kept/end]-->\n\nB\n"),
        ),
        // A heading, a table cell, a quote.
        (
            format!("# Take <!--[kept t/x :as {l}]--><!--[kept/end]-->\n"),
            format!("# Take <!--[kept t/x :as {l}]-->a, b<!--[kept/end]-->\n"),
        ),
        (
            format!("| T <!--[kept t/x :as {l}]--><!--[kept/end]--> |\n"),
            format!("| T <!--[kept t/x :as {l}]-->a, b<!--[kept/end]--> |\n"),
        ),
        (
            format!("> Take <!--[kept t/x :as {l}]--><!--[kept/end]-->\n"),
            format!("> Take <!--[kept t/x :as {l}]-->a, b<!--[kept/end]-->\n"),
        ),
    ] {
        let (out, skipped, problems) = after(&with(&doc), "", "[\"a\" \"b\"]");
        assert!(skipped.is_empty() && problems.is_empty(), "{problems:?}");
        assert_eq!(strip(&out), with(&want));
    }
}

#[test]
fn a_list_that_becomes_text_goes_back_in_its_line() {
    let l = "(if (string? value) value [:ul value])";
    let doc = with(&format!(
        "Take: <!--[kept t/x :as {l}]--><!--[kept/end]-->\n\nAfter\n"
    ));
    let (below, ..) = after(&doc, "", "[\"a\" \"b\"]");
    let (back, ..) = after(&below, "", "\"nothing\"");
    assert_eq!(
        strip(&back),
        with(&format!(
            "Take: <!--[kept t/x :as {l}]-->nothing<!--[kept/end]-->\n\nAfter\n"
        ))
    );
}

#[test]
fn a_template_is_the_places_or_its_actions() {
    let act = "\n<!--action\n{:id :t/x :on :open :as {:default [:span lat \", \" lon] :link [:a {:href map} name]} :fn (fn [] {:keep 1})}\n-->\n";
    let data = "{:lat 1 :lon 2 :map \"https://e.org\" :name \"Rome\"}";
    for (here, want) in [
        ("", "1, 2"),
        (" :as :link", "[Rome](https://e.org)"),
        (" :as [:strong name]", "**Rome**"),
    ] {
        let (out, ..) = after(
            &format!("At <!--[kept t/x {{:q \"R\"}}{here}]--><!--[kept/end]-->.{act}"),
            "",
            data,
        );
        assert!(
            strip(&out).starts_with(&format!(
                "At <!--[kept t/x {{:q \"R\"}}{here}]-->{want}<!--[kept/end]-->."
            )),
            "{out}"
        );
    }
    let (out, _, problems) = after(
        &format!("At <!--[kept t/x :as :lnk]-->old<!--[kept/end]-->.{act}"),
        "",
        data,
    );
    assert!(
        out.contains(">old<") && problems[0].contains("no look called :lnk"),
        "{problems:?}"
    );
}

#[test]
fn a_block_where_it_cant_go_is_left_as_it_was() {
    let doc = with("A <!--[kept t/x :as [:table [:tr [:th \"a\"]]]]-->old<!--[kept/end]--> b.\n");
    let (out, _, problems) = after(&doc, "", "1");
    assert_eq!(out, doc);
    assert!(
        problems[0].contains(":table needs lines of its own"),
        "{problems:?}"
    );
}

const TABLE: &str = "| City | Guests | Cost |\n|---|---|---|\n| Dublin | 3 | |\n| Rome \\| It | 2 | old |\n\n<!--[kept t/x :column \"Cost\" :as [:strong \"\u{20ac}\" value]]-->\n";

#[test]
fn a_column_is_filled_a_row_at_a_time() {
    let doc = read_doc(&with(TABLE));
    assert!(doc.problems.is_empty(), "{:?}", doc.problems);
    assert_eq!(doc.places.len(), 2);
    assert_eq!(
        doc.places[0].inputs,
        read("{:City \"Dublin\" :Guests \"3\"}").unwrap()
    );
    assert_eq!(
        doc.places[1].inputs,
        read("{:City \"Rome | It\" :Guests \"2\"}").unwrap()
    );
    assert!(doc.places.iter().all(|p| p.apart && p.row));
    let cells: Vec<_> = doc.places.iter().map(|p| p.cell).collect();
    assert_eq!(cells, [Some((2, 1)), Some((2, 2))]);
    let us: Vec<Update> = doc
        .places
        .iter()
        .zip(["126", "\"a|b\""])
        .map(|(p, v)| Update {
            key: p.key.clone(),
            action: "t/x".into(),
            inputs: p.inputs.clone(),
            at: AT.into(),
            keep: read(v).unwrap(),
        })
        .collect();
    let (out, skipped, problems) = apply_reporting(&with(TABLE), &us);
    assert!(skipped.is_empty() && problems.is_empty());
    assert_eq!(
        strip(&out),
        with(
            &TABLE
                .replace("| Dublin | 3 | |", "| Dublin | 3 | **\u{20ac}126** |")
                .replace("| old |", "| **\u{20ac}a\\|b** |")
        )
    );
    assert_eq!(out.matches(":at #inst").count(), 1);
    assert_eq!(apply(&out, &us).0, out);
    // A row that changed meanwhile isn't filled with the old row's answer.
    let moved = with(TABLE).replace("Dublin", "Cork");
    assert_eq!(apply_reporting(&moved, &us).1, ["m:0"]);
}

#[test]
fn one_cell_and_what_goes_wrong() {
    let t = "City | Cost\n-|-\nDublin | 1\nTotal | 0\n<!--[kept t/x :column \"Cost\" :row \"Total\"]-->\n";
    let (out, ..) = after(&with(t), "", "224");
    assert!(
        out.contains("Total | 224") && out.contains("Dublin | 1\n"),
        "{out}"
    );
    for (bad, says) in [
        (t.replace("\"Cost\"", "\"Cots\""), "Did you mean"),
        (t.replace("\"Total\"", "\"Totl\""), "no row called"),
        (
            "No table.\n\n<!--[kept t/x :column \"A\"]-->\n".into(),
            "no table above",
        ),
    ] {
        let d = read_doc(&with(&bad));
        assert!(
            d.places.is_empty() && d.problems[0].message.contains(says),
            "{:?}",
            d.problems
        );
    }
}

/// What a later version adds, this one carries along and never breaks.
#[test]
fn what_this_version_doesnt_know_is_kept() {
    let m = "<!--[kept t/x {:a #geo/point [1 2]} :as [:strong value] :later {:deep [1 \"]-- \" (x)]} :tag #u/x \"y\"]-->";
    let (out, skipped, problems) = after(&with(&format!("A {m}0<!--[kept/end]--> b\n")), "", "42");
    assert!(skipped.is_empty() && problems.is_empty());
    assert_eq!(
        strip(&out),
        with(&format!("A {m}**42**<!--[kept/end]--> b\n"))
    );
    // A tag it doesn't know keeps the old value and says so.
    let doc = with("A <!--[kept t/x :as [:later value]]-->old<!--[kept/end]--> b\n");
    let (out, _, problems) = after(&doc, "", "42");
    assert!(
        out == doc && problems[0].contains("there is no :later"),
        "{problems:?}"
    );
    // Other EDN in a comment isn't a marker, and neither is ordinary writing.
    for c in [
        "[ ] todo",
        "[kept]",
        "[keptish a]",
        "kept a",
        "[later/thing a]",
    ] {
        let d = read_doc(&with(&format!("A <!--{c}-->\n")));
        assert!(
            d.places.is_empty() && d.problems.is_empty(),
            "{c} {:?}",
            d.problems
        );
    }
}

#[test]
fn markers_are_edn() {
    let docs = [
        with("A <!--[kept t/x {:q \"a ] b\"} :as [:strong value]]-->0<!--[kept/end]--> b\n"),
        with("- 0<!--[kept/end t/x]-->\n"),
        with(TABLE),
    ];
    for d in docs {
        let (out, ..) = apply_reporting(&d, &[]);
        for c in out
            .split("<!--")
            .skip(1)
            .map(|c| c.split("-->").next().unwrap())
        {
            if c.starts_with("[kept") {
                read(c).unwrap_or_else(|e| panic!("{c}: {e}"));
            }
        }
    }
    let (out, ..) = after(&with("- \u{2014}<!--[kept/end t/x]--> b\n"), "", "42");
    let c = out
        .split("<!--")
        .nth(1)
        .unwrap()
        .split("-->")
        .next()
        .unwrap();
    assert!(read(c).is_ok() && c.contains(":check jfcwqb"), "{c}");
}

#[test]
fn a_marker_that_cant_be_read_is_a_problem_and_the_rest_still_reads() {
    let d = read_doc(&with(
        "A <!--[kept t/x :as [:strong]--><!--[kept/end]--> B <!--[kept t/x]-->2<!--[kept/end]-->\n",
    ));
    assert_eq!(
        (d.places.len(), d.problems.len()),
        (1, 1),
        "{:?}",
        d.problems
    );
}

#[test]
fn whole_numbers_divide_exactly_where_they_can() {
    for (e, want) in [
        ("(/ 6 3)", "2"),
        ("(/ 12 3 2)", "2"),
        ("(/ 9 2)", "4.5"),
        ("(/ 2)", "0.5"),
        ("(/ -6 3)", "-2"),
    ] {
        assert_eq!(
            block(e, "nil").as_deref(),
            Ok(want.trim_start_matches(' ')),
            "{e}"
        );
    }
    assert!(block("(/ 6 0)", "nil").is_err());
}

#[test]
fn a_site_is_named_alone() {
    use workspace_actions::action::parse_action;
    let with = |h: &str| {
        parse_action(&format!(
            "{{:id :a/b :needs {{:fetch [{h}]}} :fn (fn [] {{:keep 1}})}}"
        ))
    };
    assert!(with("\"api.example.org\" [:post \"api.example.org\"]").is_ok());
    for h in [
        "\"https://example.org\"",
        "\"example.org/x\"",
        "\"example.org:8080\"",
        "\"\"",
        "[:post \"example.org/x\"]",
    ] {
        assert!(with(h).is_err(), "{h}");
    }
}

#[test]
fn a_place_says_which_comment_names_it() {
    let d = read_doc(&with(
        "A <!--[kept t/x {:q 1}]-->0<!--[kept/end]--> b\n\n- 0<!--[kept/end t/x]-->\n",
    ));
    let m: Vec<&str> = d.places.iter().map(|p| p.marker.as_str()).collect();
    assert_eq!(m, ["<!--[kept t/x {:q 1}]-->", "<!--[kept/end t/x]-->"]);
}

#[test]
fn a_block_that_ends_in_html_leaves_its_closing_marker_a_line_of_its_own() {
    let t = "<!--[kept t/x :as [:details [:summary \"More\"] [:p value]]]-->\n<!--[kept/end]-->\n\nMine.\n";
    let (out, problems, _) = after(t, "nil", "\"a\"");
    assert!(problems.is_empty(), "{problems:?}");
    assert!(
        out.contains("</details>\n\n<!--[kept/end]-->\n\nMine."),
        "{out}"
    );
    // Written again, it's as it was.
    let (again, _, _) = after(&out, "nil", "\"a\"");
    assert_eq!(
        strip(&again)
            .matches("</details>\n\n<!--[kept/end]")
            .count(),
        1,
        "{again}"
    );
    // Any other block keeps its marker on the next line.
    let (list, _, _) = after(
        "<!--[kept t/x :as [:ul value]]-->\n<!--[kept/end]-->\n",
        "nil",
        "[\"a\"]",
    );
    assert!(list.contains("- a\n<!--[kept/end]-->"), "{list}");
}

#[test]
fn a_problem_says_which_marker_it_is_in() {
    let table = "| A | B |\n|---|---|\n| 1 | |\n\n<!--[kept t/x :column \"Bee\"]-->\n";
    let doc = read_doc(&with(table));
    let p = &doc.problems[0];
    assert_eq!(
        p.message,
        "there's no column called \"Bee\". This table's columns: \"A\", \"B\""
    );
    assert_eq!(
        p.marker.as_deref(),
        Some("<!--[kept t/x :column \"Bee\"]-->")
    );
    let doc = read_doc("a <!--[kept t/x]-->1\n");
    assert_eq!(doc.problems[0].marker.as_deref(), Some("<!--[kept t/x]-->"));
}

#[test]
fn a_part_says_what_its_called() {
    // Wherever a part is written: in a line, a list, a block, a table of HTML and one of Markdown's.
    for (template, wants) in [
        (
            r#"[:p [:span {:id :a :aria-label "Row 1, column 2"} "·"]]"#,
            r#"<span id="a" aria-label="Row 1, column 2">·</span>"#,
        ),
        (
            r#"[:ul [:li {:id :a :aria-label "First"} "x"]]"#,
            r#"- <span id="a" aria-label="First">x</span>"#,
        ),
        (
            r#"[:p {:id :a :aria-label "All of it"} "x"]"#,
            r#"<div id="a" aria-label="All of it">"#,
        ),
        (
            r#"[:table [:tr [:td {:id :a :aria-label (str "Row " 1)} "·"]]]"#,
            r#"<td id="a" aria-label="Row 1">·</td>"#,
        ),
        (
            r#"[:table [:tr [:td [:span {:id :a :aria-label "one | two"} "·"]]]]"#,
            r#"| <span id="a" aria-label="one &#124; two">·</span> |"#,
        ),
        // Nothing to say is no name.
        (
            r#"[:p [:span {:id :a :aria-label nil} "x"]]"#,
            r#"<span id="a">x</span>"#,
        ),
        (
            r#"[:p [:span {:id :a :aria-label " "} "x"]]"#,
            r#"<span id="a">x</span>"#,
        ),
    ] {
        let out = block(template, "{}").unwrap();
        assert!(out.contains(wants), "{template}\n{out}");
    }
}

#[test]
fn what_a_part_is_called_is_one_line_of_plain_text_and_cut() {
    let said = |label: &str| {
        let out = block(
            &format!("[:p [:span {{:id :a :aria-label {label}}} \"x\"]]"),
            "{}",
        );
        let out = out.unwrap();
        let at = out.find("aria-label=\"").unwrap() + 12;
        out[at..at + out[at..].find('"').unwrap()].to_string()
    };
    assert_eq!(said(r#""a\n\nb""#), "a b");
    assert_eq!(
        said(r#""\"><b role=\"x\">""#),
        "&quot;&gt;&lt;b role=&quot;x&quot;&gt;"
    );
    assert_eq!(said("\"a\u{202e}b\""), "ab");
    let long = said(&format!("{:?}", "a".repeat(500)));
    assert_eq!(long, format!("{}…", "a".repeat(79)));
}

#[test]
fn only_a_part_is_given_a_name() {
    let e = block(r#"[:p [:span {:aria-label "x"} "x"]]"#, "{}").unwrap_err();
    assert!(e.contains(":id"), "{e}");
}
