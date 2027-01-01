//! Where Markdown, TextBundle and TextPack keep an action and what it made
//! (`docs/actions/in-files.md`):
//!
//! ```markdown
//! Dublin: <!--[kept geo/place {:q "Dublin"} :at #inst "2026-11-25T09:00:00Z"]-->53.3498, -6.2603<!--[kept/end]-->
//!
//! <!--action
//! {:id :geo/place :on :open :fresh {:days 1} …}
//! -->
//! ```
//!
//! Take `<!--` and `-->` off a marker and what's left is EDN. After the
//! action's id and its inputs come settings, each a keyword and a value. One
//! this version doesn't know is kept as it's written, so a later version can
//! add one.
//!
//! A value that starts its line has only the closing marker, which then names
//! the action. A comment first on a line would make the line HTML, so its
//! formatting, or the list or table it belongs to, would be lost:
//!
//! ```markdown
//! - 42<!--[kept/end trip/people :check kvtqmx]--> **people** came
//! ```
//!
//! With no opening marker, the value is everything from the start of the
//! line's text. `:check` is made from the value as it was written: when the
//! text there no longer matches it, someone has typed in it or before it, and
//! it's left alone.
//!
//! A value on its own lines has its markers on lines of their own, and one
//! marker under a table fills a column of it, or one cell:
//!
//! ```markdown
//! <!--[kept trip/guests :column "Guests"]-->
//! ```
//!
//! A marker may leave out its time: that's a place an action hasn't run for
//! yet, as a person writes one. Markers and actions inside code (a fenced
//! or indented block, or an inline span) are text about actions, not actions,
//! and are never read.

use workspace_edn::{print, read, Value};

use crate::action::{closest, evaluate, parse_action};
use crate::place::{Defined, Doc, Place, Problem, Update};
use crate::size::{over, too_large, Budget, KEPT_BYTES};
use crate::template::{self, At};

mod repair;
mod shown_edit;
pub use repair::{repair, repairs, Repair};
pub use shown_edit::unshown;

const CLOSE: &str = "<!--[kept/end]-->";

/// A place and where its whole marker, opening comment to closing, is.
struct Marked {
    place: Place,
    head: Head,
    start: usize,
    end: usize,
    kind: Kind,
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    /// Between two markers; where the opening one ends.
    Pair(usize),
    LineStart,
    /// A cell of the table above its marker: where the cell is.
    Cell(usize, usize),
}

/// What a marker says, as it was written.
#[derive(Clone, Default)]
struct Head {
    id: String,
    inputs: String,
    /// Every setting but `:at` and `:check`, as written.
    settings: Vec<(String, String)>,
    at: Option<String>,
    check: Option<String>,
}

impl Head {
    fn setting(&self, name: &str) -> Option<&str> {
        let found = self.settings.iter().find(|(k, _)| k == name);
        found.map(|(_, v)| v.as_str())
    }

    /// Read `[kept id {inputs} :setting value …]`, without its brackets.
    fn read(inner: &str) -> Result<Head, String> {
        let mut parts = pieces(inner)?.into_iter().skip(1).peekable();
        let mut head = Head {
            id: parts.next().unwrap_or_default().to_string(),
            ..Head::default()
        };
        if let Some(p) = parts.next_if(|p| p.starts_with('{')) {
            head.inputs = p.to_string();
        }
        while let Some(k) = parts.next() {
            let (Some(name), Some(v)) = (k.strip_prefix(':'), parts.next()) else {
                return Err(format!("{k:?} isn't a setting, a keyword and its value"));
            };
            match name {
                "at" => {
                    let t = v
                        .strip_prefix("#inst")
                        .unwrap_or(v)
                        .trim()
                        .trim_matches('"');
                    if !is_time(t) {
                        return Err(format!(
                            "{v} isn't a time, like #inst \"2026-11-25T09:00:00Z\""
                        ));
                    }
                    head.at = Some(full_time(t));
                }
                "check" => head.check = Some(v.to_string()).filter(|c| is_check(c)),
                _ => head.settings.push((name.to_string(), v.to_string())),
            }
        }
        Ok(head)
    }

    fn write(&self, word: &str, at: Option<&str>, check: Option<&str>) -> String {
        let mut out = format!("<!--[{word} {}", self.id);
        if !self.inputs.is_empty() {
            out.push_str(&format!(" {}", self.inputs));
        }
        for (k, v) in &self.settings {
            out.push_str(&format!(" :{k} {v}"));
        }
        if let Some(at) = at {
            out.push_str(&format!(" :at #inst \"{at}\""));
        }
        if let Some(c) = check {
            out.push_str(&format!(" :check {c}"));
        }
        out + "]-->"
    }
}

/// The forms of `s`, each as it's written: what's between its brackets.
fn pieces(s: &str) -> Result<Vec<&str>, String> {
    let b = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if b[i].is_ascii_whitespace() || b[i] == b',' {
            i += 1;
            continue;
        }
        let from = i;
        let mut depth = 0usize;
        let mut tag = b[i] == b'#' && b.get(i + 1).is_some_and(u8::is_ascii_alphabetic);
        loop {
            match b.get(i) {
                None if depth == 0 => break,
                None => return Err("a bracket or a quote is left open".into()),
                Some(b'"') => {
                    i += 1;
                    while *b.get(i).ok_or("a quote is left open")? != b'"' {
                        i += if b[i] == b'\\' { 2 } else { 1 };
                    }
                }
                Some(b'\\') => i += 1,
                Some(b'(' | b'[' | b'{') => depth += 1,
                Some(b')' | b']' | b'}') => {
                    depth = depth.checked_sub(1).ok_or("a bracket is out of place")?
                }
                Some(c) if depth == 0 && (c.is_ascii_whitespace() || *c == b',') => {
                    if !tag {
                        break;
                    }
                    // A tag's value follows it: `#inst "…"`.
                    while b.get(i + 1).is_some_and(u8::is_ascii_whitespace) {
                        i += 1;
                    }
                    tag = false;
                }
                Some(_) => {}
            }
            i += 1;
        }
        out.push(&s[from..i.min(b.len())]);
    }
    Ok(out)
}

/// Every action and kept value in `text`.
/// A document's action files: path within its assets folder, to text.
pub type Files = serde_json::Map<String, serde_json::Value>;

pub fn read_doc(text: &str) -> Doc {
    read_doc_with(text, None)
}

/// As `read_doc`, with the document's action files (`crate::assets`).
pub fn read_doc_with(text: &str, files: Option<&Files>) -> Doc {
    let (mut doc, _) = scan(text);
    if let Some(files) = files {
        crate::assets::define_files(&mut doc, files);
    }
    doc
}

/// `text` with each update's value written into its place. A place that has
/// changed since the run began (another action, other inputs, gone, or text
/// typed where a line-start value was) is left as it is, and its key returned.
pub fn apply(text: &str, updates: &[Update]) -> (String, Vec<String>) {
    let (out, skipped, _) = apply_reporting(text, updates);
    (out, skipped)
}

/// As `apply`, with the places whose template couldn't be used, and why. They
/// are left as they were too.
pub fn apply_reporting(text: &str, updates: &[Update]) -> (String, Vec<String>, Vec<Problem>) {
    apply_reporting_with(text, None, updates)
}

/// As `apply_reporting`, with the document's action files, where the templates
/// of its actions are.
pub fn apply_reporting_with(
    text: &str,
    files: Option<&Files>,
    updates: &[Update],
) -> (String, Vec<String>, Vec<Problem>) {
    let (text, skipped, problems, _) = apply_as(text, files, updates, false);
    (text, skipped, problems)
}

/// The text with every value written, the keys left alone, the problems, and
/// how many bytes each value took, by its key.
pub type Applied = (String, Vec<String>, Vec<Problem>, Vec<(String, usize)>);

/// As `apply_reporting_with`. `live` says these are values to draw on this
/// device (`{:show …}`) in text that's never saved, where a clock can count.
pub fn apply_as(text: &str, files: Option<&Files>, updates: &[Update], live: bool) -> Applied {
    let (mut edits, skipped, problems, sizes) = edits(text, files, updates, live);
    edits.sort_by_key(|e| std::cmp::Reverse(e.0));
    let mut out = text.to_string();
    for (start, end, with) in edits {
        out.replace_range(start..end, &with);
    }
    (out, skipped, problems, sizes)
}

/// How many bytes each value took, by its key.
type Sizes = Vec<(String, usize)>;

/// Each piece of a text replaced, and with what.
type Edits = Vec<(usize, usize, String)>;

/// What writing the values changes in `text`: no two of them overlap.
fn edits(
    text: &str,
    files: Option<&Files>,
    updates: &[Update],
    live: bool,
) -> (Edits, Vec<String>, Vec<Problem>, Sizes) {
    let mut sizes = Vec::new();
    let (mut doc, marked) = scan(text);
    if let Some(files) = files {
        crate::assets::define_files(&mut doc, files);
    }
    let mut skipped = Vec::new();
    let mut problems = Vec::new();
    let mut edits: Edits = Vec::new();
    // The cells of one column share their marker.
    let mut counted: Vec<(usize, usize)> = Vec::new();
    for m in &marked {
        counted.push((m.start, m.end));
        if let Kind::Cell(from, to) = m.kind {
            counted.push((from, to));
        }
    }
    counted.sort_unstable();
    counted.dedup();
    let mut budget = Budget::new(counted.iter().map(|(a, b)| b - a).sum());
    for u in updates {
        let found = marked
            .iter()
            .find(|m| m.place.key == u.key)
            .filter(|m| m.place.action == u.action && print(&m.place.inputs) == print(&u.inputs))
            .filter(|m| !m.place.edited);
        let Some(m) = found else {
            skipped.push(u.key.clone());
            continue;
        };
        let sized = |mut e: Vec<(usize, usize, String)>| {
            // The markers are the engine's; the rest is the value as it's written.
            let markers = m.head.write("kept/end", Some(&u.at), Some("abcdef")).len() + CLOSE.len();
            let new: usize = e.iter().map(|e| e.2.len()).sum();
            if new > KEPT_BYTES + markers {
                return Err(too_large("the value, as it's written,", KEPT_BYTES));
            }
            // The cells of one column share its marker.
            e.retain(|e| !edits.contains(e));
            let was: usize = e.iter().map(|e| e.1 - e.0).sum();
            budget.take(was, e.iter().map(|e| e.2.len()).sum())?;
            Ok(e)
        };
        let keep = match over(&u.keep, KEPT_BYTES) {
            true => Err(too_large("the value", KEPT_BYTES)),
            false => Ok(()),
        };
        match keep
            .and_then(|()| shown(&doc, &m.head, &u.keep))
            .and_then(|v| match !live && template::counts(&v) {
                true => {
                    Err(":clock counts only in a value that's shown, not one that's kept".into())
                }
                false => Ok(v),
            })
            .and_then(|v| written(text, m, &v, &u.at))
            .and_then(sized)
        {
            Ok(e) => {
                sizes.push((u.key.clone(), e.iter().map(|e| e.2.len()).sum()));
                edits.extend(e)
            }
            Err(message) => problems.push(Problem::new(u.key.clone(), message)),
        }
    }
    (edits, skipped, problems, sizes)
}

/// `keep` as the Markdown that fills a place of its own, for the action `id`:
/// its template's, or the value as text. An empty one is a dash.
pub(crate) fn whole(doc: &Doc, id: &str, keep: &Value) -> Result<String, String> {
    let head = Head {
        id: id.into(),
        ..Head::default()
    };
    let v = shown(doc, &head, keep)?;
    if template::counts(&v) {
        return Err(":clock counts only in a value that's shown, not one that's kept".into());
    }
    let text = if needs_lines(&v) {
        template::block(&v)?
    } else {
        let at = At {
            first: true,
            one_line: false,
        };
        template::inline(&v, at)?
    };
    Ok(if text.trim().is_empty() {
        EMPTY.to_string()
    } else {
        text
    })
}

/// What a place shows: the marker's `:as`, or its action's, given the value;
/// or the value itself, as text.
fn shown(doc: &Doc, head: &Head, keep: &Value) -> Result<Value, String> {
    let of_action = doc
        .action(&head.id)
        .and_then(|d| parse_action(&d.edn).ok())
        .and_then(|a| a.look);
    let named = |looks: &Option<Value>, name: &str| match looks {
        Some(Value::Map(m)) => m
            .iter()
            .find(|(k, _)| matches!(k, Value::Keyword(k) if k == name))
            .map(|(_, v)| v.clone()),
        _ => None,
    };
    let here = match head.setting("as") {
        Some(src) => {
            Some(read(&unescape_comment(src)).map_err(|e| format!(":as can't be read: {e}"))?)
        }
        None => None,
    };
    let form = match here {
        Some(Value::Keyword(k)) => Some(
            named(&of_action, &k).ok_or_else(|| format!("{} has no look called :{k}", head.id))?,
        ),
        Some(form) => Some(form),
        None if matches!(of_action, Some(Value::Map(_))) => named(&of_action, "default"),
        None => of_action,
    };
    let Some(form) = form else {
        return Ok(Value::Str(plain_text(keep).trim().to_string()));
    };
    let mut names = Vec::new();
    if let Value::Map(m) = keep {
        for (k, v) in m {
            if let Value::Keyword(k) = k {
                names.push((k.clone(), v.clone()));
            }
        }
    }
    names.push(("value".into(), keep.clone()));
    Ok(match evaluate(&form, &names)? {
        Value::Str(s) => Value::Str(s.trim().to_string()),
        v => v,
    })
}

/// The edits that write `v` into its place.
fn written(
    text: &str,
    m: &Marked,
    v: &Value,
    at: &str,
) -> Result<Vec<(usize, usize, String)>, String> {
    let (mut first, one_line, in_row) = where_it_is(text, m.start, m.end);
    let mut head = m.head.clone();
    if let Kind::Cell(from, to) = m.kind {
        let v = template::inline(
            v,
            At {
                first: false,
                one_line: true,
            },
        )?;
        let mark = head.write("kept", Some(at), None);
        let gap = |edge: bool| if edge { " " } else { "" };
        let (l, r) = (text[..from].ends_with('|'), text[to..].starts_with('|'));
        let v = format!("{}{v}{}", gap(l), gap(r));
        return Ok(vec![(from, to, v), (m.start, m.end, mark)]);
    }
    if in_row {
        head.inputs = escape_bars(&head.inputs);
        for s in &mut head.settings {
            s.1 = escape_bars(&s.1);
        }
    }
    let one = |with: String| Ok(vec![(m.start, m.end, with)]);
    let from = line_from(text, m.start);
    let before = &text[from..m.start];
    let line_end = |i: usize| text[i..].find('\n').map_or(text.len(), |n| i + n);
    let rest = &text[m.end..line_end(m.end)];
    let quoted = before.contains('>');
    let open = head.write("kept", Some(at), None);
    if in_html(text, m.start) {
        let value = template::inline_html(v)?;
        return one(if m.kind == Kind::LineStart {
            let value = if value.is_empty() {
                EMPTY.to_string()
            } else {
                value
            };
            let close = head.write("kept/end", Some(at), Some(&check(&value)));
            format!("{value}{close}")
        } else {
            format!("{open}{value}{CLOSE}")
        });
    }
    // Alone: the opening marker has its line to itself, or the value does.
    let own_line = match m.kind {
        Kind::Pair(to)
            if first
                && text[to..line_end(to)].trim().is_empty()
                && text[to..m.end].contains('\n') =>
        {
            true
        }
        _ => first && before.trim().is_empty() && rest.trim().is_empty() && needs_lines(v),
    };
    if own_line && !quoted && !one_line {
        let body = template::block(v)?;
        let pad = " ".repeat(before.len());
        let body = indented(&body, &pad);
        return one(if body.is_empty() {
            format!("{open}\n{pad}{CLOSE}")
        } else {
            format!("{open}\n{body}\n{}{pad}{CLOSE}", after(&body))
        });
    }
    // It ends its paragraph: the text, then the block below it.
    let next = text
        .get(line_end(m.end) + 1..)
        .unwrap_or("")
        .lines()
        .next()
        .unwrap_or("");
    let item = text_start(before) > 0;
    let ends = !first && rest.trim().is_empty() && (next.trim().is_empty() || item);
    if ends && !quoted && !one_line && needs_lines(v) {
        let body = template::block(v)?;
        let pad = " ".repeat(if item { text_start(before) } else { 0 });
        let body = indented(&body, &pad);
        return one(if item && template::is_list(v) {
            format!("{open}\n{body}\n{}{pad}{CLOSE}", after(&body))
        } else if item {
            format!("{open}\n\n{body}\n\n{pad}{CLOSE}")
        } else {
            format!("{open}\n\n{body}\n\n{CLOSE}")
        });
    }
    first = first || m.kind == Kind::LineStart;
    let value = template::inline(v, At { first, one_line })?;
    if first {
        let value = if value.is_empty() {
            EMPTY.to_string()
        } else {
            value
        };
        let close = head.write("kept/end", Some(at), Some(&check(&value)));
        one(format!("{value}{close}"))
    } else {
        one(format!("{open}{value}{CLOSE}"))
    }
}

/// A blank line after a block that ends in HTML (`</details>`), which Markdown would read the line after
/// as part of: the closing marker would be in it, not a comment of its own.
fn after(body: &str) -> &'static str {
    let html = body
        .lines()
        .last()
        .is_some_and(|l| l.trim_start().starts_with('<'));
    if html {
        "\n"
    } else {
        ""
    }
}

fn needs_lines(v: &Value) -> bool {
    template::is_block(v) && !template::is_paragraph(v)
        || matches!(v, Value::Vector(xs) | Value::List(xs) if xs.iter().any(template::is_block))
}

fn indented(body: &str, pad: &str) -> String {
    let lines = body.lines().map(|l| {
        if l.is_empty() {
            String::new()
        } else {
            format!("{pad}{l}")
        }
    });
    lines.collect::<Vec<_>>().join("\n")
}

/// A pair as it's written. `inputs` is EDN text, or empty for none.
pub fn marker(action: &str, inputs: &str, at: Option<&str>, value: &str) -> String {
    let head = Head {
        id: action.into(),
        inputs: inputs.into(),
        ..Head::default()
    };
    format!("{}{value}{CLOSE}", head.write("kept", at, None))
}

/// A value that starts its line, as it's written: the closing marker names
/// the action, and checks the value. An empty value is a dash, since a comment
/// can't come first on a line.
pub fn line_start_marker(action: &str, inputs: &str, at: Option<&str>, value: &str) -> String {
    let value = if value.is_empty() { EMPTY } else { value };
    let head = Head {
        id: action.into(),
        inputs: inputs.into(),
        ..Head::default()
    };
    format!("{value}{}", head.write("kept/end", at, Some(&check(value))))
}

/// What an empty value at the start of a line is written as.
pub(crate) const EMPTY: &str = "\u{2014}";

/// Six letters from a value as it's written in Markdown. It reads the words
/// and not how they're formatted or wrapped, so an editor that writes `_x_`
/// for `*x*`, or moves a line break, doesn't look like an edit. It catches
/// accidents; it isn't a security check.
pub fn check(written: &str) -> String {
    letters(&words_of(written))
}

/// Six letters from `s`, to the last character.
pub(crate) fn letters(s: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.bytes() {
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

/// Elements whose tag begins an HTML block (CommonMark's list): what follows
/// is HTML, not Markdown, to the next blank line.
const HTML_BLOCKS: &str = " address article aside base basefont blockquote body caption center col \
colgroup dd details dialog dir div dl dt fieldset figcaption figure footer form frame frameset h1 h2 \
h3 h4 h5 h6 head header hr html iframe legend li link main menu menuitem nav noframes ol optgroup \
option p param search section summary table tbody td tfoot th thead title tr track ul ";
/// And those that run to their own closing tag.
const HTML_RAW: [&str; 4] = ["pre", "script", "style", "textarea"];

/// Whether the line `at` is on is in an HTML block, where Markdown isn't read.
fn in_html(text: &str, at: usize) -> bool {
    /// A block that's open: how deep in quotes it is, how far in, and what ends it.
    struct Open {
        quotes: usize,
        indent: usize,
        ends: Ends,
    }
    enum Ends {
        Blank,
        Raw,
        Comment,
        Fence(char, usize),
    }
    let end = line_from(text, at);
    let mut open: Option<Open> = None;
    // The paragraph the last line is of: the container it's in.
    let mut paragraph: Option<(usize, usize)> = None;
    let mut from = 0;
    loop {
        let to = text[from..].find('\n').map_or(text.len(), |n| from + n);
        let line = &text[from..to];
        let here = from >= end;
        // Still in what was open: its quotes and its list item's indent.
        if let Some(o) = &open {
            let within = inside(line, o.quotes, o.indent);
            let blank = line.trim_start_matches([' ', '\t', '>']).trim().is_empty();
            let ended = match (&o.ends, within) {
                (_, None) if !blank || o.quotes > 0 => true,
                (Ends::Blank, _) => blank,
                _ => false,
            };
            if ended {
                paragraph = None;
            } else {
                let html = !matches!(o.ends, Ends::Comment | Ends::Fence(..));
                if here {
                    return html;
                }
                let body = within.unwrap_or("");
                let closes = match &o.ends {
                    Ends::Blank => false,
                    Ends::Raw => closes_raw(body),
                    Ends::Comment => body.contains("-->"),
                    Ends::Fence(c, n) => fence(body).is_some_and(|(x, m)| {
                        x == *c && m >= *n && body.trim().chars().all(|y| y == x)
                    }),
                };
                if closes {
                    open = None;
                }
                from = to + 1;
                continue;
            }
        }
        let start = text_start(line);
        let marks = &line[..start];
        let body = line[start..].trim_end();
        let quotes = marks.matches('>').count();
        let after_quotes = marks.rfind('>').map_or(marks, |q| {
            let rest = &marks[q + 1..];
            rest.strip_prefix(' ').unwrap_or(rest)
        });
        let after_quotes = after_quotes.split('|').next().unwrap_or("");
        // A list item's text: its marker is indent to the lines under it.
        let listed = after_quotes.trim().is_empty();
        let indent = if listed {
            0
        } else {
            after_quotes.chars().count()
        };
        // Four spaces in is code, unless it's a paragraph's next line.
        let code = listed && after_quotes.len() > 3;
        let new_item = !listed;
        let mut began = None;
        if !marks.contains(['#', '|']) && !code {
            let in_paragraph =
                !new_item && paragraph.is_some_and(|(q, i)| inside(line, q, i).is_some());
            began = if body.starts_with("<!--") && !body.starts_with("<!--[") {
                Some(Ends::Comment)
            } else if let Some((c, n)) = fence(body) {
                Some(Ends::Fence(c, n))
            } else {
                html_block(body, in_paragraph).map(|raw| if raw { Ends::Raw } else { Ends::Blank })
            };
        }
        if here {
            return matches!(began, Some(Ends::Blank | Ends::Raw));
        }
        let text_line = !body.is_empty() && began.is_none() && !marks.contains('#') && !code;
        paragraph = match paragraph {
            Some(p) if text_line && !new_item && quotes <= p.0 => Some(p),
            _ => text_line.then_some((quotes, indent)),
        };
        open = match began {
            Some(Ends::Raw) if closes_raw(body) => None,
            Some(Ends::Comment) if body[4..].contains("-->") => None,
            Some(ends) => Some(Open {
                quotes,
                indent,
                ends,
            }),
            None => None,
        };
        from = to + 1;
    }
}

/// What a line says inside `quotes` quotes and `indent` in: nothing when it isn't.
fn inside(line: &str, quotes: usize, indent: usize) -> Option<&str> {
    let mut rest = line;
    for _ in 0..quotes {
        rest = rest.trim_start_matches(' ').strip_prefix('>')?;
        rest = rest.strip_prefix(' ').unwrap_or(rest);
    }
    let spaces = rest.len() - rest.trim_start_matches(' ').len();
    (spaces >= indent || rest.trim().is_empty()).then(|| &rest[indent.min(rest.len())..])
}

/// Whether a line begins an HTML block, and whether it's one that runs to a closing tag.
fn html_block(line: &str, in_paragraph: bool) -> Option<bool> {
    let rest = line.strip_prefix('<')?;
    let name_at = rest.strip_prefix('/').unwrap_or(rest);
    let n = name_at
        .bytes()
        .take_while(|b| b.is_ascii_alphanumeric() || *b == b'-')
        .count();
    let name = name_at[..n].to_ascii_lowercase();
    let after = name_at[n..].chars().next();
    if !name.starts_with(|c: char| c.is_ascii_alphabetic())
        || !(after.is_none_or(char::is_whitespace) || matches!(after, Some('>' | '/')))
    {
        return None;
    }
    if HTML_RAW.contains(&name.as_str()) && !rest.starts_with('/') {
        return Some(true);
    }
    if HTML_BLOCKS.contains(&format!(" {name} ")) {
        return Some(false);
    }
    // Any other tag, alone on a line that starts a paragraph.
    let alone = rest.ends_with('>') && !rest[..rest.len() - 1].contains(['<', '>']);
    (alone && !in_paragraph).then_some(false)
}

fn closes_raw(line: &str) -> bool {
    let line = line.to_ascii_lowercase();
    HTML_RAW.iter().any(|t| line.contains(&format!("</{t}>")))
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
    let comment = m.start + text[m.start..m.end].rfind("<!--").unwrap_or(0);
    let written = text[m.start..comment].trim_end();
    let written = if written.is_empty() { EMPTY } else { written };
    let close = m.head.write("kept/end", None, Some(&check(written)));
    let with = format!("{written}{close}");
    Ok(format!("{}{with}{}", &text[..m.start], &text[m.end..]))
}

/// How many lines a line-start value is looked for over.
const MAX_LINES: usize = 64;

/// `s` as Markdown that reads as `s`: punctuation escaped where it would mean
/// something, and each line break a hard break, so a value is always one
/// paragraph's text. `first`: it starts its line. `one_line`: breaks are spaces.
pub(crate) fn escaped(s: &str, first: bool, one_line: bool) -> String {
    fragment(s.trim(), first, one_line)
}

/// As `escaped`, for text with more either side of it: its outer spaces stay.
pub(crate) fn fragment(s: &str, first: bool, one_line: bool) -> String {
    let s = s
        .replace("\r\n", "\n")
        .replace(['\r', '\u{2028}', '\u{2029}', '\u{b}', '\u{c}'], "\n")
        .replace(
            [
                '\0', '\u{e000}', '\u{e001}', '\u{e002}', '\u{e003}', '\u{e004}', '\u{e005}',
            ],
            "",
        );
    let s = if first { s.trim_start() } else { &s };
    let split: Vec<&str> = s.split('\n').collect();
    let last = split.len() - 1;
    let lines: Vec<&str> = split
        .iter()
        .enumerate()
        .map(|(n, l)| {
            let l = if n > 0 { l.trim_start() } else { l };
            if n < last {
                l.trim_end()
            } else {
                l
            }
        })
        .collect();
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
                '\\' => true,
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
    /// A pair's opening, or a column's one marker.
    Open(&'a str),
    Close,
    /// The end of a value that starts its line.
    LineStart(&'a str),
    Other,
}

fn classify(body: &str) -> Comment<'_> {
    if let Some(rest) = body.strip_prefix("action") {
        if rest.starts_with(char::is_whitespace) {
            return Comment::Action(rest);
        }
    }
    let Some(inner) = body
        .trim()
        .strip_prefix('[')
        .and_then(|b| b.strip_suffix(']'))
    else {
        return Comment::Other;
    };
    let (word, rest) = inner.split_once(char::is_whitespace).unwrap_or((inner, ""));
    match (word, rest.trim().is_empty()) {
        ("kept/end", true) => Comment::Close,
        ("kept/end", false) => Comment::LineStart(inner),
        ("kept", false) => Comment::Open(inner),
        _ => Comment::Other,
    }
}

/// A line's depth in quotes, how many columns in its text starts after them,
/// and that text.
fn indent_of(line: &str) -> (usize, usize, &str) {
    let mut rest = line;
    let mut quotes = 0;
    loop {
        let inner = rest.trim_start_matches(' ');
        match inner.strip_prefix('>') {
            Some(after) if rest.len() - inner.len() < 4 => {
                quotes += 1;
                rest = after.strip_prefix(' ').unwrap_or(after);
            }
            _ => break,
        }
    }
    let mut columns = 0;
    for (at, c) in rest.char_indices() {
        match c {
            ' ' => columns += 1,
            '\t' => columns += 4 - columns % 4,
            _ => return (quotes, columns, &rest[at..]),
        }
    }
    (quotes, columns, "")
}

/// How far in a list item's own text is from where its marker starts.
fn list_text_at(body: &str) -> Option<usize> {
    let digits = body.chars().take_while(char::is_ascii_digit).count();
    let marker = if (1..=9).contains(&digits) && body[digits..].starts_with(['.', ')']) {
        digits + 1
    } else if digits == 0 && body.starts_with(['-', '*', '+']) {
        1
    } else {
        return None;
    };
    let after = &body[marker..];
    let spaces = after.len() - after.trim_start_matches(' ').len();
    match spaces {
        0 if !after.is_empty() => None,
        1..=4 => Some(marker + spaces),
        _ => Some(marker + 1),
    }
}

/// Whether the line starting at `at` is in an indented code block: four columns
/// past the text of whatever holds it, and not a paragraph's next line.
fn in_indented_code(text: &str, at: usize) -> bool {
    let line = text[at..].split('\n').next().unwrap_or("");
    let (quotes, columns, _) = indent_of(line);
    if columns < 4 {
        return false;
    }
    // The list item that holds the line, if one does: how far in its text is.
    let before = || text[..at].lines().rev().map(indent_of);
    let mut least = columns;
    let mut held = 0;
    for (q, c, body) in before() {
        if q != quotes {
            break;
        }
        if body.is_empty() {
            continue;
        }
        match list_text_at(body) {
            Some(to) if c + to <= least => {
                held = c + to;
                break;
            }
            None if c == 0 => break,
            _ => least = least.min(c),
        }
    }
    let code = held + 4;
    if columns < code {
        return false;
    }
    // A paragraph runs on however far in its next line is: there's code only
    // after a blank line, a heading or a fence, or at the start.
    for (q, c, body) in before() {
        if q != quotes || body.is_empty() {
            return true;
        }
        if c < code {
            return body.starts_with('#') || fence(body).is_some();
        }
    }
    true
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
    // A backtick fence's info string has no backticks: that's a code span.
    let opens = c == '~' || !rest[n..].contains('`');
    (n >= 3 && opens).then_some((c, n))
}

/// A kept value found in a document, or why it couldn't be read.
#[allow(clippy::too_many_arguments)]
fn add(
    doc: &mut Doc,
    marked: &mut Vec<Marked>,
    head: Head,
    value: String,
    (start, end): (usize, usize),
    kind: Kind,
    (edited, apart, row_place): (bool, bool, bool),
    cell: Option<(usize, usize)>,
    row: &[(Value, Value)],
    marker: &str,
) {
    let inputs = match (head.inputs.is_empty(), row.is_empty()) {
        (true, true) => Ok(Value::Nil),
        (true, false) => Ok(Value::Map(row.to_vec())),
        (false, _) => read(&unescape_comment(&head.inputs)).map(|v| match v {
            Value::Map(mut m) if !row.is_empty() => {
                m.extend(
                    row.iter()
                        .filter(|(k, _)| !m.iter().any(|(o, _)| o == k))
                        .cloned()
                        .collect::<Vec<_>>(),
                );
                Value::Map(m)
            }
            v => v,
        }),
    };
    match inputs {
        Ok(inputs) => marked.push(Marked {
            place: Place {
                key: format!("m:{}", marked.len()),
                action: head.id.clone(),
                inputs,
                at: head.at.clone(),
                value: Value::Str(value),
                from: None,
                edited,
                apart,
                row: row_place,
                cell,
                marker: marker.to_string(),
            },
            head,
            start,
            end,
            kind,
        }),
        Err(e) => doc.problems.push(
            Problem::new(
                head.id,
                format!("a kept marker's inputs can't be read: {e}"),
            )
            .at(marker),
        ),
    }
}

/// A row's cells, each from bar to bar.
fn cells(line: &str, at: usize) -> Vec<(usize, usize)> {
    let mut bars = Vec::new();
    let mut skip = false;
    for (i, c) in line.char_indices() {
        match c {
            _ if skip => skip = false,
            '\\' => skip = true,
            '|' => bars.push(i),
            _ => {}
        }
    }
    let body = line.trim_end();
    let mut edges = Vec::new();
    if !line.trim_start().starts_with('|') {
        edges.push(0);
    }
    edges.extend(bars.iter().map(|b| b + 1));
    let mut out = Vec::new();
    for (n, from) in edges.iter().enumerate() {
        let to = edges.get(n + 1).map_or(body.len(), |e| e - 1);
        if n + 1 == edges.len() && body.ends_with('|') && *from >= body.len() {
            break;
        }
        out.push((at + from, at + to.max(*from)));
    }
    out
}

/// The cells one marker under a table fills: where each is in the text, its
/// column and row (the headings' is 0), and the rest of its row.
#[allow(clippy::type_complexity)]
fn column(
    text: &str,
    head: &Head,
    marker: usize,
) -> Result<Vec<((usize, usize), (usize, usize), Vec<(Value, Value)>)>, String> {
    let word = |name: &str| -> Result<Option<String>, String> {
        match head.setting(name).map(|s| read(&unescape_comment(s))) {
            None => Ok(None),
            Some(Ok(Value::Str(s))) => Ok(Some(s)),
            Some(_) => Err(format!(":{name} is text, like \"Guests\"")),
        }
    };
    let name = word("column")?.unwrap_or_default();
    let row = word("row")?;
    // The table's lines, from the marker up.
    let mut lines: Vec<(usize, &str)> = Vec::new();
    let mut to = line_from(text, marker);
    while to > 0 {
        let from = line_from(text, to - 1);
        let line = &text[from..to - 1];
        let bar = outside_comments(line).replace("\\|", "").contains('|');
        if !bar && !(lines.is_empty() && line.trim().is_empty()) {
            break;
        }
        if bar {
            lines.insert(0, (from, line));
        }
        to = from;
    }
    let rule =
        |l: &str| l.contains('-') && l.chars().all(|c| matches!(c, '|' | '-' | ':' | ' ' | '\t'));
    if lines.len() < 2 || !rule(lines[1].1) {
        return Err(format!(
            "there's no table above the marker for column {name:?}"
        ));
    }
    let said = |(a, b): (usize, usize)| unescaped(text[a..b].trim());
    let names: Vec<String> = cells(lines[0].1, lines[0].0)
        .into_iter()
        .map(said)
        .collect();
    let Some(n) = names.iter().position(|h| *h == name) else {
        return Err(match closest(&name, &names).first() {
            Some(c) => format!("there's no column called {name:?}. Did you mean {c:?}?"),
            None => format!(
                "there's no column called {name:?}. This table's columns: {}",
                names
                    .iter()
                    .map(|n| format!("{n:?}"))
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        });
    };
    let mut out = Vec::new();
    for (i, (from, line)) in lines[2..].iter().enumerate() {
        let cs = cells(line, *from);
        let Some(cell) = cs.get(n).copied() else {
            continue;
        };
        if row
            .as_ref()
            .is_some_and(|r| cs.first().map(|c| said(*c)).as_ref() != Some(r))
        {
            continue;
        }
        let of_row = names
            .iter()
            .zip(&cs)
            .enumerate()
            .filter(|(i, _)| *i != n)
            .map(|(_, (h, c))| {
                let key = if !h.is_empty()
                    && h.chars().all(|c| c.is_alphanumeric() || "-_".contains(c))
                    && !h.starts_with(|c: char| c.is_ascii_digit())
                {
                    Value::Keyword(h.clone())
                } else {
                    Value::Str(h.clone())
                };
                (key, Value::Str(said(*c)))
            });
        out.push((cell, (n, i + 1), of_row.collect()));
    }
    match row {
        Some(r) if out.is_empty() => Err(format!("there's no row called {r:?}")),
        _ => Ok(out),
    }
}

fn scan(text: &str) -> (Doc, Vec<Marked>) {
    let (doc, marked, _) = scan_blocks(text);
    (doc, marked)
}

/// An action's comment in a document's text: where it is, and what it defines.
pub(crate) struct Block {
    pub start: usize,
    pub end: usize,
    pub id: String,
    pub edn: String,
}

/// The action comments of `text` that define an action: the first of each id.
pub(crate) fn blocks(text: &str) -> Vec<Block> {
    scan_blocks(text).2
}

fn scan_blocks(text: &str) -> (Doc, Vec<Marked>, Vec<Block>) {
    let mut blocks: Vec<Block> = Vec::new();
    let mut doc = Doc::default();
    let mut marked: Vec<Marked> = Vec::new();
    // An opening marker waiting for its close: where it starts, where its value starts, its parts.
    let mut open: Option<(usize, usize, Head)> = None;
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
            if line.contains("<!--") && in_indented_code(text, i) {
                i = (end + 1).min(text.len());
                continue;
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
                        Ok(a) if doc.action(&a.id).is_some() => doc.problems.push(Problem::new(
                            a.id.clone(),
                            format!(
                                "this document defines {} twice; the first one is used",
                                a.id
                            ),
                        )),
                        Ok(a) => {
                            blocks.push(Block {
                                start,
                                end,
                                id: a.id.clone(),
                                edn: edn.trim().to_string(),
                            });
                            doc.actions.push(Defined {
                                id: a.id,
                                edn: edn.trim().to_string(),
                            })
                        }
                        Err(e) => doc.problems.push(Problem::new(
                            edn.trim().chars().take(40).collect::<String>(),
                            e.to_string(),
                        )),
                    }
                }
                Comment::Open(inner) | Comment::LineStart(inner) => {
                    let head = match Head::read(inner) {
                        Ok(h) => h,
                        Err(message) => {
                            doc.problems.push(
                                Problem::new(
                                    inner.chars().take(40).collect::<String>(),
                                    format!("a kept marker can't be read: {message}"),
                                )
                                .at(&text[start..end]),
                            );
                            i = end;
                            continue;
                        }
                    };
                    if let Some((from, value_from, was)) = open.take() {
                        doc.problems.push(
                            Problem::new(
                                was.id,
                                format!("this kept marker has no {CLOSE} before the next one"),
                            )
                            .at(&text[from..value_from]),
                        );
                    }
                    if inner.starts_with("kept/end") {
                        let (from, edited) = line_start_value(text, start, head.check.as_deref());
                        let value = match text[from..start].trim() {
                            EMPTY => String::new(),
                            v => unescaped(v),
                        };
                        let at = (from, end);
                        let in_row = where_it_is(text, from, end).2;
                        add(
                            &mut doc,
                            &mut marked,
                            head,
                            value,
                            at,
                            Kind::LineStart,
                            (edited, in_row, in_row),
                            None,
                            &[],
                            &text[start..end],
                        );
                    } else if head.setting("column").is_some() {
                        match column(text, &head, start) {
                            Ok(cells) => {
                                for ((a, b), cell, row) in cells {
                                    let value = unescaped(text[a..b].trim());
                                    let kind = Kind::Cell(a, b);
                                    add(
                                        &mut doc,
                                        &mut marked,
                                        head.clone(),
                                        value,
                                        (start, end),
                                        kind,
                                        (false, true, true),
                                        Some(cell),
                                        &row,
                                        &text[start..end],
                                    );
                                }
                            }
                            Err(message) => doc
                                .problems
                                .push(Problem::new(head.id, message).at(&text[start..end])),
                        }
                    } else {
                        open = Some((start, end, head));
                    }
                }
                Comment::Close => {
                    if let Some((from, value_from, head)) = open.take() {
                        let value = unescaped(text[value_from..start].trim_matches('\n'));
                        let (first, _, in_row) = where_it_is(text, from, end);
                        add(
                            &mut doc,
                            &mut marked,
                            head,
                            value,
                            (from, end),
                            Kind::Pair(value_from),
                            // First in its line and over several: its marker has a line of its own.
                            (
                                false,
                                in_row || (first && text[from..end].contains('\n')),
                                in_row,
                            ),
                            None,
                            &[],
                            &text[from..value_from],
                        );
                    }
                }
                Comment::Other => {}
            }
            i = end;
            continue;
        }
        i += c.len_utf8();
    }
    if let Some((from, value_from, head)) = open {
        doc.problems.push(
            Problem::new(head.id, format!("this kept marker has no {CLOSE} after it"))
                .at(&text[from..value_from]),
        );
    }
    doc.places = marked.iter().map(|m| m.place.clone()).collect();
    (doc, marked, blocks)
}
