//! Repairing a document (`docs/actions/interactive.md`): a marker that lost a
//! part, or both, goes back where it was, and nothing else changes.

use workspace_actions::markdown::{read_doc, repair, repairs, Repair};
use workspace_edn::print;

const TRIP: &str = "# Trip

Dublin: <!--[kept geo/place {:q \"Dublin\"} :at #inst \"2026-11-25T09:00:00Z\"]-->53.3498, -6.2603<!--[kept/end]--> is where.

- 42<!--[kept/end trip/people :check kvtqmx]--> **people** came
- Nobody else

<!--[kept trip/board]-->
| a | b |
| - | - |
| 1 | 2 |
<!--[kept/end]-->

| Name | Guests |
| - | - |
| Ana | 2 |
| Bo | 3 |

<!--[kept trip/guests :column \"Guests\"]-->

The end.
";

const OPENS: &str = "<!--[kept geo/place {:q \"Dublin\"} :at #inst \"2026-11-25T09:00:00Z\"]-->";
const CLOSES: &str = "<!--[kept/end]-->";

fn all(text: &str, earlier: &[&str]) -> (Vec<Repair>, String) {
    let found = repairs(text, earlier);
    let keys: Vec<&str> = found.iter().map(|r| r.key.as_str()).collect();
    let out = repair(text, earlier, &keys);
    (found, out)
}

#[test]
fn a_whole_document_needs_nothing() {
    assert_eq!(repairs(TRIP, &[TRIP]), vec![]);
    let later = TRIP
        .replace("09:00:00Z", "10:00:00Z")
        .replace("53.3498", "53.35");
    assert_eq!(repairs(&later, &[TRIP]), vec![], "its action ran again");
    let other = TRIP.replace("Dublin\"}", "Cork\"}");
    assert_eq!(
        repairs(&other, &[TRIP]),
        vec![],
        "it was given other inputs"
    );
}

#[test]
fn half_of_a_marker_goes_back() {
    for lost in [
        OPENS,
        "is where.",
        "<!--[kept geo/place {:q \"Dublin\"}",
        ":at #inst \"2026-11-25T09:00:00Z\"]-->",
        "<!--[kept trip/board]-->\n",
        " :check kvtqmx]-->",
    ] {
        let text = TRIP.replacen(lost, "", 1);
        let (found, out) = all(&text, &[TRIP]);
        if lost == "is where." {
            assert_eq!((found, out), (vec![], text));
            continue;
        }
        assert_eq!(found.len(), 1, "{lost}: {found:#?}");
        assert!(found[0].half, "{lost}");
        assert_eq!(out, TRIP, "{lost}");
    }
}

#[test]
fn it_says_what_it_would_change() {
    let text = TRIP.replacen(CLOSES, "", 1);
    let r = &repairs(&text, &[TRIP])[0];
    assert_eq!(
        (&r.actions[..], r.value.as_str()),
        (&["geo/place".to_string()][..], "53.3498, -6.2603")
    );
    assert_eq!(r.was, format!("Dublin: {OPENS}53.3498, -6.2603 is where."));
    assert_eq!(
        r.now,
        format!("Dublin: {OPENS}53.3498, -6.2603{CLOSES} is where.")
    );
}

#[test]
fn what_was_written_since_stays() {
    let text = TRIP
        .replacen(CLOSES, "", 1)
        .replace("# Trip", "# Our trip, planned\n\nA new line.")
        .replace("is where.", "is where we went.")
        .replace("The end.", "");
    let (found, out) = all(&text, &[TRIP]);
    assert_eq!(found.len(), 1);
    assert_eq!(
        out,
        text.replacen("-6.2603", &format!("-6.2603{CLOSES}"), 1)
    );
    // Typed in the value as well: all of it's the value again.
    let typed = text.replace("53.3498, -6.2603", "53.3498, about -6.2603");
    let out = all(&typed, &[TRIP]).1;
    assert_eq!(
        read_doc(&out).places[0].value,
        read_doc(&typed.replacen("-6.2603", &format!("-6.2603{CLOSES}"), 1)).places[0].value
    );
}

#[test]
fn an_app_that_takes_every_comment_away_is_put_right() {
    let mut text = String::new();
    let mut rest = TRIP;
    while let Some(i) = rest.find("<!--") {
        text.push_str(&rest[..i]);
        rest = &rest[i + rest[i..].find("-->").unwrap() + 3..];
    }
    text.push_str(rest);
    let (found, out) = all(&text, &[TRIP]);
    assert_eq!(found.len(), 4, "{found:#?}");
    assert!(
        found.iter().all(|r| !r.half),
        "none has any of its marker left"
    );
    let ids = |t: &str| {
        read_doc(t)
            .places
            .iter()
            .map(|p| (p.action.clone(), p.value.clone()))
            .collect::<Vec<_>>()
    };
    assert_eq!(ids(&out), ids(TRIP));
    // One at a time is the same as all at once.
    let mut one = text.clone();
    while let Some(r) = repairs(&one, &[TRIP]).first() {
        one = repair(&one, &[TRIP], &[&r.key]);
    }
    assert_eq!(one, out);
}

#[test]
fn a_value_that_was_deleted_stays_deleted() {
    let gone = TRIP.replace(&format!("{OPENS}53.3498, -6.2603{CLOSES}"), "It");
    assert_eq!(repairs(&gone, &[TRIP]), vec![]);
    let typed_over = TRIP.replace(
        &format!("{OPENS}53.3498, -6.2603{CLOSES}"),
        "somewhere north",
    );
    assert_eq!(repairs(&typed_over, &[TRIP]), vec![]);
    let line = TRIP.replace(
        "- 42<!--[kept/end trip/people :check kvtqmx]--> **people** came\n",
        "",
    );
    assert_eq!(repairs(&line, &[TRIP]), vec![]);
}

#[test]
fn the_newest_version_that_has_it_is_the_one_used() {
    let text = TRIP.replacen(CLOSES, "", 1);
    let newer = TRIP.replace("09:00:00Z", "11:00:00Z");
    let broken = newer.replacen(CLOSES, "", 1);
    assert_eq!(all(&broken, &[&broken, &newer, TRIP]).1, newer);
    assert_eq!(all(&text, &["", "nothing like it", TRIP]).1, TRIP);
}

#[test]
fn with_no_earlier_version_only_an_empty_value_is_sure() {
    let text = "Total: <!--[kept sum/all]-->\n\nMore.\n";
    let (found, out) = all(text, &[]);
    assert_eq!(found.len(), 1);
    assert_eq!(
        out,
        format!("Total: <!--[kept sum/all]-->{CLOSES}\n\nMore.\n")
    );
    for unsure in [
        "Total: <!--[kept sum/all]-->42 came\n",
        "Total: <!--[kept sum/all]-->\nMore.\n",
        "42<!--[kept/end]--> came\n",
    ] {
        assert_eq!(repairs(unsure, &[]), vec![], "{unsure}");
    }
}

#[test]
fn markers_in_code_are_text() {
    let doc = format!("```\n{OPENS}1{CLOSES}\n```\n");
    assert_eq!(repairs(&doc.replace(CLOSES, ""), &[&doc]), vec![]);
}

/// A number after another, the same each time.
struct Dice(u64);
impl Dice {
    fn roll(&mut self, n: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % n as u64) as usize
    }
}

fn document(d: &mut Dice) -> String {
    let words = [
        "the", "a", "café", "42", "- 7", "**bold**", "won’t", "日本", "x<y", "-->",
    ];
    let mut out = String::from("# Notes\n\n");
    for i in 0..3 + d.roll(6) {
        let some = |d: &mut Dice| {
            (0..1 + d.roll(4))
                .map(|_| words[d.roll(words.len())])
                .collect::<Vec<_>>()
                .join(" ")
        };
        let (a, v, b) = (some(d), some(d).replace("-->", "to"), some(d));
        let same = d.roll(3);
        out.push_str(&match d.roll(5) {
            0 => format!("{a} <!--[kept t/v{same} {{:n {i}}}]-->{v}{CLOSES} {b}\n\n"),
            1 => format!("{a} <!--[kept t/v{same}]-->{v}{CLOSES}, <!--[kept t/w]-->{v}{CLOSES} {b}\n\n"),
            2 => format!("<!--[kept t/b{same}]-->\n{v}\n\n{v}\n{CLOSES}\n\n"),
            3 => format!("| N | V |\n| - | - |\n| a | {i} |\n| b | 2 |\n\n<!--[kept t/c{same} :column \"V\"]-->\n\n"),
            _ => format!("{a}\n{b}\n\n"),
        });
    }
    out
}

/// Whatever is taken from the markers, and only from them, the document is
/// either as it was again or has nothing offered that isn't sure: no word
/// changes, and no other value does.
#[test]
fn any_damage_to_markers_alone_is_undone_or_left() {
    let mut d = Dice(0x5EED_1234_5678_9ABC);
    let (mut whole, mut part, mut lost, mut tried) = (0, 0, 0, 0);
    for n in 0..4000 {
        let doc = document(&mut d);
        if read_doc(&doc).places.is_empty() || !read_doc(&doc).problems.is_empty() {
            continue;
        }
        let mut spots: Vec<(usize, usize)> = Vec::new();
        for (i, _) in doc.match_indices("<!--[kept") {
            spots.push((i, i + doc[i..].find("-->").unwrap() + 3));
        }
        let mut text = doc.clone();
        let hits = 1 + d.roll(2);
        for _ in 0..hits {
            if spots.is_empty() {
                break;
            }
            let (a, b) = spots.swap_remove(d.roll(spots.len()));
            spots.retain(|s| s.1 <= a);
            let (from, to) = match d.roll(3) {
                0 => (a, b),
                1 => (a, a + 1 + d.roll(b - a)),
                _ => (a + d.roll(b - a), b),
            };
            text.replace_range(from..to, "");
        }
        tried += 1;
        let (found, out) = all(&text, &[&doc]);
        let bare = |t: &str| t.chars().filter(|c| !c.is_whitespace()).collect::<String>();
        let places = |t: &str| {
            let one = |p: &workspace_actions::place::Place| (p.action.clone(), print(&p.value));
            read_doc(t).places.iter().map(one).collect::<Vec<_>>()
        };
        if out == doc {
            whole += 1;
        } else if places(&out) == places(&doc) {
            part += 1;
        } else {
            lost += 1;
        }
        // Whatever it did, nothing written went: what the document says besides its markers is all there, in order.
        let mut says = bare(&doc);
        for m in doc
            .match_indices("<!--[kept")
            .map(|(i, _)| &doc[i..i + doc[i..].find("-->").unwrap() + 3])
        {
            says = says.replace(&bare(m), "");
        }
        let after = bare(&out);
        let mut left = after.chars();
        assert!(
            says.chars().all(|c| left.any(|x| x == c)),
            "{n}: {found:#?}\n{text}\n---\n{out}"
        );
        assert_eq!(
            repairs(&out, &[&doc]).len(),
            0,
            "{n}: repairing it settles it\n{text}\n---\n{out}"
        );
    }
    let said = format!("{tried} tried, {whole} as they were, {part} but for a mark, {lost} not");
    // One letter left of a marker could be anyone's, and stays.
    assert!(whole * 100 >= tried * 94 && lost * 100 <= tried, "{said}");
}

#[test]
fn a_long_document_with_a_long_history_is_quick() {
    let mut doc = String::new();
    for i in 0..6000 {
        doc.push_str(&format!(
            "Line {i} says something of its own, as long as most.\n\n"
        ));
        if i % 60 == 0 {
            doc.push_str(&format!(
                "It’s <!--[kept t/v{i}]-->{i} of them{CLOSES} so far.\n\n"
            ));
        }
    }
    let bare = doc
        .replace(CLOSES, "")
        .lines()
        .map(|l| match l.find("<!--") {
            Some(i) => format!("{}{}\n", &l[..i], &l[l.find("-->").unwrap() + 3..]),
            None => format!("{l}\n"),
        })
        .collect::<String>();
    let versions: Vec<String> = (0..20)
        .map(|i| bare.replacen("Line 9 ", &format!("Line {i} of 9 "), 1))
        .chain([doc.clone()])
        .collect();
    let earlier: Vec<&str> = versions.iter().map(String::as_str).collect();
    let started = std::time::Instant::now();
    let (found, out) = all(&bare, &earlier);
    println!(
        "{} bytes, {} versions, {} repairs, {:?}",
        doc.len(),
        earlier.len(),
        found.len(),
        started.elapsed()
    );
    assert_eq!((found.len(), out == doc), (100, true));
}
