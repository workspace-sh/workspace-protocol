//! A TextBundle or TextPack keeps its actions out of its text: in `info.json`,
//! under this app's identifier, as the TextBundle specification has an app
//! keep what is its own. The text holds only the `kept` markers, around each
//! value. The same shape as a `.table`'s and a canvas's `x-actions`: a map
//! from an action's id to its EDN.
//!
//! ```json
//! { "version": 2, "type": "net.daringfireball.markdown",
//!   "sh.workspace.client": { "version": 1,
//!     "actions": { "geo/place": "{:id :geo/place …}" } } }
//! ```
//!
//! An action written in the text (typed there, or pasted from a plain
//! Markdown file) works as it is, and `store` moves it across. Its EDN is the
//! same there, so what a device has allowed it still stands.

use serde_json::{Map, Value as J};

use crate::canvas::define_all;
use crate::markdown::{action_block, blocks};
use crate::place::{Doc, Problem};

/// The key in `info.json` that's this app's own.
pub const KEY: &str = "sh.workspace.client";

fn parse(info: &str) -> Result<Map<String, J>, String> {
    match serde_json::from_str::<J>(info) {
        Ok(J::Object(map)) => Ok(map),
        _ => Err("info.json isn't a JSON object".into()),
    }
}

fn actions(info: &Map<String, J>) -> Option<&Map<String, J>> {
    info.get(KEY)?.get("actions")?.as_object()
}

/// Add the actions `info` keeps to what the text defines. One the text also
/// defines was written there since, so the text's is used.
pub(crate) fn define(doc: &mut Doc, info: &str) {
    match parse(info) {
        Ok(map) => define_all(doc, map.get(KEY).and_then(|k| k.get("actions"))),
        Err(message) => doc.problems.push(Problem::new("info.json", message)),
    }
}

/// Move the actions written in `text` into `info`: the text without their
/// comments, and `info.json` with them. Other apps' keys are as they were. An
/// action that can't be read stays in the text, where it can be put right.
pub fn store(text: &str, info: &str) -> Result<(String, String), String> {
    let found = blocks(text);
    if found.is_empty() {
        return Ok((text.to_string(), info.to_string()));
    }
    let mut map = parse(info)?;
    let mine = map
        .entry(KEY)
        .or_insert_with(|| J::Object(Map::new()))
        .as_object_mut()
        .ok_or("info.json's own key isn't an object")?;
    mine.entry("version").or_insert_with(|| J::from(1));
    let stored = mine
        .entry("actions")
        .or_insert_with(|| J::Object(Map::new()))
        .as_object_mut()
        .ok_or("info.json's actions aren't an object")?;
    let mut out = text.to_string();
    for block in found.iter().rev() {
        stored.insert(block.id.clone(), J::String(block.edn.clone()));
        cut(&mut out, block.start, block.end);
    }
    Ok((out, written(map)?))
}

/// The other way, for a plain Markdown file, which has nowhere else: the
/// actions `info` keeps written at the end of `text`, and `info` without them.
pub fn inline(text: &str, info: &str) -> Result<(String, String), String> {
    let mut map = parse(info)?;
    let Some(stored) = actions(&map).cloned() else {
        return Ok((text.to_string(), info.to_string()));
    };
    let here: Vec<String> = blocks(text).into_iter().map(|b| b.id).collect();
    let mut out = text.to_string();
    for (id, edn) in &stored {
        let (J::String(edn), false) = (edn, here.contains(id)) else {
            continue;
        };
        while !out.is_empty() && !out.ends_with("\n\n") {
            out.push('\n');
        }
        out.push_str(&action_block(edn)?);
        out.push('\n');
    }
    map.remove(KEY);
    Ok((out, written(map)?))
}

fn written(map: Map<String, J>) -> Result<String, String> {
    serde_json::to_string_pretty(&J::Object(map))
        .map(|s| s + "\n")
        .map_err(|e| e.to_string())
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
