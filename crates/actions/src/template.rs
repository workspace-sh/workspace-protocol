//! Templates: how a kept value is shown in Markdown (`docs/actions/templates.md`).
//!
//! A template is an EDN form, evaluated with the action's value in scope and
//! nothing to ask with. Its result is Hiccup, the popular way to write markup
//! as EDN: `[:tag {attributes} children…]`. Text in it is only ever text;
//! only tags format. This writes it as GitHub Flavoured Markdown.

use workspace_edn::Value;

use crate::action::closest;
use crate::markdown::{escaped, fragment, plain_text};

const INLINE: &[&str] = &[
    "span", "strong", "em", "del", "sub", "sup", "ins", "code", "a", "img", "br", "clock",
];
const BLOCK: &[&str] = &[
    "p",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "ul",
    "ol",
    "li",
    "blockquote",
    "pre",
    "table",
    "tr",
    "th",
    "td",
    "details",
    "summary",
    "hr",
    "div",
];
/// Words kept for later, so an action that uses one fails today rather than
/// showing something else.
const RESERVED: &[&str] = &["math", "footnote", "embed"];

type R<T> = Result<T, String>;

/// Where inline text is being written.
#[derive(Clone, Copy, Default)]
pub struct At {
    /// It starts its line.
    pub first: bool,
    /// It has to stay on one line: a heading or a table row.
    pub one_line: bool,
}

struct El<'a> {
    tag: &'a str,
    attrs: &'a [(Value, Value)],
    kids: Vec<&'a Value>,
}

impl El<'_> {
    fn attr(&self, name: &str) -> Option<&Value> {
        self.attrs
            .iter()
            .find(|(k, _)| matches!(k, Value::Keyword(k) if k == name))
            .map(|(_, v)| v)
    }
    fn text(&self, name: &str) -> Option<String> {
        self.attr(name).map(plain_text)
    }
    fn on(&self, name: &str) -> bool {
        self.attr(name) == Some(&Value::Bool(true))
    }
    /// An attribute named by a keyword or a string: `:note`, `"note"`.
    fn word(&self, name: &str) -> Option<String> {
        match self.attr(name)? {
            Value::Keyword(k) => Some(k.clone()),
            v => Some(plain_text(v)),
        }
    }
}

fn items(v: &Value) -> Option<&[Value]> {
    match v {
        Value::Vector(xs) | Value::List(xs) => Some(xs),
        _ => None,
    }
}

/// Children, with nil and false left out and lists of them (a `for`) opened up.
fn spread<'a>(xs: &'a [Value], out: &mut Vec<&'a Value>) {
    for x in xs {
        match x {
            Value::Nil | Value::Bool(false) => {}
            Value::Vector(v) if !matches!(v.first(), Some(Value::Keyword(_))) => spread(v, out),
            Value::List(v) => spread(v, out),
            _ => out.push(x),
        }
    }
}

fn el(v: &Value) -> R<Option<El<'_>>> {
    let Some([Value::Keyword(tag), rest @ ..]) = items(v) else {
        return Ok(None);
    };
    if RESERVED.contains(&tag.as_str()) {
        return Err(format!(":{tag} isn't supported yet"));
    }
    if !INLINE.contains(&tag.as_str()) && !BLOCK.contains(&tag.as_str()) {
        let known: Vec<String> = INLINE.iter().chain(BLOCK).map(|s| s.to_string()).collect();
        let near = closest(tag, &known);
        return Err(match near.first() {
            Some(n) => format!("there is no :{tag}. Did you mean :{n}?"),
            None => format!("there is no :{tag}"),
        });
    }
    let (attrs, rest): (&[(Value, Value)], _) = match rest {
        [Value::Map(m), rest @ ..] => (m, rest),
        rest => (&[], rest),
    };
    let mut kids = Vec::new();
    spread(rest, &mut kids);
    Ok(Some(El { tag, attrs, kids }))
}

/// Whether `v` is Hiccup that needs lines of its own.
pub fn is_block(v: &Value) -> bool {
    matches!(el(v), Ok(Some(e)) if BLOCK.contains(&e.tag))
}

/// Whether `v` is one paragraph, or a list.
pub fn is_paragraph(v: &Value) -> bool {
    matches!(el(v), Ok(Some(e)) if e.tag == "p")
}
pub fn is_list(v: &Value) -> bool {
    matches!(el(v), Ok(Some(e)) if e.tag == "ul" || e.tag == "ol")
}

/// The longest an `:id` may be.
const ID_CHARS: usize = 64;

/// The `:id` that names an element a person can tap.
fn id_of(e: &El) -> R<Option<String>> {
    let Some(id) = e.word("id").filter(|_| e.attr("id") != Some(&Value::Nil)) else {
        return Ok(None);
    };
    if e.tag == "a" {
        return Err("a tap on :a follows its link, so it can't have an :id".into());
    }
    let ok = |c: char| c.is_ascii_alphanumeric() || "-_.:".contains(c);
    if id.is_empty() || id.len() > ID_CHARS || !id.chars().all(ok) {
        return Err(format!(
            "{id:?} can't be an :id: it's 1 to {ID_CHARS} letters, digits, -, _, . or :"
        ));
    }
    Ok(Some(id))
}

/// The longest an `:aria-label` may be; the rest is cut.
const SPOKEN_CHARS: usize = 80;

/// What a part is called by a screen reader, when its text doesn't say: a
/// square's row and column. Plain text, and only a part has one.
fn spoken_of(e: &El) -> R<Option<String>> {
    let Some(v) = e.attr("aria-label").filter(|v| **v != Value::Nil) else {
        return Ok(None);
    };
    if id_of(e)?.is_none() {
        return Err("an :aria-label is for a part, so its element needs an :id".into());
    }
    Ok(one_line(&plain_text(v), SPOKEN_CHARS))
}

/// `text` as one line of plain text, cut at `most` characters. `None` when
/// nothing in it can be seen. What reorders the text around it is left out.
pub fn one_line(text: &str, most: usize) -> Option<String> {
    let kept: String = text
        .chars()
        .filter(|c| !matches!(c, '\u{200e}' | '\u{200f}' | '\u{061c}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let line = kept.split_whitespace().collect::<Vec<_>>().join(" ");
    let cut = match line.char_indices().nth(most) {
        None => line,
        Some(_) => {
            let head: String = line.chars().take(most - 1).collect();
            format!("{}…", head.trim_end())
        }
    };
    (!cut.is_empty()).then_some(cut)
}

/// An element's `id` and what it's called, as HTML writes them, or nothing.
fn name_of(e: &El) -> R<String> {
    let mut out = String::new();
    if let Some(id) = id_of(e)? {
        out.push_str(&format!(" id=\"{id}\""));
    }
    if let Some(said) = spoken_of(e)? {
        // A bar would end a Markdown table's cell, even here.
        let said = html_text(&said).replace('|', "&#124;");
        out.push_str(&format!(" aria-label=\"{said}\""));
    }
    Ok(out)
}

/// Every `:id` in `v` is well formed and used once, so a tap names one element.
fn check_ids(v: &Value, seen: &mut std::collections::HashSet<String>) -> R<()> {
    match el(v) {
        Ok(Some(e)) => {
            if let Some(id) = id_of(&e)? {
                if seen.contains(&id) {
                    return Err(format!("two elements have the :id {id:?}"));
                }
                seen.insert(id);
            }
            e.kids.iter().try_for_each(|k| check_ids(k, seen))
        }
        _ => items(v)
            .unwrap_or(&[])
            .iter()
            .try_for_each(|k| check_ids(k, seen)),
    }
}

/// How many pictures `v` has.
fn pictures(v: &Value) -> usize {
    match el(v) {
        Ok(Some(e)) => {
            usize::from(e.tag == "img") + e.kids.iter().map(|k| pictures(k)).sum::<usize>()
        }
        _ => items(v).unwrap_or(&[]).iter().map(pictures).sum(),
    }
}

/// What holds of a whole value before any of it is written.
fn check(v: &Value) -> R<()> {
    let most = crate::totals::PICTURES;
    if pictures(v) > most {
        return Err(format!("one value shows at most {most} pictures"));
    }
    check_ids(v, &mut Default::default())
}

/// Whether `v` has a clock, which only a value drawn live can count.
pub fn counts(v: &Value) -> bool {
    match el(v) {
        Ok(Some(e)) => e.tag == "clock" || e.kids.iter().any(|k| counts(k)),
        _ => items(v).unwrap_or(&[]).iter().any(counts),
    }
}

/// `[:clock {:from t}]`: the time since `t`, which the app counts.
fn clock(e: &El) -> R<String> {
    let from = e
        .text("from")
        .filter(|t| crate::markdown::is_time(t))
        .ok_or(":clock needs {:from \"2026-12-30T18:00:00Z\"}")?;
    Ok(format!(
        "<time datetime=\"{}\" data-count=\"up\">0:00</time>",
        html_text(&from)
    ))
}

/// A size as HTML takes it: whole pixels, or a percentage.
fn size(e: &El, name: &str) -> R<Option<String>> {
    let Some(v) = e.attr(name).filter(|v| **v != Value::Nil) else {
        return Ok(None);
    };
    let t = plain_text(v);
    let digits = t.strip_suffix('%').unwrap_or(&t);
    let fits = digits.len() <= 4 && digits.parse::<u32>().is_ok_and(|n| n > 0);
    if !fits || !digits.chars().all(|c| c.is_ascii_digit()) {
        return Err(format!(
            "{name} is whole pixels, or like \"50%\", not {t:?}"
        ));
    }
    Ok(Some(t))
}

/// One of `words`, as an attribute.
fn one_of(e: &El, name: &str, words: &[&str]) -> R<Option<String>> {
    let Some(w) = e.word(name).filter(|_| e.attr(name) != Some(&Value::Nil)) else {
        return Ok(None);
    };
    if !words.contains(&w.as_str()) {
        return Err(format!("{name} is {}, not {w:?}", words.join(", ")));
    }
    Ok(Some(w))
}

/// The most rows or columns one cell may cover, and the most places a table
/// that's laid out may have, counting every one its cells cover: a few bytes
/// can't ask for a grid no screen could draw. For raising if a board needs it.
const SPAN: usize = 50;
const PLACES: usize = 2_500;

/// How many rows or columns a cell covers, when it says.
fn span(e: &El, name: &str) -> R<Option<usize>> {
    let Some(v) = e.attr(name).filter(|v| **v != Value::Nil) else {
        return Ok(None);
    };
    match plain_text(v).parse::<usize>() {
        Ok(n) if (1..=SPAN).contains(&n) => Ok(Some(n)),
        _ => Err(format!("{name} is a whole number from 1 to {SPAN}")),
    }
}

/// Fails when a table has more places than `PLACES`: its widest row, cells
/// reaching down into it included, by its rows.
fn check_places(e: &El) -> R<()> {
    let mut across: Vec<usize> = Vec::new();
    for (n, r) in e.kids.iter().enumerate() {
        let Some(r) = el(r)? else { continue };
        across.resize(across.len().max(n + 1), 0);
        for c in &r.kids {
            let (wide, tall) = match el(c)? {
                Some(c) => (span(&c, "colspan")?, span(&c, "rowspan")?),
                None => (None, None),
            };
            let end = n + tall.unwrap_or(1);
            across.resize(across.len().max(end), 0);
            for row in &mut across[n..end] {
                *row += wide.unwrap_or(1);
            }
        }
        let widest = across.iter().max().copied().unwrap_or(0);
        if widest.saturating_mul(across.len()) > PLACES {
            return Err(format!(
                "a table with sized or named cells has at most {PLACES} places"
            ));
        }
    }
    Ok(())
}

/// An element's own attributes, as HTML writes them. Nothing else it's given
/// is written: no style, class or script.
fn attributes(e: &El) -> R<String> {
    let mut out = name_of(e)?;
    let mut put = |name: &str, v: Option<String>| {
        if let Some(v) = v {
            out.push_str(&format!(" {name}=\"{v}\""));
        }
    };
    let cell = e.tag == "td" || e.tag == "th";
    if cell || e.tag == "div" || e.tag == "table" {
        put("width", size(e, "width")?);
        put("align", one_of(e, "align", &["left", "center", "right"])?);
    }
    if cell {
        put("height", size(e, "height")?);
        put("valign", one_of(e, "valign", &["top", "middle", "bottom"])?);
        for name in ["colspan", "rowspan"] {
            put(name, span(e, name)?.map(|n| n.to_string()));
        }
    }
    Ok(out)
}

/// `v` within a line. A list there is its items joined by commas.
pub fn inline(v: &Value, at: At) -> R<String> {
    check(v)?;
    Ok(edges(&emphasised(&inline_parts(v, at)?)).1.to_string())
}

/// `v` within a line of an HTML block, where Markdown isn't read: the same
/// words and formatting, as HTML. It never breaks the line, since a blank one
/// would end the block.
pub fn inline_html(v: &Value) -> R<String> {
    check(v)?;
    html_line(v)
}

fn html_line(v: &Value) -> R<String> {
    let t = html_parts(v)?;
    let mut t = t.trim();
    while let Some(r) = t
        .strip_prefix("<br>")
        .or_else(|| t.strip_suffix("<br>"))
        .map(str::trim)
    {
        t = r;
    }
    Ok(t.to_string())
}

/// Text as HTML's text, or an attribute's.
fn html_text(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_control() || *c == '\n')
        .map(|c| match c {
            '&' => "&amp;".to_string(),
            '<' => "&lt;".to_string(),
            '>' => "&gt;".to_string(),
            '"' => "&quot;".to_string(),
            c => c.to_string(),
        })
        .collect()
}

/// `written`, with the name `name_of` gives, so a tap on it can be told from one beside it.
fn named(name: &str, written: String) -> String {
    match name {
        "" => written,
        name => format!("<span{name}>{written}</span>"),
    }
}

fn html_parts(v: &Value) -> R<String> {
    let name = el(v)?.map(|e| name_of(&e)).transpose()?;
    Ok(named(&name.unwrap_or_default(), html_unnamed(v)?))
}

fn html_unnamed(v: &Value) -> R<String> {
    let every = |kids: &[&Value], between: &str| -> R<String> {
        let parts: R<Vec<String>> = kids.iter().map(|k| html_parts(k)).collect();
        Ok(parts?.join(between))
    };
    let Some(e) = el(v)? else {
        if let Some(xs) = items(v).filter(|xs| xs.iter().any(|x| items(x).is_some())) {
            let mut kids = Vec::new();
            spread(xs, &mut kids);
            return every(&kids, ", ");
        }
        let s = plain_text(v)
            .replace("\r\n", "\n")
            .replace(['\r', '\u{2028}', '\u{2029}'], "\n");
        // The space is for a reader that leaves the tag out: HTML doesn't show it.
        return Ok(html_text(&s).replace('\n', " <br>"));
    };
    let one_line = |s: String| html_text(&s).replace('\n', " ");
    Ok(match e.tag {
        "span" | "li" | "p" => every(&e.kids, "")?,
        tag @ ("strong" | "em" | "del" | "sub" | "sup" | "ins" | "code") => {
            let t = every(&e.kids, "")?;
            if t.trim().is_empty() {
                t
            } else {
                format!("<{tag}>{t}</{tag}>")
            }
        }
        "br" => " <br>".into(),
        "clock" => clock(&e)?,
        "a" => {
            let to = html_address(&e.text("href").ok_or(":a needs {:href address}")?)?;
            format!("<a href=\"{to}\">{}</a>", every(&e.kids, "")?)
        }
        "img" => {
            let to = html_address(&e.text("src").ok_or(":img needs {:src file}")?)?;
            let alt = one_line(e.text("alt").unwrap_or_default());
            format!("<img src=\"{to}\" alt=\"{alt}\">")
        }
        "ul" | "ol" => every(&e.kids, ", ")?,
        tag => return Err(format!(":{tag} needs lines of its own")),
    })
}

fn html_address(to: &str) -> R<String> {
    address(to)?;
    Ok(html_text(to.trim()).replace('\n', ""))
}

/// Emphasis, while a line is put together: where it opens and closes, by the
/// tag. `emphasised` then writes it, knowing what's either side.
const EMPHASIS: [(&str, &str, char, char); 3] = [
    ("strong", "**", '\u{e000}', '\u{e001}'),
    ("em", "*", '\u{e002}', '\u{e003}'),
    ("del", "~~", '\u{e004}', '\u{e005}'),
];

/// Emphasis written as Markdown where Markdown reads it as such, and as HTML's
/// own tags where it doesn't: `**` can't open between a letter and a bracket.
fn emphasised(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    let kind = |c: char| EMPHASIS.iter().position(|e| e.2 == c || e.3 == c);
    let mut html = vec![false; chars.len()];
    let mut open: Vec<usize> = Vec::new();
    for (i, &c) in chars.iter().enumerate() {
        let Some(k) = kind(c) else { continue };
        if EMPHASIS[k].2 == c {
            open.push(i);
            continue;
        }
        let Some(o) = open.pop() else { continue };
        let word = |c: Option<&char>| c.is_some_and(|c| c.is_alphanumeric());
        let text = |c: &&char| kind(**c).is_none();
        let first = chars[o + 1..i].iter().find(text);
        let last = chars[o + 1..i].iter().rev().find(text);
        let before = chars[..o].iter().rev().find(text);
        let after = chars[i + 1..].iter().find(text);
        let fits = (word(first) || !word(before)) && (word(last) || !word(after));
        // Beside other emphasis the marks would run together.
        let closes = |c: &char| EMPHASIS.iter().any(|e| e.3 == *c);
        let opens = |c: &char| EMPHASIS.iter().any(|e| e.2 == *c);
        let beside = o > 0 && closes(&chars[o - 1]) || chars.get(i + 1).is_some_and(opens);
        if !fits || beside {
            html[o] = true;
            html[i] = true;
        }
    }
    let mut out = String::with_capacity(s.len());
    for (i, &c) in chars.iter().enumerate() {
        match kind(c) {
            None => out.push(c),
            Some(k) => {
                let (tag, mark, opens, _) = EMPHASIS[k];
                match (html[i], c == opens) {
                    (false, _) => out.push_str(mark),
                    (true, true) => out.push_str(&format!("<{tag}>")),
                    (true, false) => out.push_str(&format!("</{tag}>")),
                }
            }
        }
    }
    out
}

/// Spaces and line breaks at the ends of emphasis, taken out of it.
fn edges(t: &str) -> (bool, &str, bool) {
    let mut core = t;
    while let Some(r) = core
        .strip_prefix("\\\n")
        .or_else(|| core.strip_prefix([' ', '\t']))
    {
        core = r;
    }
    let left = core.len() < t.len();
    let before = core.len();
    loop {
        let r = core.strip_suffix([' ', '\t']).or_else(|| {
            core.strip_suffix("\\\n")
                .filter(|r| (r.len() - r.trim_end_matches('\\').len()) % 2 == 0)
        });
        match r {
            Some(r) => core = r,
            None => return (left, core, core.len() < before),
        }
    }
}

fn inline_parts(v: &Value, at: At) -> R<String> {
    let name = el(v)?.map(|e| name_of(&e)).transpose()?.unwrap_or_default();
    if name.is_empty() {
        return inline_unnamed(v, at);
    }
    let t = inline_unnamed(v, At { first: false, ..at })?;
    let (l, core, r) = edges(&t);
    let gap = |on: bool| if on { " " } else { "" };
    Ok(format!(
        "{}{}{}",
        gap(l),
        named(&name, core.to_string()),
        gap(r)
    ))
}

fn inline_unnamed(v: &Value, at: At) -> R<String> {
    let Some(e) = el(v)? else {
        if let Some(xs) = items(v).filter(|xs| xs.iter().any(|x| items(x).is_some())) {
            let mut kids = Vec::new();
            spread(xs, &mut kids);
            return joined(&kids, at);
        }
        return Ok(fragment(&plain_text(v), at.first, at.one_line));
    };
    let inner = At { first: false, ..at };
    let wrap = |open: &str, close: &str| -> R<String> {
        let t = all(&e.kids, at)?;
        let (l, core, r) = edges(&t);
        if core.is_empty() {
            return Ok(if l || r { " ".into() } else { String::new() });
        }
        let gap = |on: bool| if on { " " } else { "" };
        Ok(format!("{}{open}{core}{close}{}", gap(l), gap(r)))
    };
    let em = |tag: &str| {
        let e = EMPHASIS.iter().find(|e| e.0 == tag).unwrap_or(&EMPHASIS[0]);
        (e.2.to_string(), e.3.to_string())
    };
    match e.tag {
        "span" => all(&e.kids, at),
        tag @ ("strong" | "em" | "del") => {
            let (o, c) = em(tag);
            wrap(&o, &c)
        }
        "sub" => wrap("<sub>", "</sub>"),
        "sup" => wrap("<sup>", "</sup>"),
        "ins" => wrap("<ins>", "</ins>"),
        "br" => Ok(if at.one_line { " " } else { "\\\n" }.into()),
        "clock" => clock(&e),
        "code" => Ok(code(&e.kids, at.one_line)),
        "a" => {
            let to = address(&e.text("href").ok_or(":a needs {:href address}")?)?;
            Ok(format!("[{}]({to})", all(&e.kids, inner)?))
        }
        "img" => {
            let to = address(&e.text("src").ok_or(":img needs {:src file}")?)?;
            let alt = escaped(&e.text("alt").unwrap_or_default(), false, true);
            Ok(format!("![{alt}]({to})"))
        }
        "ul" | "ol" => {
            let kids: Vec<&Value> = e.kids.clone();
            joined(&kids, at)
        }
        "li" | "p" => all(&e.kids, at),
        tag => Err(format!(":{tag} needs lines of its own")),
    }
}

fn joined(kids: &[&Value], at: At) -> R<String> {
    let mut out = Vec::new();
    for (n, k) in kids.iter().enumerate() {
        let at = At {
            first: at.first && n == 0,
            ..at
        };
        out.push(inline_parts(k, at)?);
    }
    Ok(out.join(", "))
}

fn all(kids: &[&Value], at: At) -> R<String> {
    let mut out = String::new();
    for k in kids {
        let here = At {
            first: at.first && out.is_empty(),
            ..at
        };
        out.push_str(&inline_parts(k, here)?);
    }
    Ok(out)
}

/// Text in a code span: a fence longer than any run of backticks in it.
fn code(kids: &[&Value], one_line: bool) -> String {
    let t: String = kids.iter().map(|k| plain_text(k)).collect();
    let mut t = t.replace(['\n', '\r'], " ").replace("<!--", "< !--");
    if t.trim().is_empty() {
        return String::new();
    }
    if one_line {
        t = t.replace('|', "\\|");
    }
    let fence = "`".repeat(longest_run(&t) + 1);
    let pad = if t.starts_with('`') || t.ends_with('`') || t.starts_with(' ') && t.ends_with(' ') {
        " "
    } else {
        ""
    };
    format!("{fence}{pad}{t}{pad}{fence}")
}

fn longest_run(t: &str) -> usize {
    t.split(|c| c != '`').map(str::len).max().unwrap_or(0)
}

/// Where a link or an image may point: the web, an email address, or a file.
fn address(to: &str) -> R<String> {
    let scheme = to.split(['/', '?', '#']).next().unwrap_or("");
    let allowed = match scheme.split_once(':') {
        None => true,
        Some((s, _)) => ["http", "https", "mailto"].contains(&s.to_ascii_lowercase().as_str()),
    };
    if !allowed || to.trim().is_empty() || to.starts_with("//") {
        return Err(format!(
            "{to:?} isn't a web address, an email address or a file"
        ));
    }
    let mut out = String::new();
    for c in to.chars() {
        match c {
            ' ' | '(' | ')' | '<' | '>' | '\\' | '"' | '|' | '`' | '*' | '_' | '[' | ']' | '~'
            | '&'
                if c != '_' && c != '&' && c != '~' =>
            {
                out.push_str(&format!("%{:02X}", c as u32));
            }
            c if c.is_control() => return Err("an address can't have control characters".into()),
            c => out.push(c),
        }
    }
    Ok(out)
}

/// `v` on lines of its own.
pub fn block(v: &Value) -> R<String> {
    check(v)?;
    Ok(emphasised(&block_parts(v)?))
}

/// Children as a whole line: nothing hangs off its ends.
fn line(kids: &[&Value], at: At) -> R<String> {
    Ok(edges(&all(kids, at)?).1.to_string())
}

fn block_parts(v: &Value) -> R<String> {
    let body = block_unnamed(v)?;
    match el(v)? {
        // These carry their own name: a table's is HTML's, and a word's is in its line.
        Some(e) if BLOCK.contains(&e.tag) && e.tag != "table" => {
            let attrs = attributes(&e)?;
            Ok(match attrs.is_empty() {
                true => body,
                false => format!("<div{attrs}>\n\n{body}\n\n</div>"),
            })
        }
        _ => Ok(body),
    }
}

fn block_unnamed(v: &Value) -> R<String> {
    let start = At {
        first: true,
        one_line: false,
    };
    let Some(e) = el(v)? else {
        return match items(v) {
            Some(xs) if xs.iter().any(is_block) => {
                let mut kids = Vec::new();
                spread(xs, &mut kids);
                blocks(&kids)
            }
            _ => inline_parts(v, start),
        };
    };
    match e.tag {
        "p" => line(&e.kids, start),
        "div" => blocks(&e.kids),
        "hr" => Ok("---".into()),
        "ul" | "ol" => list(&e),
        "blockquote" => {
            let body = blocks(&e.kids)?;
            let mut lines: Vec<String> = Vec::new();
            if let Some(kind) = e.word("alert") {
                let kinds = ["note", "tip", "important", "warning", "caution"];
                if !kinds.contains(&kind.as_str()) {
                    return Err(format!(
                        "there is no :{kind} alert; there are {}",
                        kinds.join(", ")
                    ));
                }
                lines.push(format!("> [!{}]", kind.to_uppercase()));
            }
            lines.extend(
                body.lines()
                    .map(|l| format!("> {l}").trim_end().to_string()),
            );
            Ok(lines.join("\n"))
        }
        "pre" => {
            let t: String = e.kids.iter().map(|k| plain_text(k)).collect();
            if t.contains("<!--") {
                return Err("a code block can't hold <!--, which could hide a marker".into());
            }
            let lang = e.word("lang").unwrap_or_default();
            if !lang
                .chars()
                .all(|c| c.is_alphanumeric() || "+-#._".contains(c))
            {
                return Err(format!("{lang:?} isn't a language's name"));
            }
            let fence = "`".repeat(longest_run(&t).max(2) + 1);
            Ok(format!(
                "{fence}{lang}\n{}\n{fence}",
                t.trim_end_matches('\n')
            ))
        }
        "table" => table(&e),
        "details" => {
            let (head, rest): (Vec<&Value>, Vec<&Value>) = e
                .kids
                .iter()
                .copied()
                .partition(|k| matches!(el(k), Ok(Some(s)) if s.tag == "summary"));
            let title = match head.first() {
                Some(s) => match el(s)? {
                    Some(s) => line(
                        &s.kids,
                        At {
                            first: false,
                            one_line: true,
                        },
                    )?,
                    None => String::new(),
                },
                None => "Details".into(),
            };
            let open = if e.on("open") { " open" } else { "" };
            Ok(format!(
                "<details{open}>\n<summary>{title}</summary>\n\n{}\n\n</details>",
                blocks(&rest)?
            ))
        }
        h if h.len() == 2 && h.starts_with('h') => {
            let n = h[1..].parse::<usize>().unwrap_or(1);
            let one = At {
                first: false,
                one_line: true,
            };
            Ok(format!("{} {}", "#".repeat(n), line(&e.kids, one)?))
        }
        t if BLOCK.contains(&t) => Err(format!(":{t} goes inside another tag")),
        _ => inline_parts(v, start),
    }
}

/// Blocks one after another; inline children side by side are one paragraph.
fn blocks(kids: &[&Value]) -> R<String> {
    let mut out: Vec<String> = Vec::new();
    let mut run: Vec<&Value> = Vec::new();
    let start = At {
        first: true,
        one_line: false,
    };
    for k in kids {
        if is_block(k) {
            if !run.is_empty() {
                out.push(line(&run, start)?);
                run.clear();
            }
            out.push(block_parts(k)?);
        } else {
            run.push(k);
        }
    }
    if !run.is_empty() {
        out.push(line(&run, start)?);
    }
    Ok(out
        .into_iter()
        .filter(|b| !b.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n"))
}

fn list(e: &El) -> R<String> {
    let first = match e.attr("start") {
        Some(Value::Int(n)) if *n >= 0 => *n,
        _ => 1,
    };
    let mut out = Vec::new();
    for (n, k) in e.kids.iter().enumerate() {
        let item = el(k)?;
        let (kids, task) = match &item {
            Some(i) if i.tag == "li" => (i.kids.clone(), i.attr("checked")),
            _ => (vec![*k], None),
        };
        let mark = if e.tag == "ol" {
            format!("{}. ", first + n as i64)
        } else {
            "- ".to_string()
        };
        let tick = match task {
            Some(Value::Bool(true)) => "[x] ",
            Some(_) => "[ ] ",
            None => "",
        };
        let (inner, below): (Vec<&Value>, Vec<&Value>) =
            kids.iter().copied().partition(|k| !is_block(k));
        let pad = " ".repeat(mark.len());
        let name = item.as_ref().map(name_of).transpose()?.unwrap_or_default();
        let mut text = line(
            &inner,
            At {
                first: tick.is_empty() && name.is_empty(),
                one_line: false,
            },
        )?;
        text = named(&name, text);
        for b in below {
            if !text.is_empty() {
                text.push('\n');
            }
            let loose = !matches!(el(b)?, Some(x) if x.tag == "ul" || x.tag == "ol");
            if loose && !text.is_empty() {
                text.push('\n');
            }
            text.push_str(&block_parts(b)?);
        }
        let mut lines = text.lines();
        let mut s = format!("{mark}{tick}{}", lines.next().unwrap_or(""));
        for l in lines {
            s.push('\n');
            if !l.is_empty() {
                s.push_str(&pad);
                s.push_str(l);
            }
        }
        out.push(s.trim_end().to_string());
    }
    Ok(out.join("\n"))
}

/// Whether a table says something a Markdown one can't hold: a name, a size,
/// or a cell across others.
fn needs_html(e: &El) -> R<bool> {
    let has = |e: &El, names: &[&str]| {
        names
            .iter()
            .any(|n| e.attr(n).is_some_and(|v| *v != Value::Nil))
    };
    if has(e, &["id", "width", "align"]) {
        return Ok(true);
    }
    for r in &e.kids {
        let Some(r) = el(r)? else { continue };
        if has(&r, &["id"]) {
            return Ok(true);
        }
        for c in &r.kids {
            let laid_out = ["id", "width", "height", "valign", "colspan", "rowspan"];
            if el(c)?.is_some_and(|c| has(&c, &laid_out)) {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

/// A table as HTML, one row to a line: a blank one would end it.
fn html_table(e: &El) -> R<String> {
    check_places(e)?;
    let mut out = vec![format!("<table{}>", attributes(e)?)];
    for k in &e.kids {
        let Some(r) = el(k)?.filter(|r| r.tag == "tr") else {
            return Err("a :table holds :tr rows".into());
        };
        let mut row = format!("<tr{}>", attributes(&r)?);
        for c in &r.kids {
            match el(c)? {
                Some(c) if c.tag == "td" || c.tag == "th" => {
                    let inside: R<Vec<String>> = c.kids.iter().map(|k| html_parts(k)).collect();
                    let inside = inside?.concat();
                    let tag = c.tag;
                    row.push_str(&format!(
                        "<{tag}{}>{}</{tag}>",
                        attributes(&c)?,
                        inside.trim()
                    ));
                }
                _ => row.push_str(&format!("<td>{}</td>", html_line(c)?)),
            }
        }
        out.push(row + "</tr>");
    }
    out.push("</table>".into());
    Ok(out.join("\n"))
}

fn table(e: &El) -> R<String> {
    if needs_html(e)? {
        return html_table(e);
    }
    let mut rows: Vec<Vec<(String, Option<String>)>> = Vec::new();
    for k in &e.kids {
        let Some(r) = el(k)?.filter(|r| r.tag == "tr") else {
            return Err("a :table holds :tr rows".into());
        };
        let mut row = Vec::new();
        for c in &r.kids {
            let one = At {
                first: false,
                one_line: true,
            };
            match el(c)? {
                Some(c) if c.tag == "td" || c.tag == "th" => {
                    row.push((line(&c.kids, one)?, c.word("align")))
                }
                _ => row.push((inline_parts(c, one)?, None)),
            }
        }
        rows.push(row);
    }
    let Some(head) = rows.first() else {
        return Ok(String::new());
    };
    let width = head.len();
    let bars = |r: &[(String, Option<String>)]| {
        let cells: Vec<&str> = (0..width)
            .map(|i| r.get(i).map_or("", |c| c.0.as_str()))
            .collect();
        format!("| {} |", cells.join(" | "))
    };
    let rule: Vec<&str> = head
        .iter()
        .map(|(_, a)| match a.as_deref() {
            Some("left") => ":---",
            Some("center") => ":---:",
            Some("right") => "---:",
            _ => "---",
        })
        .collect();
    let mut out = vec![bars(head), format!("| {} |", rule.join(" | "))];
    out.extend(rows[1..].iter().map(|r| bars(r)));
    Ok(out.join("\n"))
}
