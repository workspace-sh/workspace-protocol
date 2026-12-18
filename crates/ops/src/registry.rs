//! Every operation: its name, what it's for, what it takes, how it behaves
//! and the leave it needs. What each one does is in [`crate::run`].

use std::sync::OnceLock;

use serde_json::{json, Value as J};

/// How much text a read gives at once (in characters), and how many rows,
/// documents and edits a call may name.
pub mod limits {
    pub const TEXT: usize = 1_000_000;
    pub const ROWS: usize = 500;
    pub const ROW_CHANGES: usize = 1_000;
    pub const DOCUMENTS: usize = 1_000;
    pub const SEARCHED: usize = 2_000;
    pub const EDITS: usize = 100;
}

/// The leave an operation needs, as a UCAN command (ucan-boundary): reading
/// a workspace, or editing it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Can {
    Read,
    Edit,
}

impl Can {
    pub fn as_str(self) -> &'static str {
        match self {
            Can::Read => "/workspace/files/read",
            Can::Edit => "/workspace/files/edit",
        }
    }
}

pub struct Operation {
    pub name: &'static str,
    pub title: &'static str,
    pub description: &'static str,
    /// What it takes: a JSON Schema object ([`crate::schema`]).
    pub input: J,
    /// As MCP names them: `readOnlyHint` is `can == Can::Read`; none reaches
    /// outside the workspace, so `openWorldHint` is always false.
    pub destructive: bool,
    pub idempotent: bool,
    pub can: Can,
}

impl Operation {
    /// The operation as an adapter is given it.
    pub fn describe(&self) -> J {
        json!({
            "name": self.name,
            "title": self.title,
            "description": self.description,
            "input": self.input,
            "annotations": {
                "readOnlyHint": self.can == Can::Read,
                "destructiveHint": self.destructive,
                "idempotentHint": self.idempotent,
                "openWorldHint": false,
            },
            "can": self.can.as_str(),
        })
    }
}

/// An object's schema: its properties, which of them it needs, and no others.
fn object(properties: J, required: &[&str]) -> J {
    json!({ "type": "object", "properties": properties, "required": required, "additionalProperties": false })
}

/// A table's name, described for where it's asked.
fn table_name(description: &str) -> J {
    json!({ "type": "string", "minLength": 1, "maxLength": 200, "description": description })
}

fn read(name: &'static str, title: &'static str, description: &'static str, input: J) -> Operation {
    Operation {
        name,
        title,
        description,
        input,
        destructive: false,
        idempotent: true,
        can: Can::Read,
    }
}

fn edit(
    name: &'static str,
    title: &'static str,
    description: &'static str,
    input: J,
    destructive: bool,
    idempotent: bool,
) -> Operation {
    Operation {
        name,
        title,
        description,
        input,
        destructive,
        idempotent,
        can: Can::Edit,
    }
}

/// The registry, in the order it's shown.
pub fn operations() -> &'static [Operation] {
    static ALL: OnceLock<Vec<Operation>> = OnceLock::new();
    ALL.get_or_init(build)
}

/// The operation called `name`.
pub fn operation(name: &str) -> Option<&'static Operation> {
    operations().iter().find(|op| op.name == name)
}

fn build() -> Vec<Operation> {
    let workspace = json!({ "type": "string", "minLength": 1, "maxLength": 200, "description": "The workspace: its id, or its name if no other workspace has that name." });
    let path = json!({ "type": "string", "minLength": 1, "maxLength": 1024, "description": "The document, from the workspace's folder, like \"Notes/Plan.md\" or \"Projects.table\"." });
    let table = table_name("The table in the document, by name.");
    let values = json!({ "type": "object", "properties": {}, "description": "Values by field name. Text, numbers, true or false, or null to clear." });

    vec![
        read(
            "workspaces_list",
            "List workspaces",
            "The workspaces on this device: each one's id and name, whether it's open in Workspace, and whether this device can edit it.",
            object(json!({}), &[]),
        ),
        read(
            "documents_list",
            "List documents",
            "A workspace's documents, or those in one of its folders: Markdown, plain text, canvases and tables, each by its path.",
            object(
                json!({
                    "workspace": workspace,
                    "folder": { "type": "string", "maxLength": 1024, "description": "Only documents in this folder (and the folders in it)." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": limits::DOCUMENTS },
                }),
                &["workspace"],
            ),
        ),
        read(
            "documents_search",
            "Search documents",
            "Documents in a workspace whose path contains the words, then Markdown and plain-text documents whose text does, each with the line it's on. Not case-sensitive.",
            object(
                json!({
                    "workspace": workspace,
                    "query": { "type": "string", "minLength": 1, "maxLength": 200 },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100 },
                }),
                &["workspace", "query"],
            ),
        ),
        read(
            "document_read",
            "Read a document",
            "A document's contents. Markdown, plain text and canvases (JSON Canvas) give their text and its revision, which an edit names. Tables give their tables and fields, and a page of one table's rows, each with its id.",
            object(
                json!({
                    "workspace": workspace,
                    "path": path,
                    "table": table_name("For a table document with more than one table: whose rows to give."),
                    "offset": { "type": "integer", "minimum": 0, "description": "The first row to give, from 0." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": limits::ROWS, "description": "How many rows to give (100 if not said)." },
                }),
                &["workspace", "path"],
            ),
        ),
        edit(
            "document_create",
            "Create a document",
            "A new document, its kind by its name: \".md\" Markdown, \".txt\" plain text, \".canvas\" a canvas (JSON Canvas), \".table\" a table with one empty table. Refused if there's a document there already.",
            object(
                json!({
                    "workspace": workspace,
                    "path": path,
                    "content": { "type": "string", "maxLength": limits::TEXT, "description": "Its text: Markdown, plain text, or a canvas as JSON Canvas. Empty if not given." },
                    "table": table_name("For a table document: its table's name (\"Table\" if not given)."),
                }),
                &["workspace", "path"],
            ),
            false,
            false,
        ),
        edit(
            "markdown_edit",
            "Edit a Markdown or plain-text document",
            "Change a Markdown or plain-text document: replace text (each \"find\" must occur exactly once, so include enough around it), add text at the end, or both. Name the revision document_read gave; if the document has changed since, nothing is changed, so read it again.",
            object(
                json!({
                    "workspace": workspace,
                    "path": path,
                    "revision": { "type": "string", "minLength": 1, "maxLength": 64, "description": "The revision the document was read at (document_read)." },
                    "edits": {
                        "type": "array",
                        "maxItems": limits::EDITS,
                        "items": object(json!({ "find": { "type": "string", "minLength": 1 }, "replace": { "type": "string" } }), &["find", "replace"]),
                        "description": "Replacements, made in order.",
                    },
                    "append": { "type": "string", "minLength": 1, "description": "Text added at the end, after the edits." },
                }),
                &["workspace", "path", "revision"],
            ),
            true,
            false,
        ),
        edit(
            "table_rows_add",
            "Add rows to a table",
            "Add rows to a table, at its end or after a row, with values by field name. Gives the new rows' ids, and any values the table finds a problem with.",
            object(
                json!({
                    "workspace": workspace,
                    "path": path,
                    "table": table,
                    "rows": { "type": "array", "minItems": 1, "maxItems": limits::ROW_CHANGES, "items": values },
                    "after": { "type": "string", "minLength": 1, "description": "The id of the row the new rows follow; the end if not given." },
                }),
                &["workspace", "path", "table", "rows"],
            ),
            false,
            false,
        ),
        edit(
            "table_rows_update",
            "Change rows in a table",
            "Set values on rows, by their ids. Fields not named keep their values; null clears one.",
            object(
                json!({
                    "workspace": workspace,
                    "path": path,
                    "table": table,
                    "rows": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": limits::ROW_CHANGES,
                        "items": object(json!({ "id": { "type": "string", "minLength": 1 }, "values": values }), &["id", "values"]),
                    },
                }),
                &["workspace", "path", "table", "rows"],
            ),
            true,
            true,
        ),
        edit(
            "table_rows_delete",
            "Remove rows from a table",
            "Remove rows from a table, by their ids. A person can undo it in Workspace.",
            object(
                json!({
                    "workspace": workspace,
                    "path": path,
                    "table": table,
                    "ids": { "type": "array", "minItems": 1, "maxItems": limits::ROW_CHANGES, "items": { "type": "string", "minLength": 1 } },
                }),
                &["workspace", "path", "table", "ids"],
            ),
            true,
            true,
        ),
    ]
}
