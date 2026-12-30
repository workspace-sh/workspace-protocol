//! Text, with `clojure.string`'s names (`docs/actions/reference.md`). Each
//! answer is what Clojure gives, for a separator that's plain text.

use serde_json::{json, Value as J};
use workspace_actions::api;

fn go(body: &str) -> Result<String, String> {
    let edn = format!("{{:id :t/a :fn (fn [r env ctx] {{:keep {body}}})}}");
    let input = json!({ "edn": edn, "input": "{:request nil :ctx {} :granted {}}" });
    let out: J =
        serde_json::from_str(&api::call("run", &input.to_string(), &mut || false)).unwrap();
    match out["keepEdn"].as_str() {
        Some(kept) => Ok(kept.to_string()),
        None => Err(out["message"].as_str().unwrap().to_string()),
    }
}

#[test]
fn text_is_split_joined_and_searched() {
    for (body, is) in [
        (r#"(str/split "cat" "")"#, r#"["c" "a" "t"]"#),
        (r#"(str/split "a, b,, c" ",")"#, r#"["a" " b" "" " c"]"#),
        (r#"(str/split "a,b,," ",")"#, r#"["a" "b"]"#),
        (r#"(str/split ",a" ",")"#, r#"["" "a"]"#),
        (r#"(str/split "," ",")"#, "[]"),
        (r#"(str/split "" ",")"#, r#"[""]"#),
        (r#"(str/split "" "")"#, r#"[""]"#),
        (r#"(str/split "a.b" ".")"#, r#"["a" "b"]"#),
        (r#"(str/join ["a" 1 nil :b])"#, r#""a1:b""#),
        (r#"(str/join ", " ["a" "b" "c"])"#, r#""a, b, c""#),
        (r#"(str/join ", " [])"#, r#""""#),
        (r#"(subs "crane" 1)"#, r#""rane""#),
        (r#"(subs "crane" 1 3)"#, r#""ra""#),
        (r#"(subs "crane" 5)"#, r#""""#),
        (r#"(subs "🚩é🚩" 1 2)"#, r#""é""#),
        (r#"(str/index-of "🚩é" "é")"#, "1"),
        (r#"(str/index-of "crane" "z")"#, "nil"),
        (r#"(str/trim "  a b \n")"#, r#""a b""#),
        (r#"(str/blank? "  ")"#, "true"),
        ("(str/blank? nil)", "true"),
        (r#"(str/blank? "a")"#, "false"),
        (r#"(str/includes? "crane" "ran")"#, "true"),
        (r#"(str/starts-with? "crane" "cr")"#, "true"),
        (r#"(str/ends-with? "crane" "cr")"#, "false"),
        (r#"(str/replace "a.b.c" "." "-")"#, r#""a-b-c""#),
        (r#"(str/replace "ab" "" "-")"#, r#""-a-b-""#),
        (r#"(str/upper-case "straße")"#, r#""STRASSE""#),
        (r#"(str/lower-case "ÀB")"#, r#""àb""#),
        (r#"(map str/upper-case ["a" "b"])"#, r#"["A" "B"]"#),
    ] {
        assert_eq!(go(body).as_deref(), Ok(is), "{body}");
    }
}

#[test]
fn what_text_functions_cannot_take_is_said() {
    for body in [
        r#"(subs "crane" 6)"#,
        r#"(subs "crane" -1)"#,
        r#"(subs "crane" 3 1)"#,
        "(str/upper-case nil)",
        "(str/split 4 \"\")",
        "(str/replace \"a\" \"a\")",
        "(str/join 1 [2])",
    ] {
        assert!(go(body).is_err(), "{body}");
    }
    assert!(go("(str/uppercase \"a\")")
        .unwrap_err()
        .contains("str/uppercase"));
}

#[test]
fn text_cannot_outgrow_what_a_run_may_hold() {
    let doubled = "(reduce (fn [s n] (str/replace s \"a\" \"aaaaaaaaaa\")) \"a\" (range 30))";
    assert!(go(&format!("(count {doubled})"))
        .unwrap_err()
        .contains("larger than this device allows"));
}
