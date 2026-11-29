//! Where Markdown, TextBundle and TextPack keep an action and what it made
//! (`docs/actions/in-files.md`):
//!
//! ```markdown
//! Dublin: <!--[kept geo/place {:q "Dublin"} 2026-11-25T09:00Z]-->53.3498, -6.2603<!--[/kept]-->
//!
//! <!--action
//! {:id :geo/place :on :open :fresh "P1D" …}
//! -->
//! ```
//!
//! A value that starts its line has only the closing marker, which then names
//! the action. A comment first on a line would make the line HTML, so its
//! formatting, or the list or table it belongs to, would be lost:
//!
//! ```markdown
//! - 42<!--[/kept trip/people 2026-11-29T09:00Z check:kvtqmx]--> **people** came
//! ```
//!
//! With no opening marker, the value is everything from the start of the
//! line's text. `check:` is made from the value as it was written: when the
//! text there no longer matches it, someone has typed in it or before it, and
//! it's left alone.
//!
//! A marker may leave out its time: that's a place an action hasn't run for
//! yet, as a person writes one. Markers and actions inside code (a fenced
//! block, or an inline span) are text about actions, not actions, and are
//! never read.

use workspace_edn::{print, read, Value};

use crate::action::parse_action;
use crate::place::{Defined, Doc, Place, Problem, Update};

const CLOSE: &str = "<!--[/kept]-->";

/// A place and where its whole marker, from `<!--[kept` to `<!--[/kept]-->`, is.
struct Marked {
    place: Place,
    /// The inputs exactly as written, so writing back never reformats them.
    inputs_src: String,
    start: usize,
    end: usize,
}

/// Every action and kept value in `text`.
pub fn read_doc(text: &str) -> Doc {
    let (doc, _) = scan(text);
    doc
}

/// `text` with each update's value written into its place. A place that has
/// changed since the run began (another action, other inputs, gone, or text
/// typed where a line-start value was) is left as it is, and its key returned.
pub fn apply(text: &str, updates: &[Update]) -> (String, Vec<String>) {
    let (_, marked) = scan(text);
    let mut skipped = Vec::new();
    let mut edits: Vec<(usize, usize, String)> = Vec::new();
    for u in updates {
        let found = marked
            .iter()
            .find(|m| m.place.key == u.key)
            .filter(|m| m.place.action == u.action && print(&m.place.inputs) == print(&u.inputs))
            .filter(|m| !m.place.edited);
        match found {
            Some(m) => {
                let (first, one_line, cell) = where_it_is(text, m.start, m.end);
                let value = escaped(&plain_text(&u.keep), first, one_line);
                let id = &m.place.action;
                let inputs = &if cell {
                    escape_bars(&m.inputs_src)
                } else {
                    m.inputs_src.clone()
                };
                let with = if first {
                    line_start_marker(id, inputs, Some(&u.at), &value)
                } else {
                    marker(id, inputs, Some(&u.at), &value)
                };
                edits.push((m.start, m.end, with));
            }
            None => skipped.push(u.key.clone()),
        }
    }
    edits.sort_by_key(|e| std::cmp::Reverse(e.0));
    let mut out = text.to_string();
    for (start, end, with) in edits {
        out.replace_range(start..end, &with);
    }
    (out, skipped)
}

/// A kept marker as it's written. `inputs` is EDN text, or empty for none.
pub fn marker(action: &str, inputs: &str, at: Option<&str>, value: &str) -> String {
    let mut open = format!("<!--[kept {action}");
    for part in [Some(inputs), at].into_iter().flatten() {
        if !part.is_empty() {
            open.push(' ');
            open.push_str(part);
        }
    }
    format!("{open}]-->{value}{CLOSE}")
}

/// A value that starts its line, as it's written: the closing marker names
/// the action, and checks the value. An empty value is a dash, since a comment
/// can't come first on a line.
pub fn line_start_marker(action: &str, inputs: &str, at: Option<&str>, value: &str) -> String {
    let value = if value.is_empty() { EMPTY } else { value };
    let mut close = format!("<!--[/kept {action}");
    for part in [Some(inputs), at].into_iter().flatten() {
        if !part.is_empty() {
            close.push(' ');
            close.push_str(part);
        }
    }
    format!("{value}{close} check:{}]-->", check(value))
}

/// What an empty value at the start of a line is written as.
const EMPTY: &str = "\u{2014}";

/// Six letters from a value as it's written in Markdown. It reads the words
/// and not how they're formatted or wrapped, so an editor that writes `_x_`
/// for `*x*`, or moves a line break, doesn't look like an edit. It catches
/// accidents; it isn't a security check.
pub fn check(written: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in words_of(written).bytes() {
        h = (h ^ u64::from(b)).wrapping_mul(0x0000_0100_0000_01b3);
    }
    // FNV's low bits are its weakest, and the letters are taken from them.
    h ^= h >> 33;
    h = h.wrapping_mul(0xff51_afd7_ed55_8ccd);
    h ^= h >> 33;
    (0..6)
        .map(|_| {
            let c = char::from(b'a' + (h % 26) as u8);
            h /= 26;
            c
        })
        .collect()
}

fn is_check(s: &str) -> bool {
    s.len() == 6 && s.bytes().all(|b| b.is_ascii_lowercase())
}

/// A value's words, from its Markdown: escapes undone, formatting and what
/// begins each further line (a quote's `>`, an indent) dropped, and runs of
/// white space made one space.
fn words_of(written: &str) -> String {
    let mut src = String::new();
    for (n, line) in written.lines().enumerate() {
        if n > 0 {
            src.push('\n');
        }
        let from = if n == 0 { 0 } else { quote_start(line) };
        src.push_str(&line[from..]);
    }
    let chars: Vec<char> = src.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        match (c, chars.get(i + 1)) {
            ('\\', Some('\n')) | ('\\', None) => {}
            ('\\', Some(n)) if n.is_ascii_punctuation() => {
                out.push(*n);
                i += 1;
            }
            ('*' | '_' | '~' | '`', _) if !inside_word(&chars, i) => {}
            _ => out.push(c),
        }
        i += 1;
    }
    let out = out.replace("&lt;", "<").replace("&amp;", "&");
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn inside_word(chars: &[char], i: usize) -> bool {
    i > 0 && chars[i - 1].is_alphanumeric() && chars.get(i + 1).is_some_and(|c| c.is_alphanumeric())
}

/// Where a line's text starts, after any spaces and quote marks.
fn quote_start(line: &str) -> usize {
    line.len() - line.trim_start_matches([' ', '\t', '>']).len()
}

/// Where a line's text starts: after its indent and whatever makes it a
/// quote, a list item, a task, a heading or a table row.
fn text_start(line: &str) -> usize {
    let mut i = 0;
    loop {
        i += quote_start(&line[i..]);
        let rest = &line[i..];
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        let mark = match rest.chars().next() {
            Some('-' | '+' | '*') => 1,
            Some('#') => match rest.bytes().take_while(|b| *b == b'#').count() {
                n @ 1..=6 => n,
                _ => return i,
            },
            Some('|') if i == quote_start(line) => return i + 1 + quote_free_space(&rest[1..]),
            _ if (1..=9).contains(&digits)
                && matches!(rest.as_bytes().get(digits), Some(b'.' | b')')) =>
            {
                digits + 1
            }
            _ => return i,
        };
        let after = &rest[mark..];
        if !after.starts_with([' ', '\t']) {
            return i;
        }
        i += mark + quote_free_space(after);
        if rest.starts_with('#') {
            return i;
        }
        for task in ["[ ] ", "[x] ", "[X] "] {
            if line[i..].starts_with(task) {
                return i + task.len();
            }
        }
    }
}

fn quote_free_space(s: &str) -> usize {
    s.len() - s.trim_start_matches([' ', '\t']).len()
}

fn line_from(text: &str, at: usize) -> usize {
    text[..at].rfind('\n').map_or(0, |n| n + 1)
}

/// Whether a value at `start` is where its line's text starts, and whether it
/// must stay on one line (a heading or a table row has no line breaks), and
/// whether it's in a table row.
fn where_it_is(text: &str, start: usize, end: usize) -> (bool, bool, bool) {
    let from = line_from(text, start);
    let to = text[end..].find('\n').map_or(text.len(), |n| end + n);
    // The row's own bars: not the value's, and not an escaped one.
    let around = format!("{}{}", &text[from..start], &text[end..to]);
    let cell = outside_comments(&around).replace("\\|", "").contains('|');
    let line = &text[from..text[start..].find('\n').map_or(text.len(), |n| start + n)];
    let heading = line[quote_start(line)..].starts_with('#');
    (text_start(line) >= start - from, heading || cell, cell)
}

fn outside_comments(line: &str) -> String {
    let mut out = String::new();
    let mut rest = line;
    while let Some(i) = rest.find("<!--") {
        out.push_str(&rest[..i]);
        rest = match rest[i..].find("-->") {
            Some(j) => &rest[i + j + 3..],
            None => "",
        };
    }
    out.push_str(rest);
    out
}

/// Where a value with no opening marker starts, and whether it was edited.
/// Its line's text start, or an earlier line's in the same paragraph, when
/// that's the text the check was made from.
fn line_start_value(text: &str, close: usize, checked: Option<&str>) -> (usize, bool) {
    let mut from = line_from(text, close);
    let here = from + text_start(&text[from..close]);
    let Some(checked) = checked else {
        // Never run: only a place written as empty can be filled.
        return (here, text[here..close].trim() != EMPTY);
    };
    let mut start = here;
    for _ in 0..MAX_LINES {
        if check(&text[start..close]) == checked {
            return (start, false);
        }
        if from == 0 {
            break;
        }
        let to = from - 1;
        from = line_from(text, to);
        let line = &text[from..to];
        if line[quote_start(line)..].trim().is_empty() || fence(line).is_some() {
            break;
        }
        start = from + text_start(line);
    }
    (here, true)
}

/// A marker's inputs with each `|` in a string written `\u007c`, which EDN
/// reads as the same character, so it can't end a table's cell.
fn escape_bars(inputs: &str) -> String {
    let mut out = String::with_capacity(inputs.len());
    let mut in_string = false;
    let mut chars = inputs.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                out.push(c);
                out.extend(chars.next());
                continue;
            }
            '"' => in_string = !in_string,
            '|' if in_string => {
                out.push_str("\\u007c");
                continue;
            }
            _ => {}
        }
        out.push(c);
    }
    out
}

/// `text` with the line-start value at `key` connected to its action again:
/// what its line says now counts as its value, so the next run replaces it.
/// Its time is dropped, as for one that hasn't run.
pub fn reconnect(text: &str, key: &str) -> Result<String, String> {
    let (_, marked) = scan(text);
    let m = marked
        .iter()
        .find(|m| m.place.key == key && m.place.edited)
        .ok_or_else(|| format!("{key} isn't a value that has stopped updating"))?;
    let close = m.start + text[m.start..m.end].rfind("<!--").unwrap_or(0);
    let written = text[m.start..close].trim_end();
    let with = line_start_marker(&m.place.action, &m.inputs_src, None, written);
    Ok(format!("{}{with}{}", &text[..m.start], &text[m.end..]))
}

/// How many lines a line-start value is looked for over.
const MAX_LINES: usize = 64;

/// `s` as Markdown that reads as `s`: punctuation escaped where it would mean
/// something, and each line break a hard break, so a value is always one
/// paragraph's text. `first`: it starts its line. `one_line`: breaks are spaces.
fn escaped(s: &str, first: bool, one_line: bool) -> String {
    let s = s
        .replace("\r\n", "\n")
        .replace(['\r', '\u{2028}', '\u{2029}', '\u{b}', '\u{c}'], "\n")
        .replace('\0', "");
    let lines: Vec<&str> = s.trim().split('\n').map(str::trim).collect();
    let mut out = String::new();
    for (n, line) in lines.iter().enumerate() {
        if n > 0 {
            out.push_str(if one_line { " " } else { "\\\n" });
        }
        let starts = first && n == 0 || n > 0 && !one_line;
        let chars: Vec<char> = line.chars().collect();
        let digits = chars.iter().take_while(|c| c.is_ascii_digit()).count();
        for (i, &c) in chars.iter().enumerate() {
            let next = chars.get(i + 1).copied();
            let ends = next.is_none_or(char::is_whitespace);
            let block = starts
                && match c {
                    '>' | '=' | '#' if i == 0 => true,
                    '-' if i == 0 => ends || matches!(next, Some('-' | ':' | '|')),
                    '+' if i == 0 => ends,
                    '.' | ')' => i == digits && (1..=9).contains(&digits) && ends,
                    _ => false,
                };
            let means = match c {
                '`' | '*' | '[' | ']' | '~' => true,
                '_' => !inside_word(&chars, i),
                '\\' => next.is_none_or(|n| n.is_ascii_punctuation()),
                '=' => next == Some('=') || i > 0 && chars[i - 1] == '=',
                '|' => one_line || starts && i == 0,
                _ => false,
            };
            match c {
                '&' => out.push_str("&amp;"),
                '<' => out.push_str("&lt;"),
                _ => {
                    if block || means {
                        out.push('\\');
                    }
                    out.push(c);
                }
            }
        }
    }
    out
}

/// A value's text from its Markdown: what `escaped` was given.
fn unescaped(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        match (chars[i], chars.get(i + 1)) {
            ('\\', Some('\n')) => {}
            ('\\', Some(n)) if n.is_ascii_punctuation() => {
                out.push(*n);
                i += 1;
            }
            (c, _) => out.push(c),
        }
        i += 1;
    }
    unentity(&out)
}

/// An action as the block that holds it, with what could end the comment
/// escaped. Refused when the EDN has `-->`, `<!--` or `--!>` outside a
/// string, where it can't be escaped.
pub fn action_block(edn: &str) -> Result<String, String> {
    Ok(format!("<!--action\n{}\n-->", escape_comment(edn.trim())?))
}

/// A kept value as Markdown text within a line: `plain_text`, escaped so that
/// it reads as that text and nothing else.
pub fn kept_text(v: &Value) -> String {
    escaped(&plain_text(v), false, false)
}

/// A kept value as a person would write it. A string is itself, a number or
/// a boolean its digits or word, and a list of those its items joined by
/// ", " (the spec's `53.3498, -6.2603`). Anything else is its EDN.
pub fn plain_text(v: &Value) -> String {
    fn scalar(v: &Value) -> Option<String> {
        match v {
            Value::Str(s) => Some(s.clone()),
            Value::Nil => Some(String::new()),
            Value::Bool(_) | Value::Int(_) | Value::Float(_) => Some(print(v)),
            Value::BigInt(s) | Value::Decimal(s) => Some(s.clone()),
            _ => None,
        }
    }
    scalar(v).unwrap_or_else(|| match v {
        Value::Vector(items) | Value::List(items) => items
            .iter()
            .map(scalar)
            .collect::<Option<Vec<_>>>()
            .map_or_else(|| print(v), |parts| parts.join(", ")),
        _ => print(v),
    })
}

fn unentity(s: &str) -> String {
    s.replace("&lt;", "<").replace("&amp;", "&")
}

/// Write every `<` and `>` inside a string as `<` and `>`, so the
/// EDN can never end the comment it's in.
pub fn escape_comment(edn: &str) -> Result<String, String> {
    let mut out = String::with_capacity(edn.len());
    let mut in_string = false;
    let mut chars = edn.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        if in_string {
            match c {
                '"' => {
                    in_string = false;
                    out.push(c);
                }
                '\\' => {
                    out.push(c);
                    if let Some((_, next)) = chars.next() {
                        out.push(next);
                    }
                }
                '<' => out.push_str("\\u003c"),
                '>' => out.push_str("\\u003e"),
                _ => out.push(c),
            }
            continue;
        }
        for bad in ["-->", "<!--", "--!>"] {
            if edn[i..].starts_with(bad) {
                return Err(format!(
                    "an action in Markdown can't have {bad} outside a string: it would end the comment that holds it"
                ));
            }
        }
        if c == '"' {
            in_string = true;
        }
        out.push(c);
    }
    Ok(out)
}

/// Undo `escape_comment`: `<` and `>` inside a string are `<` and
/// `>`. A string's other escapes, and everything outside strings, are untouched.
pub fn unescape_comment(edn: &str) -> String {
    let mut out = String::with_capacity(edn.len());
    let mut in_string = false;
    let mut i = 0;
    while i < edn.len() {
        let c = edn[i..].chars().next().unwrap();
        let len = c.len_utf8();
        if !in_string {
            if c == '"' {
                in_string = true;
            } else if c == ';' {
                // A comment runs to the end of its line, quotes and all.
                let end = edn[i..].find('\n').map_or(edn.len(), |n| i + n);
                out.push_str(&edn[i..end]);
                i = end;
                continue;
            } else if c == '\\' {
                // A character literal (`\"`) never opens a string.
                out.push(c);
                if let Some(next) = edn[i + 1..].chars().next() {
                    out.push(next);
                    i += next.len_utf8();
                }
                i += 1;
                continue;
            }
            out.push(c);
            i += len;
            continue;
        }
        if c == '"' {
            in_string = false;
            out.push(c);
            i += 1;
        } else if c == '\\' {
            let code = edn.get(i + 1..i + 6).map(str::to_ascii_lowercase);
            match code.as_deref() {
                Some("u003c") => {
                    out.push('<');
                    i += 6;
                }
                Some("u003e") => {
                    out.push('>');
                    i += 6;
                }
                Some("u007c") => {
                    out.push('|');
                    i += 6;
                }
                _ => {
                    out.push(c);
                    if let Some(next) = edn[i + 1..].chars().next() {
                        out.push(next);
                        i += next.len_utf8();
                    }
                    i += 1;
                }
            }
        } else {
            out.push(c);
            i += len;
        }
    }
    out
}

/// Whether `s` is a marker's time: RFC 3339, to the minute or finer, with `Z` or an offset.
pub fn is_time(s: &str) -> bool {
    let b = s.as_bytes();
    let digits =
        |r: std::ops::Range<usize>| b.get(r).is_some_and(|d| d.iter().all(u8::is_ascii_digit));
    if !(digits(0..4) && b.get(4) == Some(&b'-') && digits(5..7) && b.get(7) == Some(&b'-'))
        || !(digits(8..10) && b.get(10) == Some(&b'T') && digits(11..13))
        || !(b.get(13) == Some(&b':') && digits(14..16))
    {
        return false;
    }
    let mut i = 16;
    if b.get(i) == Some(&b':') && digits(i + 1..i + 3) {
        i += 3;
        if b.get(i) == Some(&b'.') {
            i += 1;
            let from = i;
            while b.get(i).is_some_and(u8::is_ascii_digit) {
                i += 1;
            }
            if i == from {
                return false;
            }
        }
    }
    match &b[i..] {
        b"Z" => true,
        [b'+' | b'-', rest @ ..] => {
            rest.len() == 5
                && rest[2] == b':'
                && rest[..2].iter().chain(&rest[3..]).all(u8::is_ascii_digit)
        }
        _ => false,
    }
}

/// A marker's time with seconds, as a timestamp reads it (`…T09:00Z` is `…T09:00:00Z`).
pub fn full_time(s: &str) -> String {
    if s.as_bytes().get(16) == Some(&b':') {
        s.to_string()
    } else {
        format!("{}:00{}", &s[..16], &s[16..])
    }
}

enum Comment<'a> {
    Action(&'a str),
    Open {
        id: &'a str,
        rest: &'a str,
    },
    Close,
    /// The end of a value that starts its line.
    LineStart {
        id: &'a str,
        rest: &'a str,
    },
    Other,
}

fn classify(body: &str) -> Comment<'_> {
    if body == "[/kept]" {
        return Comment::Close;
    }
    if let Some(rest) = body.strip_prefix("action") {
        if rest.starts_with(char::is_whitespace) {
            return Comment::Action(rest);
        }
    }
    for (prefix, line_start) in [("[kept ", false), ("[/kept ", true)] {
        let Some(inner) = body.strip_prefix(prefix).and_then(|b| b.strip_suffix(']')) else {
            continue;
        };
        let inner = inner.trim();
        let (id, rest) = inner.split_once(char::is_whitespace).unwrap_or((inner, ""));
        let rest = rest.trim();
        if !id.is_empty() {
            return if line_start {
                Comment::LineStart { id, rest }
            } else {
                Comment::Open { id, rest }
            };
        }
    }
    Comment::Other
}

/// A fence's character and length, if `line` opens or closes one.
fn fence(line: &str) -> Option<(char, usize)> {
    let indent = line.len() - line.trim_start_matches(' ').len();
    if indent > 3 {
        return None;
    }
    let rest = &line[indent..];
    let c = rest.chars().next().filter(|c| *c == '`' || *c == '~')?;
    let n = rest.chars().take_while(|x| *x == c).count();
    (n >= 3).then_some((c, n))
}

/// A kept value found in a document, or why it couldn't be read.
#[allow(clippy::too_many_arguments)]
fn add(
    doc: &mut Doc,
    marked: &mut Vec<Marked>,
    id: &str,
    rest: &str,
    value: String,
    (start, end): (usize, usize),
    edited: bool,
    in_row: bool,
) {
    let (inputs_src, at) = match rest.rsplit_once(char::is_whitespace) {
        Some((before, last)) if is_time(last) => (before.trim(), Some(last)),
        None if is_time(rest) => ("", Some(rest)),
        _ => (rest, None),
    };
    let inputs = if inputs_src.is_empty() {
        Ok(Value::Nil)
    } else {
        read(&unescape_comment(inputs_src))
    };
    match inputs {
        Ok(inputs) => marked.push(Marked {
            place: Place {
                key: format!("m:{}", marked.len()),
                action: id.to_string(),
                inputs,
                at: at.map(full_time),
                value: Value::Str(value),
                from: None,
                edited,
                in_row,
            },
            inputs_src: inputs_src.to_string(),
            start,
            end,
        }),
        Err(e) => doc.problems.push(Problem {
            about: id.to_string(),
            message: format!("a kept marker's inputs can't be read: {e}"),
        }),
    }
}

fn scan(text: &str) -> (Doc, Vec<Marked>) {
    let mut doc = Doc::default();
    let mut marked: Vec<Marked> = Vec::new();
    // An opening marker waiting for its close: where it starts, where its value starts, its parts.
    let mut open: Option<(usize, usize, &str, &str)> = None;
    let mut in_fence: Option<(char, usize)> = None;
    let mut i = 0;
    let mut line_start = true;
    while i < text.len() {
        if line_start {
            let end = text[i..].find('\n').map_or(text.len(), |n| i + n);
            let line = &text[i..end];
            match (in_fence, fence(line)) {
                (None, Some(f)) => {
                    in_fence = Some(f);
                    i = (end + 1).min(text.len());
                    continue;
                }
                (Some((c, n)), Some((c2, n2)))
                    if c == c2 && n2 >= n && line.trim().chars().all(|x| x == c) =>
                {
                    in_fence = None;
                    i = (end + 1).min(text.len());
                    continue;
                }
                (Some(_), _) => {
                    i = (end + 1).min(text.len());
                    continue;
                }
                (None, None) => {}
            }
        }
        let rest = &text[i..];
        let c = rest.chars().next().unwrap();
        line_start = c == '\n';
        if c == '\\' && rest[1..].starts_with(|n: char| n.is_ascii_punctuation()) {
            i += 2; // An escaped backtick opens nothing.
            continue;
        }
        if c == '`' {
            // An inline code span: a run of backticks, closed by the next run
            // of the same length in the same paragraph.
            let paragraph = text[i..].lines().take_while(|l| !l.trim().is_empty());
            let ends = text
                .len()
                .min(i + paragraph.map(|l| l.len() + 1).sum::<usize>());
            let n = rest.chars().take_while(|x| *x == '`').count();
            let mut j = i + n;
            let mut closed = None;
            while let Some(k) = text[j..ends].find('`') {
                let at = j + k;
                let m = text[at..ends].chars().take_while(|x| *x == '`').count();
                if m == n {
                    closed = Some(at + m);
                    break;
                }
                j = at + m;
            }
            i = closed.unwrap_or(i + n);
            continue;
        }
        if let Some(after) = rest.strip_prefix("<!--") {
            let Some(len) = after.find("-->") else {
                break; // An unterminated comment runs to the end.
            };
            let (start, end) = (i, i + 4 + len + 3);
            match classify(&text[i + 4..i + 4 + len]) {
                Comment::Action(src) => {
                    let edn = unescape_comment(src);
                    match parse_action(&edn) {
                        Ok(a) if doc.action(&a.id).is_some() => doc.problems.push(Problem {
                            about: a.id.clone(),
                            message: format!(
                                "this document defines {} twice; the first one is used",
                                a.id
                            ),
                        }),
                        Ok(a) => doc.actions.push(Defined {
                            id: a.id,
                            edn: edn.trim().to_string(),
                        }),
                        Err(e) => doc.problems.push(Problem {
                            about: edn.trim().chars().take(40).collect(),
                            message: e.to_string(),
                        }),
                    }
                }
                Comment::Open { id, rest } => {
                    if let Some((_, _, was, _)) = open {
                        doc.problems.push(Problem {
                            about: was.to_string(),
                            message: "this kept marker has no <!--[/kept]--> before the next one"
                                .into(),
                        });
                    }
                    open = Some((start, end, id, rest));
                }
                Comment::Close => {
                    if let Some((from, value_from, id, rest)) = open.take() {
                        let value = unescaped(&text[value_from..start]);
                        add(
                            &mut doc,
                            &mut marked,
                            id,
                            rest,
                            value,
                            (from, end),
                            false,
                            where_it_is(text, from, end).2,
                        );
                    }
                }
                Comment::LineStart { id, rest } => {
                    if let Some((_, _, was, _)) = open.take() {
                        doc.problems.push(Problem {
                            about: was.to_string(),
                            message: "this kept marker has no <!--[/kept]--> before the next one"
                                .into(),
                        });
                    }
                    let (before, last) =
                        rest.rsplit_once(char::is_whitespace).unwrap_or(("", rest));
                    let checked = last.strip_prefix("check:").filter(|c| is_check(c));
                    let rest = if checked.is_some() {
                        before.trim()
                    } else {
                        rest
                    };
                    let (from, edited) = line_start_value(text, start, checked);
                    let value = match text[from..start].trim() {
                        EMPTY => String::new(),
                        v => unescaped(v),
                    };
                    add(
                        &mut doc,
                        &mut marked,
                        id,
                        rest,
                        value,
                        (from, end),
                        edited,
                        where_it_is(text, from, end).2,
                    );
                }
                Comment::Other => {}
            }
            i = end;
            continue;
        }
        i += c.len_utf8();
    }
    if let Some((_, _, id, _)) = open {
        doc.problems.push(Problem {
            about: id.to_string(),
            message: "this kept marker has no <!--[/kept]--> after it".into(),
        });
    }
    doc.places = marked.iter().map(|m| m.place.clone()).collect();
    (doc, marked)
}
