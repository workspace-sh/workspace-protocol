//! A Markdown document's actions are files of their own, not part of its text:
//! each is `actions/<id>.edn` in the document's assets folder, `Name.assets/`
//! beside a plain Markdown file and `assets/` in a TextBundle or TextPack. The
//! text holds only the `kept` markers, around each value.
//!
//! The host reads and writes the files; paths here are within the assets
//! folder. A file's text is exactly the EDN a device allows by its hash.

use std::collections::BTreeMap;

use serde_json::{Map, Value as J};

use crate::canvas::define;
use crate::markdown::blocks;
use crate::place::{Doc, Problem};

/// Where the action `id` is kept, or `None` when the id can't be a file's
/// name everywhere: its parts are lower case letters, digits, `-`, `_` and
/// `.`, none starting with a `.`.
pub fn path(id: &str) -> Option<String> {
    let named = |part: &str| {
        !part.is_empty()
            && !part.starts_with('.')
            && part
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || "-_.".contains(c))
    };
    id.split('/')
        .all(named)
        .then(|| format!("actions/{id}.edn"))
}

/// Add the actions in `files` (path to text) to what the text defines. One the
/// text also defines was written there since, so the text's is used.
pub(crate) fn define_files(doc: &mut Doc, files: &Map<String, J>) {
    for (at, edn) in files {
        let Some(id) = at
            .strip_prefix("actions/")
            .and_then(|rest| rest.strip_suffix(".edn"))
        else {
            continue;
        };
        match edn {
            J::String(edn) => {
                define(doc, edn, Some(id));
            }
            _ => doc
                .problems
                .push(Problem::new(id, "an action's file is its EDN, as text")),
        }
    }
}

/// Take the actions written in `text` out of it: the text without their
/// comments, and the files to write, path to EDN. One that can't be read, or
/// whose id can't name a file, stays in the text, where it can be put right.
pub fn store(text: &str) -> (String, BTreeMap<String, String>) {
    let mut out = text.to_string();
    let mut files = BTreeMap::new();
    for block in blocks(text).iter().rev() {
        if let Some(at) = path(&block.id) {
            files.insert(at, block.edn.clone());
            cut(&mut out, block.start, block.end);
        }
    }
    (out, files)
}

/// Take `start..end` out of `text`. A comment on lines of its own takes its
/// line break with it, and the blank line that set it apart.
fn cut(text: &mut String, start: usize, end: usize) {
    let own_line = (start == 0 || text[..start].ends_with('\n'))
        && (end == text.len() || text[end..].starts_with('\n'));
    if !own_line {
        text.replace_range(start..end, "");
        return;
    }
    let mut from = start;
    let mut to = (end + 1).min(text.len());
    if text[to..].starts_with('\n') && (from == 0 || text[..from].ends_with("\n\n")) {
        to += 1;
    } else if to == text.len() && text[..from].ends_with("\n\n") {
        from -= 1;
    }
    text.replace_range(from..to, "");
}
