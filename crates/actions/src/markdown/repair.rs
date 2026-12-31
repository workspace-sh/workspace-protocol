//! Putting back what a marker lost (`docs/actions/interactive.md`, Repairing a
//! document). Another app, or an edit in source, can take part of a value's
//! markers away, or all of them and leave its text. An earlier version of the
//! document says what was there: the two are laid side by side, and only the
//! missing marker goes back, where it was. Nothing a person wrote is changed
//! or taken away, and where that can't be made sure of there's no repair.

use std::collections::HashMap;
use std::ops::Range;

use super::{classify, scan, Comment, Head, Kind, Marked, CLOSE};

/// One thing that can be put back.
#[derive(Debug, Clone, PartialEq)]
pub struct Repair {
    /// Which it is, among this text's: what `repair` is asked for by.
    pub key: String,
    /// Part of its marker is still there. If not, its text is but no marker,
    /// which a person may have meant.
    pub half: bool,
    /// The actions whose values it puts back: more than one where one marker's damage took in the next.
    pub actions: Vec<String>,
    /// The first one's text, as it will be read again.
    pub value: String,
    /// The lines it's on, as they are and as they'd be.
    pub was: String,
    pub now: String,
    edits: Vec<(Range<usize>, String)>,
}

/// What can be put back in `text`, in order, from its `earlier` versions, the
/// newest first.
pub fn repairs(text: &str, earlier: &[&str]) -> Vec<Repair> {
    let mut out = pass(text, earlier);
    // What can only be told once those are made is part of them.
    for _ in 0..MOST_PASSES {
        let edits: Vec<_> = out.iter().flat_map(|r| r.edits.clone()).collect();
        let next = if out.is_empty() {
            Vec::new()
        } else {
            pass(&apply(text, &edits), earlier)
        };
        if next.is_empty() {
            break;
        }
        let now = Now::read(text);
        for n in next.into_iter().rev() {
            out = with(&now, out, n);
        }
    }
    out
}

/// How many times what was put right is looked at again.
const MOST_PASSES: usize = 8;

/// `known` with `next`, a repair of the text they make, as part of the one of them it's nearest.
fn with(now: &Now, mut known: Vec<Repair>, next: Repair) -> Vec<Repair> {
    let mut made: Vec<(usize, Range<usize>, String)> = Vec::new();
    for (i, r) in known.iter().enumerate() {
        made.extend(r.edits.iter().map(|e| (i, e.0.clone(), e.1.clone())));
    }
    let mut whose = None;
    for (at, with) in next.edits.iter().rev() {
        // Where it is in the text as it was: each edit before it moved it by what it added.
        let (mut moved, mut k, mut place) = (0isize, 0, None);
        for (n, (_, was, put)) in made.iter().enumerate() {
            let from = (was.start as isize + moved) as usize;
            if from <= at.end && at.start <= from + put.len() {
                place = Some((n, from));
                break;
            }
            if at.start < from {
                break;
            }
            moved += put.len() as isize - was.len() as isize;
            k = n + 1;
        }
        let back = |i: usize| (i as isize - moved) as usize;
        match place {
            // In or beside what an edit put there: it's that edit's.
            Some((n, from)) if from <= at.start && at.end <= from + made[n].2.len() => {
                made[n]
                    .2
                    .replace_range(at.start - from..at.end - from, with);
                whose = Some(made[n].0);
            }
            Some(_) => return known,
            None => {
                let near = whose.unwrap_or_else(|| made[k.min(made.len()).saturating_sub(1)].0);
                made.insert(k, (near, back(at.start)..back(at.end), with.clone()));
                whose = Some(near);
            }
        }
    }
    let Some(i) = whose else {
        return known;
    };
    let one = &known[i];
    let edits = made
        .into_iter()
        .filter(|e| e.0 == i)
        .map(|e| (e.1, e.2))
        .collect();
    let half = one.half || next.half;
    let actions = one.actions.iter().chain(&next.actions).cloned().collect();
    known[i] = Repair::new(now, edits, half, actions, one.value.clone());
    known
}

/// One look: each that can be put back by itself.
fn pass(text: &str, earlier: &[&str]) -> Vec<Repair> {
    let now = Now::read(text);
    let mut out: Vec<Repair> = Vec::new();
    for was in earlier {
        if *was == text || !was.contains("<!--[kept") {
            continue;
        }
        let marked = scan(was).1;
        if !missing_any(&marked, &now.marked) && now.loose.is_empty() {
            continue;
        }
        let look = |was: &str, marked: &[Marked]| -> Vec<Option<Repair>> {
            let map = Map::new(was, text);
            let one = |m| put_back(was, marked, &now, &map, m);
            places(marked).map(one).collect()
        };
        let mut found = look(was, &marked);
        if let Some(was) = timed(was, text) {
            // Whichever leaves less of a broken marker behind.
            for (r, t) in found.iter_mut().zip(look(&was, &scan(&was).1)) {
                let less = |t: &Repair| r.as_ref().is_none_or(|r| t.adds() < r.adds());
                if t.as_ref().is_some_and(less) {
                    *r = t;
                }
            }
        }
        let found = found.into_iter().flatten().collect();
        out.extend(sure(&now, &out, found));
    }
    // An opening marker with nothing after it holds an empty value: that needs no earlier version.
    for (at, head) in &now.open {
        let line = text[at.end..].find('\n').map_or(text.len(), |n| at.end + n);
        let next = text[line..].trim_start_matches('\n');
        let alone = text[at.end..line].trim().is_empty()
            && (next.is_empty() || text[line..].starts_with("\n\n"));
        if alone {
            let edits = vec![(at.end..at.end, CLOSE.to_string())];
            let found = Repair::new(&now, edits, true, vec![head.clone()], String::new());
            out.extend(sure(&now, &out, vec![found]));
        }
    }
    out.sort_by_key(|r| span(&r.edits).start);
    out
}

/// `text` with the repairs named by `keys` made: those of `repairs` with the same `earlier`.
pub fn repair(text: &str, earlier: &[&str], keys: &[&str]) -> String {
    let mut edits: Vec<(Range<usize>, String)> = repairs(text, earlier)
        .into_iter()
        .filter(|r| keys.contains(&r.key.as_str()))
        .flat_map(|r| r.edits)
        .collect();
    edits.sort_by_key(|e| (e.0.start, e.0.end));
    apply(text, &edits)
}

/// Stands for the time in a marker of an earlier version whose action hadn't
/// run. It's never in a repair.
const NO_TIME: &str = " :at #inst \"0000-00-00T00:00:00Z\"";

/// `was` with a time in each marker that has none, if `now` may have some: what's
/// left of one that's broken is then known for a time.
fn timed(was: &str, now: &str) -> Option<String> {
    let ran = [":at", "#inst", "Z\"", "\"]--", "\" :check"];
    if !ran.iter().any(|s| now.contains(s)) {
        return None;
    }
    let mut out = String::with_capacity(was.len() + 256);
    let mut i = 0;
    for (from, _) in was.match_indices("<!--[kept") {
        let Some(to) = was[from..].find("-->").map(|n| from + n + 3) else {
            break;
        };
        let comment = &was[from..to];
        if from < i || marker(comment).is_none() || comment.contains(" :at ") {
            continue;
        }
        let end = comment.rfind(" :check ").or_else(|| comment.rfind(']'));
        let end = from + end.unwrap_or(comment.len());
        out.push_str(&was[i..end]);
        out.push_str(NO_TIME);
        i = end;
    }
    out.push_str(&was[i..]);
    (out != was).then_some(out)
}

fn apply(text: &str, edits: &[(Range<usize>, String)]) -> String {
    let mut out = String::with_capacity(text.len() + 256);
    let mut i = 0;
    for (at, with) in edits {
        out.push_str(&text[i..at.start]);
        out.push_str(with);
        i = at.end;
    }
    out + &text[i..]
}

fn span(edits: &[(Range<usize>, String)]) -> Range<usize> {
    let from = edits.iter().map(|e| e.0.start).min().unwrap_or(0);
    let to = edits.iter().map(|e| e.0.end).max().unwrap_or(0);
    from..to
}

/// The document as it is: its whole places, and the comments of any that aren't.
struct Now<'a> {
    text: &'a str,
    marked: Vec<Marked>,
    /// Opening markers with no closing one, and the action of each.
    open: Vec<(Range<usize>, String)>,
    /// Where text says part of a marker outside every whole place.
    loose: Vec<usize>,
}

impl<'a> Now<'a> {
    fn read(text: &'a str) -> Now<'a> {
        let (doc, mut marked) = scan(text);
        // One with a marker in its text has lost its own end, and runs to another's.
        marked.retain(|m| match m.kind {
            Kind::Pair(from) => {
                let end = text[..m.end].rfind("<!--").unwrap_or(m.end);
                !text[from..end.max(from)].contains("<!--")
            }
            _ => true,
        });
        let whole = |i: usize| marked.iter().any(|m| m.start <= i && i < m.end);
        let mut loose: Vec<usize> = Vec::new();
        for sign in ["[kept", "kept/end"] {
            loose.extend(
                text.match_indices(sign)
                    .map(|(i, _)| i)
                    .filter(|i| !whole(*i)),
            );
        }
        let mut open = Vec::new();
        for p in &doc.problems {
            let Some(marker) = p.marker.as_deref().filter(|m| !m.contains(" :column ")) else {
                continue;
            };
            let at = text
                .match_indices(marker)
                .map(|(i, _)| i)
                .find(|i| !whole(*i));
            open.extend(at.map(|i| (i..i + marker.len(), p.about.clone())));
        }
        Now {
            text,
            marked,
            open,
            loose,
        }
    }

    /// Whether `at` is in, or touches the text of, a place that's whole:
    /// not one made of two others' halves, going by where they were.
    fn whole(&self, at: &Range<usize>, map: &Map, were: &[Marked]) -> bool {
        let its = |i: usize| {
            let i = map.back(i)?;
            were.iter().position(|m| m.start <= i && i < m.end)
        };
        self.marked.iter().any(|m| {
            let halves = matches!(m.kind, Kind::Pair(_))
                && matches!((its(m.start), its(m.end - 1)), (Some(a), Some(b)) if a != b);
            !halves && at.start < m.end && m.start < at.end
        })
    }
}

/// Each place once: a column's marker has a place for each of its cells.
fn places(marked: &[Marked]) -> impl Iterator<Item = &Marked> {
    let first = |(i, m): (usize, &Marked)| i == 0 || marked[i - 1].start != m.start;
    let keep: Vec<bool> = marked.iter().enumerate().map(first).collect();
    marked.iter().zip(keep).filter(|(_, k)| *k).map(|(m, _)| m)
}

/// Whether `was` has a place that `now` has fewer of.
fn missing_any(was: &[Marked], now: &[Marked]) -> bool {
    let mut count: HashMap<String, i64> = HashMap::new();
    for m in places(now) {
        *count.entry(m.head.write("kept", None, None)).or_default() += 1;
    }
    places(was).any(|m| {
        let n = count.entry(m.head.write("kept", None, None)).or_default();
        *n -= 1;
        *n < 0
    })
}

/// A comment of a place, in the earlier version.
struct Part {
    /// The comment; or its whole line and the line's end, when it's alone on it.
    at: Range<usize>,
    /// It goes before what it's next to, as an opening marker does.
    before: bool,
    line: bool,
}

fn part(was: &str, at: Range<usize>, before: bool) -> Part {
    let start = was[..at.start].rfind('\n').map_or(0, |n| n + 1);
    let end = was[at.end..]
        .find('\n')
        .map_or(was.len(), |n| at.end + n + 1);
    let alone = was[start..at.start].trim().is_empty() && was[at.end..end].trim().is_empty();
    match alone {
        true => Part {
            at: start..end,
            before,
            line: true,
        },
        false => Part {
            at,
            before,
            line: false,
        },
    }
}

/// How `m`, a place of the earlier version `was`, goes back into the document, if any of it is missing there.
fn put_back(was: &str, were: &[Marked], now: &Now, map: &Map, m: &Marked) -> Option<Repair> {
    let closing = was[..m.end].rfind("<!--")?;
    let (parts, value) = match m.kind {
        Kind::Pair(from) => (
            vec![
                part(was, m.start..from, true),
                part(was, closing..m.end, false),
            ],
            from..closing,
        ),
        Kind::LineStart => (vec![part(was, closing..m.end, false)], m.start..closing),
        // What a column's marker is under: the table's last line.
        Kind::Cell(..) => {
            let end = was[..m.start].trim_end().len();
            let from = was[..end].rfind('\n').map_or(0, |n| n + 1);
            (vec![part(was, m.start..m.end, false)], from..end)
        }
    };
    let mut edits: Vec<(Range<usize>, String)> = Vec::new();
    let mut kept = 0;
    for p in &parts {
        let comment = p.at.start + was[p.at.clone()].find("<!--")?;
        let comment = comment..comment + was[comment..].find("-->")? + 3;
        let left = map.over(&comment);
        // Its action ran again, or it was given other inputs: it's whole, and stays as it is.
        if left
            .as_ref()
            .is_some_and(|l| is_there(now.text, l, &was[comment.clone()]))
        {
            kept += 1;
            continue;
        }
        // What's left of it, if it's enough to be of a marker and not of the words around it.
        let left = left.map(|l| rest_of(was, now.text, map, &comment, l));
        let left = left.filter(|l| {
            let (says, said) = (&now.text[l.clone()], &was[comment.clone()]);
            let end = said.starts_with(says) || said.ends_with(says);
            let sign = ["<!--", "-->", "kept"].iter().any(|s| says.contains(s));
            sign || (end && says.len() > 1 && !says.contains(char::is_alphanumeric))
        });
        if let Some(left) = left {
            kept += 1;
            let left = words_kept(was, now.text, &comment, left);
            if now.text[left.clone()] == was[comment.clone()] {
                continue;
            }
            if now.whole(&left, map, were) {
                return None;
            }
            edits.push((left, was[comment].to_string()));
            continue;
        }
        edits.push(place(was, now.text, map, p)?);
    }
    if edits.is_empty() {
        return None;
    }
    for (_, with) in &mut edits {
        *with = with.replace(NO_TIME, "");
    }
    // Its text is where it was and as it was. With part of its marker still there, it may have been typed in.
    let text = value.start + (was[value.clone()].len() - was[value.clone()].trim_start().len());
    let text = text..text + was[value.clone()].trim().len();
    let there = map.exact(&text);
    if kept == 0 && (text.is_empty() || there.is_none()) {
        return None;
    }
    let reach = match &there {
        Some(t) => t.start.min(span(&edits).start)..t.end.max(span(&edits).end),
        None => span(&edits),
    };
    if now.whole(&reach, map, were) {
        return None;
    }
    let value = there.map_or_else(String::new, |t| now.text[t].trim().to_string());
    Some(Repair::new(
        now,
        edits,
        kept > 0,
        vec![m.head.id.clone()],
        value,
    ))
}

/// Whether what `at` is in or runs into is a whole marker for the same action, of the same kind, as `comment`.
fn is_there(now: &str, at: &Range<usize>, comment: &str) -> bool {
    let Some(from) = now[..at.end].rfind("<!--") else {
        return false;
    };
    let to = now[from..].find("-->").map(|n| from + n + 3);
    to.is_some_and(|to| {
        let its = marker(&now[from..to]);
        at.start < to && its.is_some() && its == marker(comment)
    })
}

/// What's written in a marker each time its action runs, in `comment`: its time, and its check.
fn rewritten(comment: &str) -> [Range<usize>; 2] {
    let part = |name: &str, ends: fn(char) -> bool| {
        let from = comment
            .rfind(name)
            .map_or(comment.len(), |i| i + name.len());
        let to = comment[from..]
            .find(ends)
            .map_or(comment.len(), |n| from + n);
        from..to
    };
    [
        part(" :at #inst \"", |c| c == '"'),
        part(" :check ", |c| !c.is_ascii_lowercase()),
    ]
}

/// `left`, what's left of `comment` by whole words, with the part of a word that's left at either end.
fn rest_of(
    was: &str,
    now: &str,
    map: &Map,
    comment: &Range<usize>,
    left: Range<usize>,
) -> Range<usize> {
    let anew = rewritten(&was[comment.clone()]);
    // The same letter; or another time's or check's, where one is written.
    let alike = |i: usize, x: char, y: char| {
        let other = (x.is_ascii_digit() && y.is_ascii_digit())
            || (x.is_ascii_lowercase() && y.is_ascii_lowercase());
        let i = i.checked_sub(comment.start);
        x == y || (other && i.is_some_and(|i| anew.iter().any(|r| r.contains(&i))))
    };
    // How far `now` from `j` on, or back from it, is as `was` is from or before `i`.
    let on = |i: usize, i_end: usize, j: &str| -> usize {
        let a = was[i..i_end].char_indices().map(|(n, x)| (i + n, x));
        a.zip(j.chars())
            .take_while(|((i, x), y)| alike(*i, *x, *y))
            .map(|(_, y)| y.len_utf8())
            .sum()
    };
    let back = |i_start: usize, i: usize, j: &str| -> usize {
        let a = was[i_start..i].char_indices().rev();
        a.zip(j.chars().rev())
            .take_while(|((n, x), y)| alike(i_start + n, *x, *y))
            .map(|(_, y)| y.len_utf8())
            .sum()
    };
    let (Some(from), Some(to)) = (map.back(left.start), map.back(left.end - 1)) else {
        return left;
    };
    let before = back(comment.start.min(from), from, &now[..left.start]);
    let after = on(to + 1, comment.end.max(to + 1), &now[left.end..]);
    let mut left = left.start - before..left.end + after;
    // With one end of it whole, all that's right against that end and reads as it did.
    if to + 1 + after == comment.end {
        let whole = back(comment.start, comment.end, &now[..left.end]);
        left.start = left.start.min(left.end - whole);
    }
    if from - before == comment.start {
        let whole = on(comment.start, comment.end, &now[left.start..]);
        left.end = left.end.max(left.start + whole);
    }
    // Only what's its own, letter for letter: words can be right against it, or in it.
    let says = &now[left.clone()];
    let start = on(comment.start, comment.end, says);
    let end = back(comment.start, comment.end, says);
    let inside = was[comment.clone()].contains(says)
        || on(from - before, comment.end.max(from - before), says) == says.len();
    if inside || start + end >= says.len() {
        left
    } else if start >= end {
        left.start..left.start + start
    } else {
        left.end - end..left.end
    }
}

/// The most letters either side of a marker looked at for whose they are.
const BESIDE: usize = 16;

/// `left` without what's the words' beside it: "the" before what's left of
/// "end" isn't "th". It's theirs when the words then read as they did.
fn words_kept(was: &str, now: &str, comment: &Range<usize>, left: Range<usize>) -> Range<usize> {
    let same = |a: &mut dyn Iterator<Item = (char, char)>| -> usize {
        a.take_while(|(x, y)| x == y)
            .take(BESIDE * 2)
            .map(|(x, _)| x.len_utf8())
            .sum()
    };
    let before = |i: usize| {
        same(
            &mut was[..comment.start]
                .chars()
                .rev()
                .zip(now[..i].chars().rev()),
        )
    };
    let after = |i: usize| same(&mut was[comment.end..].chars().zip(now[i..].chars()));
    let inside = || (left.start..=left.end).filter(|i| now.is_char_boundary(*i));
    let best = |a: usize, reads: &dyn Fn(usize) -> usize, i: usize| {
        let n = i.abs_diff(a);
        n <= BESIDE && reads(i) > n && reads(i) > reads(a)
    };
    let from = inside().filter(|i| *i > left.start && best(left.start, &before, *i));
    let from = from.max_by_key(|i| before(*i)).unwrap_or(left.start);
    let to = inside().filter(|i| *i < left.end && best(left.end, &after, *i));
    let to = to.max_by_key(|i| after(*i)).unwrap_or(left.end);
    from..to.max(from)
}

/// Where a comment with nothing left of it goes, and what goes there.
fn place(was: &str, now: &str, map: &Map, p: &Part) -> Option<(Range<usize>, String)> {
    let words = &was[p.at.clone()];
    let (next, last) = (map.at(p.at.end), map.before(p.at.start));
    let i = match p.before {
        true => next.or(last),
        false => last.or(next),
    };
    if !p.line {
        // Text was typed where it was: a value has all of it, to the nearest words that are as they were.
        let i = i.or_else(|| match p.before {
            true => map.last_before(p.at.start),
            false => map.first_after(p.at.end),
        })?;
        return Some((i..i, words.to_string()));
    }
    // A line of its own goes between two lines.
    let start = |i: usize| i == 0 || now[..i].ends_with('\n');
    let i = [next, last].into_iter().flatten().find(|i| start(*i));
    match i {
        Some(i) => {
            // As many lines below what's above it as there were, and its own line's end if that went too.
            let breaks = |s: &str| s.len() - s.trim_end_matches('\n').len();
            let after = |s: &str| s.len() - s.trim_start_matches('\n').len();
            let above = breaks(&was[..p.at.start]);
            let (from, to) = (i - breaks(&now[..i]), i + after(&now[i..]));
            let own = usize::from(words.ends_with('\n'));
            let i = (from + above).clamp(from.max(1).min(i), to);
            let i = if start(i) { i } else { to };
            let words = words.trim_end_matches('\n');
            let end = to - from < above + own + after(&was[p.at.end..]);
            Some((i..i, format!("{words}{}", if end { "\n" } else { "" })))
        }
        // The last line, with no end of its own.
        None if p.at.start > 0 => {
            let i = map.before(p.at.start - 1).filter(|i| *i == now.len())?;
            Some((i..i, format!("\n{}", words.trim_end_matches('\n'))))
        }
        None => None,
    }
}

/// Those of `found` that do what they say and touch none of `known`. A
/// marker that lost its end takes in the next one, which can't be put right
/// before it is: those are one repair.
fn sure(now: &Now, known: &[Repair], found: Vec<Repair>) -> Vec<Repair> {
    let mut out: Vec<Repair> = Vec::new();
    let mut waiting: Option<Repair> = None;
    for r in found {
        let near = |o: &Repair| {
            let (a, b) = (span(&o.edits), span(&r.edits));
            a.start <= b.end && b.start <= a.end
        };
        if known.iter().chain(&out).any(near) {
            continue;
        }
        if r.works(now) {
            out.push(r);
            continue;
        }
        let with = |o: &Repair| Some(o.joined(now, &r)).filter(|j| j.works(now));
        if let Some(j) = out.last().and_then(with) {
            out.pop();
            out.push(j);
        } else if let Some(j) = waiting.as_ref().and_then(with) {
            waiting = None;
            out.push(j);
        } else {
            waiting = Some(match waiting.take() {
                Some(w) => w.joined(now, &r),
                None => r,
            });
        }
    }
    out
}

impl Repair {
    fn new(
        now: &Now,
        mut edits: Vec<(Range<usize>, String)>,
        half: bool,
        actions: Vec<String>,
        value: String,
    ) -> Repair {
        edits.sort_by_key(|e| (e.0.start, e.0.end));
        let at = span(&edits);
        let from = now.text[..at.start].rfind('\n').map_or(0, |n| n + 1);
        let to = now.text[at.end..]
            .find('\n')
            .map_or(now.text.len(), |n| at.end + n);
        let after = match apart(&edits) {
            true => apply(now.text, &edits),
            false => now.text.to_string(),
        };
        let grown = after.len() + to - now.text.len();
        Repair {
            key: format!("{}:{}", if half { "half" } else { "gone" }, at.start),
            half,
            actions,
            value,
            was: now.text[from..to].to_string(),
            now: after[from..grown].trim_end_matches('\n').to_string(),
            edits,
        }
    }

    /// How much longer it makes the text.
    fn adds(&self) -> isize {
        let one = |e: &(Range<usize>, String)| e.1.len() as isize - e.0.len() as isize;
        self.edits.iter().map(one).sum()
    }

    /// The two as one, by the name of the first.
    fn joined(&self, now: &Now, next: &Repair) -> Repair {
        let edits = self.edits.iter().chain(&next.edits).cloned().collect();
        let half = self.half || next.half;
        let actions = self.actions.iter().chain(&next.actions).cloned().collect();
        Repair::new(now, edits, half, actions, self.value.clone())
    }

    /// Whether making it gives the document its place, and takes none away.
    /// By what each says: one that lost its end can have taken in the next
    /// one, and lets go of it here.
    fn works(&self, now: &Now) -> bool {
        if !apart(&self.edits) {
            return false;
        }
        let says = |marked: &[Marked]| -> Vec<String> {
            let one = |m: &Marked| m.head.write("kept", None, None);
            places(marked).map(one).collect()
        };
        let mut has = says(&scan(&apply(now.text, &self.edits)).1);
        let all = has.clone();
        for p in says(&now.marked) {
            match has.iter().position(|q| *q == p) {
                Some(i) => has.remove(i),
                None => return false,
            };
        }
        let there = |a: &String| all.iter().any(|h| h.starts_with(&format!("<!--[kept {a}")));
        !has.is_empty() && self.actions.iter().all(there)
    }
}

/// Whether none of these edits, in order, is in another.
fn apart(edits: &[(Range<usize>, String)]) -> bool {
    edits.windows(2).all(|w| w[0].0.end <= w[1].0.start)
}

/// The action a whole marker is for, and whether it opens a value: not one that only ends it.
fn marker(comment: &str) -> Option<(bool, String)> {
    let body = comment.strip_prefix("<!--")?.strip_suffix("-->")?;
    let (opens, inner) = match classify(body) {
        Comment::Open(inner) => (true, inner),
        Comment::LineStart(inner) => (false, inner),
        _ => return None,
    };
    (!body.contains("<!--")).then_some((opens, Head::read(inner).ok()?.id))
}

/// Where each word of `at` starts, and where the last ends: letters and
/// digits together, anything else by itself. With `whole`, a whole marker too.
fn split(s: &str, at: &Range<usize>, whole: bool) -> Vec<usize> {
    let mut out = vec![at.start];
    let mut last = false;
    let mut i = at.start;
    while let Some(c) = s[i..at.end].chars().next() {
        let comment = (whole && s[i..at.end].starts_with("<!--"))
            .then(|| s[i..at.end].find("-->").map(|n| n + 3))
            .flatten()
            .filter(|n| s[i..i + n] == *CLOSE || marker(&s[i..i + n]).is_some());
        let word = c.is_alphanumeric();
        if i > at.start && !(word && last) {
            out.push(i);
        }
        last = word;
        i += comment.unwrap_or(c.len_utf8());
    }
    if at.end > at.start {
        out.push(at.end);
    }
    out
}

/// Which bytes of one text are which of another's.
struct Map {
    /// Runs that are the same in both, in order: where each starts, and how long it is.
    same: Vec<(usize, usize, usize)>,
}

impl Map {
    fn new(a: &str, b: &str) -> Map {
        let lines = |s: &str| -> Vec<usize> {
            let mut at = vec![0];
            at.extend(
                s.match_indices('\n')
                    .map(|(i, _)| i + 1)
                    .filter(|i| *i < s.len()),
            );
            at.push(s.len());
            at
        };
        let mut map = Map { same: Vec::new() };
        let (la, lb) = (lines(a), lines(b));
        let line = |i: usize| &a[la[i]..la[i + 1]];
        let same = |i: usize, j: usize| line(i) == &b[lb[j]..lb[j + 1]];
        // Between the ends, lines are lined up by those with words: an empty one is like any other.
        let worded = |i: usize, j: usize| same(i, j) && line(i).contains(char::is_alphanumeric);
        let runs = common(la.len() - 1, lb.len() - 1, same, worded).unwrap_or_default();
        let (mut i, mut j) = (0, 0);
        for (x, y, n) in runs.into_iter().chain([(la.len() - 1, lb.len() - 1, 0)]) {
            let all = map.words(a, b, la[i]..la[x], lb[j]..lb[y]);
            if !all && x - i == y - j {
                // Too much of it changed. As many lines each side: each is taken for the one beside it.
                for k in 0..x - i {
                    map.words(a, b, la[i + k]..la[i + k + 1], lb[j + k]..lb[j + k + 1]);
                }
            }
            map.add(la[x], lb[y], la[x + n] - la[x]);
            (i, j) = (x + n, y + n);
        }
        map
    }

    /// Line up a part of each, word by word. False when too much of it changed to.
    ///
    /// A whole marker is one word, the same as another for the same action:
    /// what one says isn't what's written beside it. What's left of a broken
    /// one is then looked for between what's the same.
    fn words(&mut self, a: &str, b: &str, x: Range<usize>, y: Range<usize>) -> bool {
        let (wa, wb) = (split(a, &x, true), split(b, &y, true));
        let same = |i: usize, j: usize| {
            let (a, b) = (&a[wa[i]..wa[i + 1]], &b[wb[j]..wb[j + 1]]);
            a == b || marker(a).is_some_and(|m| marker(b) == Some(m))
        };
        let Some(runs) = common(wa.len() - 1, wb.len() - 1, same, same) else {
            return false;
        };
        let (mut i, mut j) = (x.start, y.start);
        for (p, q, n) in runs {
            for k in 0..n {
                let (at, to) = (wa[p + k]..wa[p + k + 1], wb[q + k]..wb[q + k + 1]);
                self.letters(a, b, i..at.start, j..to.start);
                (i, j) = (at.end, to.end);
                if a[at.clone()] == b[to.clone()] {
                    self.add(at.start, to.start, at.len());
                } else {
                    self.letters(a, b, at, to);
                }
            }
        }
        self.letters(a, b, i..x.end, j..y.end);
        true
    }

    /// The same, with a marker as the words it's made of.
    fn letters(&mut self, a: &str, b: &str, x: Range<usize>, y: Range<usize>) {
        if x.is_empty() || y.is_empty() {
            return;
        }
        let (wa, wb) = (split(a, &x, false), split(b, &y, false));
        let same = |i: usize, j: usize| a[wa[i]..wa[i + 1]] == b[wb[j]..wb[j + 1]];
        for (i, j, n) in common(wa.len() - 1, wb.len() - 1, same, same).unwrap_or_default() {
            self.add(wa[i], wb[j], wa[i + n] - wa[i]);
        }
    }

    fn add(&mut self, a: usize, b: usize, n: usize) {
        match self.same.last_mut() {
            _ if n == 0 => {}
            Some(l) if l.0 + l.2 == a && l.1 + l.2 == b => l.2 += n,
            _ => self.same.push((a, b, n)),
        }
    }

    /// Where the byte at `i` is now.
    fn at(&self, i: usize) -> Option<usize> {
        let r = self.same.iter().find(|r| r.0 <= i && i < r.0 + r.2)?;
        Some(r.1 + i - r.0)
    }

    /// Where the byte at `j` now was.
    fn back(&self, j: usize) -> Option<usize> {
        let r = self.same.iter().find(|r| r.1 <= j && j < r.1 + r.2)?;
        Some(r.0 + j - r.1)
    }

    /// Where the byte before `i` ends now.
    fn before(&self, i: usize) -> Option<usize> {
        match i {
            0 => Some(0),
            _ => self.at(i - 1).map(|j| j + 1),
        }
    }

    /// Where the nearest text before `i` that's still there ends.
    fn last_before(&self, i: usize) -> Option<usize> {
        let r = self.same.iter().rev().find(|r| r.0 < i)?;
        Some(r.1 + r.2.min(i - r.0))
    }

    /// Where the nearest text from `i` that's still there starts.
    fn first_after(&self, i: usize) -> Option<usize> {
        let r = self.same.iter().find(|r| r.0 + r.2 > i)?;
        Some(r.1 + i.saturating_sub(r.0))
    }

    /// From the first to the last of what's left of `at`.
    fn over(&self, at: &Range<usize>) -> Option<Range<usize>> {
        let (from, to) = (self.first_after(at.start)?, self.last_before(at.end)?);
        (from < to).then_some(from..to)
    }

    /// Where `at` is, when it's all there and as it was.
    fn exact(&self, at: &Range<usize>) -> Option<Range<usize>> {
        let r = self
            .same
            .iter()
            .find(|r| r.0 <= at.start && at.end <= r.0 + r.2)?;
        Some(r.1 + at.start - r.0..r.1 + at.end - r.0)
    }
}

/// The most changes looked through to line two texts up.
const MOST_CHANGES: usize = 1500;

/// Runs of two lists, each where it starts and how long it is.
type Runs = Vec<(usize, usize, usize)>;

/// The longest runs two lists have in common, in order (Myers, 1986): their
/// starts and ends by `same`, and what's between by `anchor`. None when there
/// are too many changes.
fn common(
    n: usize,
    m: usize,
    same: impl Fn(usize, usize) -> bool,
    anchor: impl Fn(usize, usize) -> bool,
) -> Option<Runs> {
    let head = (0..n.min(m)).take_while(|i| same(*i, *i)).count();
    let rest = n.min(m) - head;
    let tail = (0..rest).take_while(|i| same(n - 1 - i, m - 1 - i)).count();
    let (w, h) = (n - head - tail, m - head - tail);
    let between = middle(w, h, |i, j| anchor(head + i, head + j))?;
    let mut out = vec![(0, 0, head)];
    out.extend(between.iter().map(|r| (head + r.0, head + r.1, r.2)));
    out.push((n - tail, m - tail, tail));
    out.retain(|r| r.2 > 0);
    Some(out)
}

fn middle(n: usize, m: usize, same: impl Fn(usize, usize) -> bool) -> Option<Runs> {
    if n == 0 || m == 0 {
        return Some(Vec::new());
    }
    let most = (n + m).min(MOST_CHANGES);
    let mid = most as isize + 1;
    let mut reach = vec![0u32; 2 * most + 3];
    let mut steps: Vec<Vec<u32>> = Vec::new();
    let mut found = false;
    'search: for d in 0..=most as isize {
        steps.push(reach[(mid - d - 1) as usize..=(mid + d + 1) as usize].to_vec());
        for k in (-d..=d).step_by(2) {
            let i = (mid + k) as usize;
            let down = k == -d || (k != d && reach[i - 1] < reach[i + 1]);
            let mut x = if down { reach[i + 1] } else { reach[i - 1] + 1 } as usize;
            let mut y = (x as isize - k) as usize;
            while x < n && y < m && same(x, y) {
                (x, y) = (x + 1, y + 1);
            }
            reach[i] = x as u32;
            if x >= n && y >= m {
                found = true;
                break 'search;
            }
        }
    }
    if !found {
        return None;
    }
    let mut out: Runs = Vec::new();
    let (mut x, mut y) = (n as isize, m as isize);
    for (d, was) in steps.iter().enumerate().rev() {
        let d = d as isize;
        let k = x - y;
        let at = |k: isize| was[(k + d + 1) as usize] as isize;
        let down = k == -d || (k != d && at(k - 1) < at(k + 1));
        let from = if down { k + 1 } else { k - 1 };
        let (px, py) = (at(from), at(from) - from);
        let (sx, sy) = match d {
            0 => (0, 0),
            _ if down => (px, py + 1),
            _ => (px + 1, py),
        };
        if x > sx {
            out.push((sx as usize, sy as usize, (x - sx) as usize));
        }
        (x, y) = (px, py);
    }
    out.reverse();
    Some(out)
}
