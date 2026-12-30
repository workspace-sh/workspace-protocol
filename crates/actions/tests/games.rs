//! Chance, time between moments, list functions, knowing who's running, and
//! adding a row to a table.

use workspace_actions::plan::{plan, Event};
use workspace_actions::{parse_action, run, Answer, Input, Limits, Needs, Outcome};
use workspace_edn::{print, read, Value};

fn go(body: &str, ctx: &str, granted: Needs, answers: &[(&str, &str)]) -> Outcome {
    let action = parse_action(&format!(
        "{{:id :t/a :on :tap :needs {{:who true :add [\"scores.table\"]}} :fn (fn [r env ctx] {body})}}"
    ))
    .expect("the action reads");
    let input = Input {
        request: Value::Nil,
        ctx: read(ctx).unwrap(),
        granted,
        answers: answers
            .iter()
            .map(|(q, a)| (print(&read(q).unwrap()), Answer::Value(read(a).unwrap())))
            .collect(),
    };
    run(&action, &input, Limits::default(), &mut || false)
}

fn kept(body: &str) -> String {
    match go(&format!("{{:keep {body}}}"), "{}", Needs::default(), &[]) {
        Outcome::Done { keep, .. } => print(&keep.unwrap()),
        other => panic!("{body}: {other:?}"),
    }
}

fn all() -> Needs {
    Needs {
        who: true,
        add: vec!["scores.table".into()],
        ..Needs::default()
    }
}

#[test]
fn lists_and_whole_numbers() {
    for (body, want) in [
        ("(conj [1 2] 3)", "[1 2 3]"),
        ("(conj nil 1)", "(1)"),
        ("(some (fn [x] (when (> x 1) (* x 10))) [1 2 3])", "20"),
        ("(some (fn [x] (> x 9)) [1 2 3])", "nil"),
        ("(every? number? [1 2])", "true"),
        ("(every? number? [])", "true"),
        ("[(mod 7 3) (mod -7 3) (quot -7 3) (abs -4)]", "[1 2 -2 4]"),
        ("(sort [3 1 2])", "[1 2 3]"),
        ("(sort [\"b\" \"a\"])", "[\"a\" \"b\"]"),
        (
            "(sort-by :s [{:s 9 :n \"c\"} {:s 4 :n \"a\"} {:s 9 :n \"b\"}])",
            "[{:n \"a\" :s 4} {:n \"c\" :s 9} {:n \"b\" :s 9}]",
        ),
        ("(distinct [1 2 1 3 2])", "[1 2 3]"),
        (
            "(seconds-between \"2026-12-27T10:00:00Z\" \"2026-12-27T10:01:30Z\")",
            "90",
        ),
    ] {
        assert_eq!(kept(body), want, "{body}");
    }
}

#[test]
fn chance_asks_for_one_seed_and_replays() {
    let body = "{:keep [(shuffle (range 6)) (rand-int 6) (rand-nth [:a :b :c])]}";
    let Outcome::Needs { request, .. } = go(body, "{}", Needs::default(), &[]) else {
        panic!("it should ask for a seed");
    };
    assert_eq!(print(&request), "{:op :seed}");
    let seed = [("{:op :seed}", "\"0000000000000000\"")];
    let once = go(body, "{}", Needs::default(), &seed);
    assert_eq!(once, go(body, "{}", Needs::default(), &seed));
    let Outcome::Done { asked, .. } = once else {
        panic!("{once:?}")
    };
    assert_eq!(asked.len(), 1);
    // SplitMix64's published first output for seed 0 is 0xE220A8397B1DCDAF.
    let Outcome::Done { keep, .. } = go("{:keep (rand)}", "{}", Needs::default(), &seed) else {
        panic!()
    };
    let want = (0xE220_A839_7B1D_CDAF_u64 >> 11) as f64 / (1u64 << 53) as f64;
    assert_eq!(keep, Some(Value::Float(want)));
}

#[test]
fn who_is_running_is_told_only_when_allowed() {
    let ctx = "{:member {:id \"m1\" :name \"Sam\"} :device \"d1\" :locale \"en\"}";
    let body = "{:keep [(:member ctx) (:device ctx) (:locale ctx)]}";
    let said = |granted| match go(body, ctx, granted, &[]) {
        Outcome::Done { keep, .. } => print(&keep.unwrap()),
        other => panic!("{other:?}"),
    };
    assert_eq!(said(Needs::default()), "[nil nil \"en\"]");
    assert_eq!(said(all()), "[{:id \"m1\" :name \"Sam\"} \"d1\" \"en\"]");
}

#[test]
fn a_row_is_added_only_from_a_tap_to_a_table_allowed() {
    let body = "{:add {:to \"scores.table\" :row {\"who\" \"Sam\" \"seconds\" 42}}}";
    let tap = "{:trigger :tap}";
    let Outcome::Done { add, keep, .. } = go(body, tap, all(), &[]) else {
        panic!()
    };
    assert!(keep.is_none() && add.is_some());
    let reason = |body: &str, ctx: &str, granted| match go(body, ctx, granted, &[]) {
        Outcome::Failed { reason, .. } => reason,
        other => panic!("{body}: {other:?}"),
    };
    assert_eq!(reason(body, "{:trigger :open}", all()), "refused");
    assert_eq!(reason(body, tap, Needs::default()), "refused");
    let elsewhere = "{:add {:to \"other.table\" :row {\"a\" 1}}}";
    assert_eq!(reason(elsewhere, tap, all()), "refused");
    for bad in ["{\"id\" 1}", "{\"x-kept\" 1}", "{\"a\" [1]}", "{}"] {
        let body = format!("{{:add {{:to \"scores.table\" :row {bad}}}}}");
        assert_eq!(reason(&body, tap, all()), "failed", "{bad}");
    }
    // Winning is what adds: nil adds nothing.
    let none = go("{:keep 1 :add (when false {})}", tap, all(), &[]);
    assert!(matches!(none, Outcome::Done { add: None, .. }), "{none:?}");
}

#[test]
fn a_table_to_add_to_is_inside_the_workspace() {
    for path in ["../scores.table", "/scores.table", "scores.csv"] {
        let edn =
            format!("{{:id :t/a :needs {{:add [\"{path}\"]}} :fn (fn [r env ctx] {{:keep 1}})}}");
        assert!(parse_action(&edn).is_err(), "{path}");
    }
}

#[test]
fn a_plan_leaves_who_out_of_the_run_until_allowed() {
    let text = "<!--[kept t/a]-->x<!--[kept/end]-->\n\n<!--action\n{:id :t/a :on :tap :needs {:who true} :fn (fn [r env ctx] {:keep 1})}\n-->\n";
    let doc = workspace_actions::markdown::read_doc(text);
    let base = read("{:member {:id \"m1\"} :device \"d1\"}").unwrap();
    let event = Event::Tap {
        key: doc.places[0].key.clone(),
        part: None,
        command: None,
    };
    let now = "2026-12-27T10:00:00Z".parse().unwrap();
    let denied = plan(&doc, &event, now, None, &|_| Needs::default(), &base);
    assert!(denied.runs.is_empty());
    assert!(denied.ungranted[0].missing.who);
    let allowed = plan(&doc, &event, now, None, &|_| all(), &base);
    assert!(print(&allowed.runs[0].ctx).contains(":member"));
}
