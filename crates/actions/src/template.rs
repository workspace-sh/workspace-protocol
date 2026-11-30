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
    "span", "strong", "em", "del", "sub", "sup", "ins", "code", "a", "img", "br",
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

/// `v` within a line. A list there is its items joined by commas.
pub fn inline(v: &Value, at: At) -> R<String> {
    Ok(edges(&emphasised(&inline_parts(v, at)?)).1.to_string())
}

/// `v` within a line of an HTML block, where Markdown isn't read: the same
/// words and formatting, as HTML. It never breaks the line, since a blank one
/// would end the block.
pub fn inline_html(v: &Value) -> R<String> {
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

fn html_parts(v: &Value) -> R<String> {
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
    Ok(emphasised(&block_parts(v)?))
}

/// Children as a whole line: nothing hangs off its ends.
fn line(kids: &[&Value], at: At) -> R<String> {
    Ok(edges(&all(kids, at)?).1.to_string())
}

fn block_parts(v: &Value) -> R<String> {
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
        let mut text = line(
            &inner,
            At {
                first: tick.is_empty(),
                one_line: false,
            },
        )?;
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

fn table(e: &El) -> R<String> {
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
