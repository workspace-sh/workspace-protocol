//! A document is typed in while values are drawn in it (`{:show …}`), so the
//! editor's text holds what's never saved. This is the way back: the editor's
//! text with each drawn value's place as the document has it.
//!
//! What the edit changed is found by comparing the drawn text with the edited
//! one. A place outside it is put back by where it is. One the edit touched is
//! found in the edited text by its marker, and put back too: what was typed
//! inside a drawn value isn't saved, as the value isn't the document's to
//! edit. An edit that reaches into one and leaves only a scrap of its place
//! is refused, so nothing of it is ever saved.

use std::ops::Range;

use super::Files;
use super::{edits, scan, Kind};
use crate::place::Update;
use workspace_edn::print;

/// Whose a piece of the text is.
#[derive(Clone, PartialEq)]
enum Of {
    /// A value and its marker, by action and inputs; or a column's cell.
    Value {
        action: String,
        inputs: String,
        cell: bool,
    },
    /// The marker a column's cells share, by what it says besides its time.
    Column(String),
}

impl Of {
    fn is_cell(&self) -> bool {
        matches!(self, Of::Value { cell: true, .. })
    }

    /// The same action's, on whatever inputs: a cell's are its row's.
    fn akin(&self, other: &Of) -> bool {
        match (self, other) {
            (
                Of::Value { action, cell, .. },
                Of::Value {
                    action: a, cell: c, ..
                },
            ) => cell == c && action == a,
            _ => self == other,
        }
    }
}

struct Piece {
    of: Of,
    at: Range<usize>,
    /// Text was typed into it, or before it on its line: where its closing marker starts.
    typed: Option<usize>,
}

/// Every piece of `text` that applying a value writes, in order.
fn pieces(text: &str) -> Vec<Piece> {
    let mut out: Vec<Piece> = Vec::new();
    for m in scan(text).1 {
        let of = Of::Value {
            action: m.place.action.clone(),
            inputs: print(&m.place.inputs),
            cell: matches!(m.kind, Kind::Cell(..)),
        };
        let mut add = |of, at: Range<usize>, typed| {
            if !out.iter().any(|p| p.at == at) {
                out.push(Piece { of, at, typed });
            }
        };
        match m.kind {
            Kind::Cell(from, to) => {
                add(of, from..to, None);
                let says = Of::Column(m.head.write("kept", None, None));
                add(says, m.start..m.end, None);
            }
            Kind::LineStart if m.place.edited => {
                let marker = text[..m.end].rfind("<!--").unwrap_or(m.start);
                add(of, m.start..m.end, Some(marker));
            }
            _ => add(of, m.start..m.end, None),
        }
    }
    out.sort_by_key(|p| p.at.start);
    out
}

/// A place a value is drawn in: what it is in the drawn text, and what the document has there.
struct Drawn<'a> {
    of: Of,
    at: Range<usize>,
    stored: &'a str,
}

/// How many alignments of one edit are tried.
const MOST_WAYS: usize = 64;

/// What to save of `edited`: the text an editor holding `stored` with
/// `updates` drawn in it ended up with. None when the edit left a scrap of a
/// drawn value: nothing is saved, and the editor is drawn again.
pub fn unshown(
    stored: &str,
    files: Option<&Files>,
    updates: &[Update],
    edited: &str,
) -> Option<String> {
    let (mut changes, ..) = edits(stored, files, updates, true);
    changes.sort_by_key(|e| e.0);
    let known = pieces(stored);
    let mut drawn = String::with_capacity(stored.len());
    let mut places: Vec<Drawn> = Vec::new();
    let mut from = 0;
    for (start, end, with) in &changes {
        drawn.push_str(&stored[from..*start]);
        let at = drawn.len()..drawn.len() + with.len();
        drawn.push_str(with);
        from = *end;
        let of = known.iter().find(|p| p.at == (*start..*end))?.of.clone();
        places.push(Drawn {
            of,
            at,
            stored: &stored[*start..*end],
        });
    }
    drawn.push_str(&stored[from..]);
    if edited == drawn {
        return Some(stored.to_string());
    }
    let found = pieces(edited);
    let saved = ways(&drawn, edited, &places)
        .into_iter()
        .find_map(|(p, s)| put_back(&drawn, edited, &places, &found, p, s))?;
    // A value with either of its markers is one that was drawn, wherever it ended up.
    let leaked = places.iter().filter(|d| !d.of.is_cell()).any(|d| {
        let text = &drawn[d.at.clone()];
        let opened = text.find("-->").map_or(text, |i| &text[i + 3..]);
        let closed = text.rfind("<!--").map_or(text, |i| &text[..i]);
        let new = |part: &str| !part.is_empty() && saved.contains(part) && !stored.contains(part);
        text != d.stored && (new(opened) || new(closed))
    });
    (!leaked).then_some(saved)
}

/// How much of the two texts' starts and ends the edit left alone. Text that
/// repeats can be read more than one way: "aa" typed as "aaa" gained any of
/// its letters. Each way worth trying, the likeliest first.
fn ways(drawn: &str, edited: &str, places: &[Drawn]) -> Vec<(usize, usize)> {
    let same = |a: &mut dyn Iterator<Item = (char, char)>| -> usize {
        a.take_while(|(x, y)| x == y)
            .map(|(x, _)| x.len_utf8())
            .sum()
    };
    let prefix = same(&mut drawn.chars().zip(edited.chars()));
    let suffix = same(&mut drawn.chars().rev().zip(edited.chars().rev()));
    let short = drawn.len().min(edited.len());
    if prefix + suffix <= short {
        return vec![(prefix, suffix)];
    }
    let (least, longer) = (short - suffix, drawn.len() - short);
    let mut at = vec![prefix, least];
    for d in places {
        for edge in [d.at.start, d.at.end] {
            at.push(edge);
            at.push(edge.saturating_sub(longer));
        }
    }
    let mut out: Vec<(usize, usize)> = Vec::new();
    for p in at {
        let way = (p, short.saturating_sub(p));
        let whole = (least..=prefix).contains(&p)
            && drawn.is_char_boundary(p)
            && drawn.is_char_boundary(drawn.len() - way.1)
            && edited.is_char_boundary(edited.len() - way.1);
        if whole && !out.contains(&way) && out.len() < MOST_WAYS {
            out.push(way);
        }
    }
    out
}

/// `edited` with every place as the document has it, the first `prefix` bytes
/// and the last `suffix` being what the edit left alone.
fn put_back(
    drawn: &str,
    edited: &str,
    places: &[Drawn],
    found: &[Piece],
    prefix: usize,
    suffix: usize,
) -> Option<String> {
    // The changed part, out to the edges of any place it starts or ends inside.
    let (mut from, mut to) = (prefix, drawn.len() - suffix);
    let within = |d: &Drawn, i: usize| d.at.start < i && i < d.at.end;
    let (first, last) = (from, to);
    for d in places {
        if within(d, first) {
            from = d.at.start;
        }
        if within(d, last) {
            to = d.at.end;
        }
    }
    let end = edited.len() - (drawn.len() - to);
    if from > end {
        return None;
    }
    let touched: Vec<&Drawn> = places
        .iter()
        .filter(|d| d.at.start >= from && d.at.end <= to)
        .collect();

    // Each piece of the changed text a value belongs in.
    let mut here: Vec<(Range<usize>, &Of, Option<usize>)> = Vec::new();
    for p in found {
        let mut at = p.at.clone();
        if let Some(marker) = p.typed {
            // Typed before the value on its line: the value is whole, and starts after it.
            let whole = touched.iter().filter(|d| d.of == p.of).find_map(|d| {
                let text = &drawn[d.at.clone()];
                let start = p.at.end.checked_sub(text.len())?;
                (start <= marker && edited.get(start..p.at.end) == Some(text)).then_some(start)
            });
            match whole {
                Some(start) => at.start = start,
                None => continue,
            }
        }
        if at.start >= from && at.end <= end {
            here.push((at, &p.of, None));
        }
    }
    // The same action and inputs first, in order; then the same action's,
    // when as many are left on each side.
    let mut left: Vec<usize> = (0..touched.len()).collect();
    for h in &mut here {
        if let Some(i) = left.iter().position(|i| touched[*i].of == *h.1) {
            h.2 = Some(left.remove(i));
        }
    }
    for i in left.clone() {
        let of = &touched[i].of;
        let theirs = left.iter().filter(|j| touched[**j].of.akin(of)).count();
        let open = |h: &(Range<usize>, &Of, Option<usize>)| h.2.is_none() && h.1.akin(of);
        if here.iter().filter(|h| open(h)).count() == theirs {
            if let Some(h) = here.iter_mut().find(|h| open(h)) {
                h.2 = Some(i);
                left.retain(|j| *j != i);
            }
        }
    }
    // What's left of a value the edit reached into is in a place that's still
    // whole, or it's a scrap of one.
    let scraps = [from..first, end - (to - last)..end];
    // Text typed over a value can start or end as its marker did, by chance.
    let chance = |t: &str| t.trim().is_empty() || "<!--".starts_with(t) || "-->".ends_with(t);
    let scrap = |s: &Range<usize>| {
        !chance(&edited[s.clone()])
            && !here
                .iter()
                .any(|(at, _, whose)| whose.is_some() && at.start <= s.start && s.end <= at.end)
    };
    if scraps.iter().any(scrap) {
        return None;
    }

    // Text the edit put in: a drawn value in it that isn't a place there, in a code block say, goes back too.
    let plain = |text: &str| {
        let mut out = text.to_string();
        for d in places.iter().filter(|d| !d.of.is_cell()) {
            out = out.replace(&drawn[d.at.clone()], d.stored);
        }
        out
    };
    let mut out = String::with_capacity(edited.len());
    let mut i = 0;
    for d in places.iter().filter(|d| d.at.end <= from) {
        out.push_str(&edited[i..d.at.start]);
        out.push_str(d.stored);
        i = d.at.end;
    }
    out.push_str(&edited[i..from]);
    i = from;
    for (at, of, whose) in &here {
        if at.start < i {
            return None;
        }
        out.push_str(&plain(&edited[i..at.start]));
        let text = &edited[at.clone()];
        let copy = || {
            let copied = |d: &&Drawn| d.of.akin(of) && drawn[d.at.clone()].trim() == text.trim();
            places.iter().find(copied).map(|d| d.stored)
        };
        out.push_str(match whose {
            Some(k) => touched[*k].stored,
            // A copy of a place is a copy of what the document has there.
            None => copy().unwrap_or(text),
        });
        i = at.end;
    }
    out.push_str(&plain(&edited[i..end]));
    i = end;
    for d in places
        .iter()
        .filter(|d| d.at.start >= to && d.at.end > from)
    {
        let start = d.at.start - to + end;
        out.push_str(&edited[i..start]);
        out.push_str(d.stored);
        i = d.at.end - to + end;
    }
    out.push_str(&edited[i..]);
    Some(out)
}
