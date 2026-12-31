//! Typing in a document while values are drawn in it: what's saved has the
//! edit, and never a drawn value.

use workspace_actions::markdown::{apply, apply_as, read_doc, unshown};
use workspace_actions::place::Update;
use workspace_edn::{print, read};

const ACTIONS: &str =
    "<!--action {:id :game/board :on #{:open :tap} :fn (fn [r env ctx] {:show \"\"})} -->\n\
<!--action {:id :row/total :on :open :fn (fn [r env ctx] {:show \"\"})} -->\n";

/// The document with a value kept in each place, and the values to draw over them.
fn set_up(body: &str) -> (String, Vec<Update>) {
    let blank = format!("{ACTIONS}\n{body}");
    let values = |word: &str, at: &str| -> Vec<Update> {
        read_doc(&blank)
            .places
            .iter()
            .enumerate()
            .map(|(i, p)| Update {
                key: p.key.clone(),
                action: p.action.clone(),
                inputs: p.inputs.clone(),
                at: at.into(),
                keep: read(&format!("\"{word}{i}\"")).unwrap(),
            })
            .collect()
    };
    let (stored, skipped) = apply(&blank, &values("kept", "2026-12-30T09:00:00Z"));
    assert_eq!(skipped, Vec::<String>::new());
    (stored, values("SHOWN", "2026-12-31T09:00:00Z"))
}

fn draw(stored: &str, live: &[Update]) -> String {
    let (text, skipped, problems, _) = apply_as(stored, None, live, true);
    assert!(skipped.is_empty() && problems.is_empty(), "{skipped:?}");
    text
}

const BODIES: [&str; 6] = [
    "Before <!--[kept game/board {:n 1}]--><!--[kept/end]--> after.\n\nMore text here.\n",
    "# Game\n\n<!--[kept game/board {:n 1}]-->\n<!--[kept/end]-->\n\nBelow it.\n",
    "Two: <!--[kept game/board {:n 1}]--><!--[kept/end]--> <!--[kept game/board {:n 2}]--><!--[kept/end]--> end.\n",
    "Same: <!--[kept game/board {}]--><!--[kept/end]--><!--[kept game/board {}]--><!--[kept/end]--> é end.\n",
    "| Name | Total |\n| --- | --- |\n| Ada | |\n| Bob | |\n\n<!--[kept row/total {} :column \"Total\"]-->\n\nUnder.\n",
    "- one\n- <!--[kept game/board {:n 1}]--><!--[kept/end]-->\n- three\n",
];

/// A small repeatable run of numbers.
struct Dice(u64);
impl Dice {
    fn below(&mut self, n: usize) -> usize {
        self.0 = self
            .0
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        ((self.0 >> 33) as usize) % n.max(1)
    }
}

/// Where `drawn` differs from `stored`, and what each has there.
fn regions(stored: &str, drawn: &str, live: &[Update]) -> Vec<(usize, usize)> {
    // A drawn value's place holds the drawn word: from its opening marker to its closing one, or its cell.
    let mut out = Vec::new();
    for (i, _) in live.iter().enumerate() {
        let word = format!("SHOWN{i}");
        for (at, _) in drawn.match_indices(&word) {
            let line = drawn[..at].rfind('\n').map_or(0, |n| n + 1);
            let open = drawn[..at].rfind("<!--[kept game");
            let close = drawn[at..].find("<!--[kept/end]-->").map(|n| at + n + 17);
            match (open, close) {
                (Some(o), Some(c)) => out.push((o, c)),
                _ => {
                    let from = drawn[line..at].rfind('|').map_or(line, |n| line + n + 1);
                    let to = drawn[at..].find('|').map_or(drawn.len(), |n| at + n);
                    out.push((from, to));
                }
            }
        }
    }
    if let Some(m) = drawn.find("<!--[kept row/total") {
        out.push((m, m + drawn[m..].find("-->").unwrap() + 3));
    }
    out.sort_unstable();
    assert!(!out.is_empty(), "{stored}");
    out
}

#[test]
fn an_edit_is_saved_and_a_shown_value_never_is() {
    let bits = [
        "x", "\n", "\n\n", "<", "<!--", "-->", "```\n", "`", "|", " ", "é", "- ", "> ", "[kept",
        "", "{:n 1}", "| Total ",
    ];
    let mut dice = Dice(7);
    let (mut refused, mut inside) = (0, 0);
    for body in BODIES {
        let (stored, live) = set_up(body);
        let drawn = draw(&stored, &live);
        assert_ne!(stored, drawn);
        let places = regions(&stored, &drawn, &live);
        let marks: Vec<usize> = (0..=drawn.len())
            .filter(|i| drawn.is_char_boundary(*i))
            .collect();
        for _ in 0..6000 {
            let a = marks[dice.below(marks.len())];
            let long = if dice.below(3) == 0 { drawn.len() } else { 12 };
            let b = (a + dice.below(long)).min(drawn.len());
            let b = if dice.below(3) == 0 || !drawn.is_char_boundary(b) {
                a
            } else {
                b
            };
            // Typed, or a whole place pasted.
            let typed = match dice.below(12) {
                0 => {
                    let (s, e) = places[dice.below(places.len())];
                    drawn[s..e].to_string()
                }
                1 => format!(
                    "{}{}",
                    bits[dice.below(bits.len())],
                    bits[dice.below(bits.len())]
                ),
                _ => bits[dice.below(bits.len())].to_string(),
            };
            let mut edited = drawn.clone();
            edited.replace_range(a..b, &typed);
            let out = unshown(&stored, None, &live, &edited);
            // The edge of a cell is in the cell.
            let cell = |s: usize| drawn[..s].ends_with('|');
            let reaches = places.iter().any(|(s, e)| {
                let within = |i: usize| (*s < i && i < *e) || (cell(*s) && (i == *s || i == *e));
                within(a) || within(b)
            });
            let removes = places.iter().any(|(s, e)| a <= *s && *e <= b);
            let pasted = typed.contains("SHOWN") || typed.contains("[kept row");
            if reaches {
                inside += 1;
            }
            let Some(out) = out else {
                refused += 1;
                assert!(reaches || pasted, "refused {a}..{b} {typed:?} in\n{drawn}");
                continue;
            };
            if !pasted || !body.contains(":column") {
                assert!(
                    !out.contains("SHOWN"),
                    "{a}..{b} {typed:?} saved\n{out}\nfrom\n{edited}"
                );
            }
            // A cell typed in the place of one is the column's, so its value goes back in it.
            let recelled = removes && body.contains(":column");
            if !reaches && !pasted && !recelled {
                // The same edit, made to the document as it is.
                let shift = |i: usize| {
                    let mut back = i as isize;
                    for (s, e) in &places {
                        if *e <= i {
                            let kept = drawn[*s..*e].replace("SHOWN", "kept").len();
                            back -= (e - s) as isize - kept as isize;
                        }
                    }
                    back as usize
                };
                let mut want = stored.clone();
                want.replace_range(shift(a)..shift(b), &typed);
                assert_eq!(out, want, "{a}..{b} {typed:?} (removes: {removes})");
            }
        }
    }
    assert!(
        refused > 100 && inside > 100,
        "{refused} refused, {inside} inside"
    );
}

#[test]
fn a_change_inside_a_shown_value_isn_t_saved() {
    let (stored, live) = set_up(BODIES[0]);
    let drawn = draw(&stored, &live);
    let edited = drawn.replace("SHOWN0", "SHOxWN0");
    assert_eq!(unshown(&stored, None, &live, &edited), Some(stored.clone()));
    // What it showed a move ago, as undo brings back.
    let undone = drawn.replace("SHOWN0", "EARLIER");
    assert_eq!(unshown(&stored, None, &live, &undone), Some(stored.clone()));
    // With a change to the text around it, which is.
    let both = undone.replace("after", "afterwards");
    assert_eq!(
        unshown(&stored, None, &live, &both),
        Some(stored.replace("after", "afterwards"))
    );
    // Half of it deleted, with the text beside it.
    let from = drawn.find("Before").unwrap();
    let half = format!("{}{}", &drawn[..from], &drawn[drawn.find("WN0").unwrap()..]);
    assert_eq!(unshown(&stored, None, &live, &half), None);
}

#[test]
fn a_shown_value_can_be_deleted_whole_or_copied() {
    let (stored, live) = set_up(BODIES[2]);
    let drawn = draw(&stored, &live);
    let places = regions(&stored, &drawn, &live);
    let (s, e) = places[0];
    let mut edited = drawn.clone();
    edited.replace_range(s..e, "");
    let out = unshown(&stored, None, &live, &edited).expect("deleting a place whole is an edit");
    assert_eq!(read_doc(&out).places.len(), 1);
    assert!(out.contains("kept1") && !out.contains("kept0"));

    let mut twice = drawn.clone();
    twice.push_str(&format!("\n{}\n", &drawn[s..e]));
    let out = unshown(&stored, None, &live, &twice).unwrap();
    assert_eq!(out.matches("kept0").count(), 2);
    assert!(!out.contains("SHOWN"));
}

#[test]
fn a_column_beside_a_shown_one() {
    let (stored, live) = set_up(BODIES[4]);
    let drawn = draw(&stored, &live);
    let edited: String = drawn
        .lines()
        .map(|l| match l {
            l if l.starts_with("| Name") => l.replacen("| Name", "| Name | Age", 1),
            l if l.starts_with("| ---") => format!("| --- {l}"),
            l if l.starts_with("| Ada") => l.replacen("| Ada", "| Ada | 36", 1),
            l if l.starts_with("| Bob") => l.replacen("| Bob", "| Bob | 41", 1),
            l => l.to_string(),
        } + "\n")
        .collect();
    let out = unshown(&stored, None, &live, &edited).expect("a column can be added");
    assert!(out.contains("| Ada | 36 | kept0 |"), "{out}");
    assert!(!out.contains("SHOWN"), "{out}");
}

#[test]
fn text_typed_before_a_value_with_no_opening_marker() {
    let blank = format!("{ACTIONS}\n—<!--[kept/end game/board {{}}]-->\n\nNext.\n");
    let p = read_doc(&blank).places.remove(0);
    let value = |word: &str, at: &str| Update {
        key: p.key.clone(),
        action: p.action.clone(),
        inputs: p.inputs.clone(),
        at: at.into(),
        keep: read(&print(&workspace_edn::Value::Str(word.into()))).unwrap(),
    };
    let (stored, _) = apply(&blank, &[value("kept0", "2026-12-30T09:00:00Z")]);
    let live = [value("SHOWN0", "2026-12-31T09:00:00Z")];
    let drawn = draw(&stored, &live);
    let out = unshown(&stored, None, &live, &drawn.replace("SHOWN0", "Hi SHOWN0")).unwrap();
    assert!(
        out.contains("Hi kept0<!--") && !out.contains("SHOWN"),
        "{out}"
    );
    assert_eq!(
        unshown(&stored, None, &live, &drawn.replace("SHOWN0", "SHOxWN0")),
        None
    );
}
