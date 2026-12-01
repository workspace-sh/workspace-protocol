//! What every format gives the engine: the actions a document defines, and
//! the places that keep a value one of them made (`docs/actions/in-files.md`).
//! A place is the same thing in every format: a `kept` marker in Markdown, a
//! node in a canvas, a cell in a `.table`.

use workspace_edn::Value;

/// One kept value, and what made it.
#[derive(Debug, Clone, PartialEq)]
pub struct Place {
    /// Which place this is, within the document as it was read: `m:0` (the
    /// first marker), `n:<node id>`, `r:<row id>:<field>`.
    pub key: String,
    /// The id of the action that keeps it.
    pub action: String,
    /// The action's inputs here: its `request`.
    pub inputs: Value,
    /// When it last ran, as written, or `None` if it never has.
    pub at: Option<String>,
    /// The value kept now: Markdown's text, a canvas node's text, a cell.
    pub value: Value,
    /// The inputs its last run recorded, where the format keeps them apart
    /// from the inputs now (a row's `x-kept`): when they differ, the value
    /// was made from something that has since changed.
    pub from: Option<Value>,
    /// Text was typed where the value was, so it's never run or replaced
    /// until a person reconnects it. Only Markdown's line-start values can be.
    pub edited: bool,
    /// Its marker isn't in a line of text: it's in a Markdown table's row, or
    /// on a line of its own.
    pub apart: bool,
    /// It's in a Markdown table's row: a cell's own marker, or a cell of a column's.
    pub row: bool,
    /// The cell a marker under a Markdown table fills: its column, and its
    /// row, the headings' being 0. A view draws a column's mark by it.
    pub cell: Option<(usize, usize)>,
    /// The comment that names it, as it's written: how a view that's told of
    /// its comments knows which is which. Markdown's only.
    pub marker: String,
}

/// An action as a document holds it.
#[derive(Debug, Clone, PartialEq)]
pub struct Defined {
    pub id: String,
    /// The action's EDN, with the format's escapes undone.
    pub edn: String,
}

/// What an action is known by when a device grants it anything: the SHA-256
/// of its EDN as written (UTF-8, the format's escapes undone), in hex. An id
/// is only a name its author chose, so any other text under it, even by one
/// character, is another action and is granted nothing by this one's grant.
pub fn content_hash(edn: &str) -> String {
    hmac_sha256::Hash::hash(edn.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Something in a document that couldn't be read. Never fatal: the rest of
/// the document still reads.
#[derive(Debug, Clone, PartialEq)]
pub struct Problem {
    /// An action's id, a place's key, or the start of what couldn't be read.
    pub about: String,
    pub message: String,
    /// The comment it's in, as it's written, when it's a `kept` marker's:
    /// where a view shows it. Markdown's only.
    pub marker: Option<String>,
}

impl Problem {
    pub fn new(about: impl Into<String>, message: impl Into<String>) -> Self {
        Problem {
            about: about.into(),
            message: message.into(),
            marker: None,
        }
    }

    /// The same, in the comment `marker`.
    pub fn at(mut self, marker: &str) -> Self {
        self.marker = Some(marker.to_string());
        self
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Doc {
    pub actions: Vec<Defined>,
    pub places: Vec<Place>,
    pub problems: Vec<Problem>,
}

impl Doc {
    pub fn action(&self, id: &str) -> Option<&Defined> {
        self.actions.iter().find(|a| a.id == id)
    }
}

/// One value to write back: the place, as it was when the run began, the
/// moment of the run and what it kept.
#[derive(Debug, Clone, PartialEq)]
pub struct Update {
    pub key: String,
    pub action: String,
    /// The inputs the run was given. A place whose inputs have changed since
    /// is skipped: the value was made for inputs that are no longer there.
    pub inputs: Value,
    pub at: String,
    pub keep: Value,
}
