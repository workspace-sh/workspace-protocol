//! What a question's choices may be (`docs/actions/reference.md`, "Asking"),
//! through the same operations an app calls.

use serde_json::{json, Value as J};
use workspace_actions::api::call;
use workspace_actions::choices::{icons, CHOICES, COLORS};

fn c(op: &str, input: J) -> J {
    serde_json::from_str(&call(op, &input.to_string(), &mut || false)).unwrap()
}

fn action(ask: &str) -> String {
    format!("{{:id :t/ask :on :tap :needs {{:ask true}} :fn (fn [_ env ctx] {{:keep {ask}}})}}")
}

fn step(edn: &str, answers: J) -> J {
    c(
        "run",
        json!({ "edn": edn, "input": "{:granted {:ask true}}", "answers": answers }),
    )
}

/// The choices the app is given for `choices`, or why the run failed.
fn given(choices: &str) -> Result<J, String> {
    let out = step(
        &action(&format!("(env/ask \"Which?\" {choices})")),
        json!([]),
    );
    match out["status"].as_str() {
        Some("needs") => Ok(out["request"]["choices"].clone()),
        _ => Err(out["message"].as_str().unwrap().to_string()),
    }
}

/// The one choice `choice` is, as the app is given it.
fn one(choice: &str) -> J {
    given(&format!("[{choice}]")).unwrap()[0].clone()
}

/// What the run keeps when the person takes the choice at `at`.
fn keeps(edn: &str, at: usize) -> J {
    let asked = step(edn, json!([]));
    let value = &asked["request"]["choices"][at]["value"];
    let answer = c(
        "answer",
        json!({ "requestEdn": asked["requestEdn"], "value": value }),
    );
    step(edn, json!([[asked["requestEdn"], answer["answerEdn"]]]))["keepEdn"].clone()
}

/// The example in the reference, as written there.
fn documented() -> String {
    let doc = include_str!("../../../docs/actions/reference.md");
    let section = doc.split("### What a choice looks like").nth(1).unwrap();
    let code = section.split("```clojure\n").nth(1).unwrap();
    code.split("```").next().unwrap().to_string()
}

#[test]
fn the_documented_example_is_what_an_app_is_given() {
    let edn = action(&documented());
    let asked = json!([
        { "value": "sunset", "label": "Sunset", "color": "#ff8800" },
        { "value": "leaf", "label": "Leaf", "color": "green", "icon": "leaf" },
        { "value": "office", "label": "The office", "icon": "building" },
        { "value": "lake", "label": "By the lake", "image": "pictures/lake.jpg" },
        { "value": "Somewhere else", "label": "Somewhere else" },
    ]);
    let out = step(&edn, json!([]));
    assert_eq!(out["request"]["choices"], asked);
    assert_eq!(out["request"]["question"], "Which colour, or where?");
    // And without running it: what the value it fills in looks like.
    assert_eq!(c("describe", json!({ "edn": edn }))["asks"], json!([asked]));
    assert_eq!(keeps(&edn, 3), "\"lake\"");
    assert_eq!(keeps(&edn, 4), "\"Somewhere else\"");
}

#[test]
fn the_documented_names_are_the_ones_there_are() {
    let doc = include_str!("../../../docs/actions/reference.md");
    let words = |s: &str| -> Vec<String> {
        s.split('`')
            .skip(1)
            .step_by(2)
            .map(str::to_string)
            .collect()
    };
    let table = doc.split("**The names an icon may have**").nth(1).unwrap();
    let rows = table
        .lines()
        .skip_while(|l| !l.starts_with("| ---"))
        .skip(1);
    let named: Vec<String> = rows
        .take_while(|l| l.starts_with('|'))
        .flat_map(words)
        .collect();
    assert_eq!(named, icons().collect::<Vec<_>>());
    assert!(named.len() > 40, "{named:?}");
    let colors = doc.lines().find(|l| l.starts_with("| `:color`")).unwrap();
    assert_eq!(words(colors)[1..15], COLORS.map(str::to_string));
}

#[test]
fn a_choice_that_cant_be_used_is_named_by_its_place() {
    for (choices, why) in [
        (
            r#"["One" {:label "Two"}]"#,
            "choice 2 has no :value, the answer it gives",
        ),
        (
            r#"["One" "Two" :three]"#,
            "choice 3 isn't a word, or a map with a :value",
        ),
        (r#"[nil]"#, "choice 1 isn't a word, or a map with a :value"),
        (
            r#"["One" " "]"#,
            "choice 2 has nothing to call it: give it a :label",
        ),
        (
            r#"[{:value nil}]"#,
            "choice 1 has nothing to call it: give it a :label",
        ),
        (
            r#""One""#,
            "a question's choices are a vector, [\"One\" \"Two\"]",
        ),
        (
            "(map (fn [n] n) (range 51))",
            "a question has at most 50 choices, and this has 51",
        ),
    ] {
        assert_eq!(given(choices), Err(why.to_string()), "{choices}");
    }
    let most = given(&format!("(range {CHOICES})")).unwrap();
    assert_eq!(most.as_array().unwrap().len(), CHOICES);
}

#[test]
fn a_label_is_one_line_of_at_most_60_characters() {
    let label = |choice: &str| one(choice)["label"].as_str().unwrap().to_string();
    assert_eq!(label(r#"{:value 1 :label " Two\n lines "}"#), "Two lines");
    let long = label(&format!("{{:value 1 :label \"{}\"}}", "a".repeat(61)));
    assert_eq!(long, format!("{}…", "a".repeat(59)));
    assert_eq!(label(&format!("\"{}\"", "a".repeat(60))), "a".repeat(60));
    // Without one, or with one that isn't a name: the value as it would be written.
    assert_eq!(label("{:value 7}"), "7");
    assert_eq!(label("{:value [53.3 -6.2]}"), "53.3, -6.2");
    assert_eq!(label(r#"{:value "a" :label {:b 1}}"#), "a");
    assert_eq!(label(r#"{:value nil :label "None"}"#), "None");
}

#[test]
fn a_look_that_cant_be_read_is_gray_or_nothing() {
    let look = |key: &str, v: &str| one(&format!("{{:value 1 {key} {v}}}"))[&key[1..]].clone();
    for (said, is) in [
        (":teal", "teal"),
        ("\"indigo\"", "indigo"),
        ("\"#F80\"", "#FF8800"),
        ("\"#ff8800\"", "#ff8800"),
        ("\"#ff88\"", "gray"),
        ("\"#é0\"", "gray"),
        ("\"octarine\"", "gray"),
        ("3", "gray"),
    ] {
        assert_eq!(look(":color", said), is, "{said}");
    }
    assert_eq!(look(":color", "nil"), J::Null);
    for name in icons() {
        assert_eq!(look(":icon", &format!("\"{name}\"")), name);
    }
    for emoji in ["🍎", "👩🏽‍🚀", "🇮🇪", "❤️", "1️⃣", "🏴󠁧󠁢󠁳󠁣󠁴󠁿", "🏳️‍🌈"]
    {
        assert_eq!(look(":icon", &format!("\"{emoji}\"")), emoji);
    }
    assert_eq!(look(":icon", ":bus"), "bus");
    for not in [
        "\"building.2\"",
        "\"Home\"",
        "\"🍎🍎\"",
        "\"🍎 x\"",
        "\"\"",
        "\"1\"",
        "1",
        "nil",
    ] {
        assert_eq!(look(":icon", not), J::Null, "{not}");
    }
}

#[test]
fn a_picture_is_a_file_by_a_relative_path_and_never_hidden_or_from_the_web() {
    let image = |path: &str| {
        one(&json!({})
            .to_string()
            .replace("{}", &format!("{{:value 1 :image {}}}", json!(path))))["image"]
            .clone()
    };
    for path in ["a.png", "./a.png", "../Pictures/a b.png", "é/…/a.png"] {
        assert_eq!(image(path), path);
    }
    for not in [
        "https://example.com/a.png",
        "data:image/png;base64,AA",
        "//example.com/a.png",
        "/a.png",
        ".hidden/a.png",
        "a/.b.png",
        "../.workspace/a.png",
        "a\nb.png",
        " ",
        "",
    ] {
        assert_eq!(image(not), J::Null, "{not:?}");
    }
    assert_eq!(one("{:value 1 :image 3}")["image"], J::Null);
}

#[test]
fn the_answer_is_the_value_as_the_action_wrote_it() {
    let edn = action(
        r#"(let [v (env/ask "Which?" [{:value :sky :label "Sky"} {:value #{1} :label "One"} 3])] (if (= v :sky) "the keyword" v))"#,
    );
    assert_eq!(keeps(&edn, 0), "\"the keyword\"");
    assert_eq!(keeps(&edn, 1), "#{1}");
    assert_eq!(keeps(&edn, 2), "3");
}

#[test]
fn without_choices_it_is_a_confirmation() {
    for ask in [
        r#"(env/ask "Sure?")"#,
        r#"(env/ask "Sure?" nil)"#,
        r#"(env/ask "Sure?" [])"#,
    ] {
        let out = step(&action(ask), json!([]));
        assert_eq!(
            out["request"],
            json!({ "op": "ask", "question": "Sure?" }),
            "{ask}"
        );
    }
}

#[test]
fn only_choices_written_in_the_action_are_known_without_running_it() {
    let asks = |ask: &str| c("describe", json!({ "edn": action(ask) }))["asks"].clone();
    assert_eq!(
        asks(r#"(let [a (env/ask "A?" ["one"]) b (env/ask (str "B" a) [{:value 2}])] [a b])"#),
        json!([[{ "value": "one", "label": "one" }], [{ "value": 2, "label": "2" }]])
    );
    // Worked out as it runs, or not usable at all.
    for ask in [
        r#"(env/ask "A?" (map str (range 3)))"#,
        r#"(env/ask "A?" [(str "a") "b"])"#,
        r#"(let [x "a"] (env/ask "A?" [x]))"#,
        r#"(env/ask "A?" [{:label "no value"}])"#,
        r#"(env/ask "A?")"#,
    ] {
        assert_eq!(asks(ask), json!([]), "{ask}");
    }
}
