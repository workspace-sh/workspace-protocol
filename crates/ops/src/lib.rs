//! What can be done in a workspace, defined once.
//!
//! - [`registry`]: every operation: its name, what it's for, what it takes
//!   (JSON Schema), how it behaves (MCP's annotations) and the leave it needs
//!   (`can`, a UCAN command). An app's menus, the command line, MCP and App
//!   Intents each adapt this one list; none defines its own.
//! - [`run`]: what each operation does. An operation only asks: it never
//!   touches a disk, a log or the network. It says what it needs from the app
//!   (its workspaces, a folder's files, a document's text, a save), the app
//!   does that its own way and runs the operation again with the answers.
//!   So an agent's edit is saved exactly as a person's is, on every platform.
//! - [`schema`]: the check of an input against what an operation takes.
//! - [`names`]: paths, document kinds and revisions, as every app reads them.
//!
//! [`call`] is the whole crate as one function, JSON text in and JSON text
//! out, so a binding for a platform is that one function.

pub mod names;
pub mod registry;
pub mod run;
pub mod schema;

use serde_json::{json, Map, Value as J};

/// Every call [`call`] knows.
pub const CALLS: &[&str] = &["operations", "run"];

/// Make `op` with `input`, which is JSON. Never panics on bad input: a
/// mistake in the call itself is `{"error": "…"}`.
///
/// - `operations`, input `{}`: `{"operations": [...]}`, the registry.
/// - `run`, input `{"name", "input", "have"}`: one of
///   - `{"needs": [{"key", "want", ...}]}`: the app answers each and calls
///     again with `have[key]` set to its answer;
///   - `{"ok": true, "result": ...}`;
///   - `{"ok": false, "code", "message"}`: refused, in words to pass on.
pub fn call(op: &str, input: &str) -> String {
    let result = serde_json::from_str::<J>(input)
        .map_err(|e| format!("the input isn't JSON: {e}"))
        .and_then(|input| dispatch(op, &input));
    match result {
        Ok(v) => v.to_string(),
        Err(message) => json!({ "error": message }).to_string(),
    }
}

fn dispatch(op: &str, input: &J) -> Result<J, String> {
    match op {
        "operations" => Ok(json!({
            "operations": registry::operations().iter().map(registry::Operation::describe).collect::<Vec<_>>(),
        })),
        "run" => {
            let name = input
                .get("name")
                .and_then(J::as_str)
                .ok_or("the input needs \"name\", as text")?;
            let empty = Map::new();
            let have = match input.get("have") {
                None | Some(J::Null) => &empty,
                Some(J::Object(have)) => have,
                Some(_) => return Err("\"have\" is the app's answers, by key".into()),
            };
            Ok(run::run(name, input.get("input"), have))
        }
        _ => Err(format!(
            "{op:?} isn't a call; there are {}",
            CALLS.join(", ")
        )),
    }
}
