# workspace-ops

What can be done in a workspace, defined once, in Rust: the operations an
app's menus, the command line, MCP and App Intents all offer, and what each
one does. No adapter defines its own.

```sh
cargo test
```

The whole crate is one function, JSON text in and JSON text out, so a
binding for a platform (C for Swift and Kotlin, N-API for Node, wasm for the
web) is that one function:

```rust
workspace_ops::call("operations", "{}");
// → {"operations": [{"name": "document_read", "title", "description",
//     "input": <JSON Schema>, "annotations": <MCP's>, "can": "/workspace/files/read"}, …]}

workspace_ops::call("run", r#"{"name": "document_read",
  "input": {"workspace": "Work", "path": "Notes/Plan.md"}, "have": {}}"#);
// → {"needs": [{"want": "workspaces", "key": "workspaces"}]}
```

## An operation only asks

An operation never reads a disk, appends to a log or opens a table. It says
what it needs from the app; the app does that its own way and runs the
operation again with the answers in `have`, until it gets a result:

```text
run  →  {"needs": [{"want": "text", "path": "…", "key": "text:/Users/me/Work/Notes/Plan.md"}]}
run  →  {"needs": [{"want": "save", "path": "…", "text": "…", "basedOn": "…", "key": "save:/Users/me/Work/Notes/Plan.md"}]}
run  →  {"ok": true, "result": {"path": "Notes/Plan.md", "revision": "…", "changed": true}}
```

So an agent's edit is saved exactly as a person's is: by the app's own save,
on disk and in the workspace, against the text the edit was made to. Running
is pure, and keeps nothing between calls.

A refusal is `{"ok": false, "code", "message"}`, in words to pass on. The
codes: `invalid`, `not_found`, `exists`, `not_open`, `read_only`, `changed`,
`unsupported`, `failed`. What an operation may ask for, and what the app
answers, is in [`src/run.rs`](src/run.rs).

## The rules every operation keeps

- The person's access and no more: a change needs an open workspace this
  device can edit, and is refused in the app's own words otherwise.
- A path stays inside the workspace's folder and never names anything
  hidden, so never `.workspace/`.
- A text edit names the revision it was read at, and is refused if the
  document has changed since.
- Input is checked against the operation's schema before anything is asked
  of the app.
- Operations never run a document's actions; those keep their own consent.

## The operations

| Name | Leave | What it does |
|---|---|---|
| `workspaces_list` | read | The workspaces on this device |
| `documents_list` | read | A workspace's documents, or a folder's |
| `documents_search` | read | Documents by path, then by text |
| `document_read` | read | A document's text and revision, or a table's fields and rows |
| `document_create` | edit | A new Markdown, plain-text, canvas or table document |
| `markdown_edit` | edit | Replace or append text in a Markdown or plain-text document |
| `table_rows_add` | edit | Add rows to a table |
| `table_rows_update` | edit | Set values on rows |
| `table_rows_delete` | edit | Remove rows |

Leave is a UCAN command, as the protocol names them (docs/permissions):
`/workspace/files/read` or `/workspace/files/edit`.
