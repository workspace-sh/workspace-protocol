//! What a question's choices are (`docs/actions/reference.md`, "Asking"): a
//! word, or a map that says what it's called and what it looks like. Each is
//! checked here and handed on in one shape, so every app shows the same, and a
//! choice that can't be used is named by its place in the list.

use serde_json::Value as J;
use workspace_edn::Value;

use crate::json::to_json;
use crate::markdown::plain_text;
use crate::template::one_line;

/// The most choices a question may have, and the longest a label may be: the
/// rest of it is cut.
pub const CHOICES: usize = 50;
pub const LABEL_CHARS: usize = 60;

/// The colours a choice may name: `.table`'s, in its words.
pub const COLORS: [&str; 14] = [
    "gray", "brown", "red", "orange", "yellow", "lime", "green", "mint", "teal", "cyan", "blue",
    "indigo", "purple", "pink",
];

/// The icons it may name. The apps read the same file.
const ICONS: &str = include_str!("../../../packages/actions/src/icons.ts");

/// Each name in it: the words in double quotes, in the list itself.
pub fn icons() -> impl Iterator<Item = &'static str> {
    let list = ICONS
        .split_once("= [")
        .and_then(|(_, rest)| rest.split_once("] as const"))
        .map_or("", |(list, _)| list);
    list.split('"').skip(1).step_by(2)
}

/// A question's choices as the app is given them, each
/// `{:value v :label "…"}` with what it looks like, or why one can't be used.
/// `None` when there are none: then it's a confirmation.
pub fn choices(given: &Value) -> Result<Option<Value>, String> {
    let items = match given {
        Value::Nil => return Ok(None),
        Value::Vector(items) | Value::List(items) => items,
        _ => return Err("a question's choices are a vector, [\"One\" \"Two\"]".into()),
    };
    if items.len() > CHOICES {
        return Err(format!(
            "a question has at most {CHOICES} choices, and this has {}",
            items.len()
        ));
    }
    let mut out = Vec::with_capacity(items.len());
    for (i, item) in items.iter().enumerate() {
        out.push(choice(item).map_err(|why| format!("choice {} {why}", i + 1))?);
    }
    Ok((!out.is_empty()).then_some(Value::Vector(out)))
}

fn kw(s: &str) -> Value {
    Value::Keyword(s.into())
}

fn choice(item: &Value) -> Result<Value, String> {
    let (value, said) = match item {
        Value::Str(_) | Value::Int(_) | Value::Float(_) | Value::BigInt(_) | Value::Decimal(_) => {
            (item, None)
        }
        Value::Map(_) => (
            get(item, "value").ok_or("has no :value, the answer it gives")?,
            get(item, "label"),
        ),
        _ => return Err("isn't a word, or a map with a :value".into()),
    };
    let words = |v: &Value| one_line(&plain_text(v), LABEL_CHARS);
    // A list of things isn't a name.
    let named = said.filter(|v| {
        !matches!(
            v,
            Value::Map(_) | Value::Vector(_) | Value::List(_) | Value::Set(_)
        )
    });
    let label = named
        .and_then(words)
        .or_else(|| words(value))
        .ok_or("has nothing to call it: give it a :label")?;
    let mut out = vec![
        (kw("value"), value.clone()),
        (kw("label"), Value::Str(label)),
    ];
    let mut look = |name: &str, is: Option<String>| {
        if let Some(is) = is {
            out.push((kw(name), Value::Str(is)));
        }
    };
    look("color", get(item, "color").map(color));
    look("icon", get(item, "icon").and_then(icon));
    look("image", get(item, "image").and_then(image));
    Ok(Value::Map(out))
}

/// What `map` has at `:name`, when that's anything.
fn get<'a>(map: &'a Value, name: &str) -> Option<&'a Value> {
    let Value::Map(entries) = map else {
        return None;
    };
    let (_, v) = entries
        .iter()
        .find(|(k, _)| matches!(k, Value::Keyword(k) if k == name))?;
    (name == "value" || *v != Value::Nil).then_some(v)
}

/// A colour: one of the names, or `#rrggbb`. Gray for anything else, as a
/// table has it.
fn color(v: &Value) -> String {
    if let Value::Keyword(s) | Value::Str(s) = v {
        if COLORS.contains(&s.as_str()) {
            return s.clone();
        }
        if let Some(hex) = s
            .strip_prefix('#')
            .filter(|h| h.chars().all(|c| c.is_ascii_hexdigit()))
        {
            match hex.len() {
                3 => return format!("#{}", hex.chars().flat_map(|c| [c, c]).collect::<String>()),
                6 => return format!("#{hex}"),
                _ => {}
            }
        }
    }
    "gray".into()
}

/// An emoji, or a name from the list. Nothing for anything else.
fn icon(v: &Value) -> Option<String> {
    let (Value::Keyword(s) | Value::Str(s)) = v else {
        return None;
    };
    (icons().any(|name| name == s) || is_emoji(s)).then(|| s.clone())
}

/// Whether `s` is one emoji and nothing else: a flag, a keycap, or a picture
/// with what changes it and the pictures joined to it.
fn is_emoji(s: &str) -> bool {
    let c: Vec<u32> = s.chars().map(|c| c as u32).collect();
    let picture = |c: u32| matches!(c, 0x1f300..=0x1faff | 0x1f000..=0x1f0ff | 0x2600..=0x27bf | 0x2b00..=0x2bff | 0x2300..=0x23ff);
    let letter = |c: u32| matches!(c, 0x1f1e6..=0x1f1ff);
    let change = |c: u32| matches!(c, 0xfe0f | 0x1f3fb..=0x1f3ff | 0xe0020..=0xe007f);
    match c.as_slice() {
        [] => false,
        [a, b] if letter(*a) && letter(*b) => true,
        [k, rest @ ..] if matches!(*k, 0x23 | 0x2a | 0x30..=0x39) => {
            matches!(rest, [0x20e3] | [0xfe0f, 0x20e3])
        }
        _ => c.split(|c| *c == 0x200d).all(|part| {
            matches!(part, [first, changes @ ..] if picture(*first) && changes.iter().all(|c| change(*c)))
        }),
    }
}

/// The longest a picture's path may be.
const PATH_CHARS: usize = 1024;

/// A picture in the workspace, by its path from the document. Nothing for a
/// web address, a path from the root, or one that names anything hidden.
/// Whether it stays in the workspace is the app's to say, which knows where
/// the document is.
fn image(v: &Value) -> Option<String> {
    let Value::Str(path) = v else {
        return None;
    };
    let scheme = path
        .split('/')
        .next()
        .is_some_and(|first| first.contains(':'));
    let hidden = path
        .split('/')
        .any(|part| part.starts_with('.') && part != "." && part != "..");
    let fits = !path.trim().is_empty() && path.chars().count() <= PATH_CHARS;
    (fits && !scheme && !hidden && !path.starts_with('/') && !path.contains(char::is_control))
        .then(|| path.clone())
}

/// The choices of each question `body` asks, where they're written in it: what
/// a value one of them filled in looks like, without running anything. One
/// whose choices are worked out as it runs isn't here.
pub fn written(body: &[Value]) -> Vec<J> {
    let mut out = Vec::new();
    for v in body {
        find(v, &mut out);
    }
    out
}

fn find(v: &Value, out: &mut Vec<J>) {
    match v {
        Value::List(items) => {
            if let [Value::Symbol(f), _, given] = items.as_slice() {
                if f == "env/ask" && is_written(given) {
                    if let Ok(Some(choices)) = choices(given) {
                        out.push(to_json(&choices));
                    }
                }
            }
            items.iter().for_each(|v| find(v, out));
        }
        Value::Vector(items) | Value::Set(items) => items.iter().for_each(|v| find(v, out)),
        Value::Map(entries) => entries.iter().for_each(|(k, v)| {
            find(k, out);
            find(v, out);
        }),
        Value::Tagged(_, v) => find(v, out),
        _ => {}
    }
}

/// Whether `v` is what it says, with nothing in it to work out.
fn is_written(v: &Value) -> bool {
    match v {
        Value::Symbol(_) | Value::List(_) => false,
        Value::Vector(items) | Value::Set(items) => items.iter().all(is_written),
        Value::Map(entries) => entries.iter().all(|(k, v)| is_written(k) && is_written(v)),
        Value::Tagged(_, v) => is_written(v),
        _ => true,
    }
}

/// The value of the choice whose JSON is `chosen`, as the action wrote it: a
/// keyword, a date or a set is a string or an array on its way through an app.
pub fn chosen(choices: &Value, chosen: &J) -> Option<Value> {
    let Value::Vector(items) = choices else {
        return None;
    };
    items
        .iter()
        .filter_map(|c| get(c, "value"))
        .find(|v| to_json(v) == *chosen)
        .cloned()
}
