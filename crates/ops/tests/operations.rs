//! The operations, run as an app runs them: through `call`, answering what
//! each one asks for from a folder kept in memory, until it gives a result
//! or refuses. What an agent may read and change is the person's access and
//! no more.

use std::collections::BTreeMap;

use serde_json::{json, Map, Value as J};
use workspace_ops::{call, names::version_of};

const ROOT: &str = "/Users/me/Work";

struct Table {
    shape: J,
    rows: Vec<J>,
}

/// An app over an in-memory folder: files by absolute path, saves recorded,
/// tables kept as rows.
struct App {
    workspaces: J,
    files: BTreeMap<String, String>,
    tables: BTreeMap<String, Table>,
    reads_tables: bool,
    saves: Vec<String>,
    based_on: Vec<Option<String>>,
    changed: Vec<J>,
    asked: Vec<String>,
    next: u32,
}

const JOINING: &str =
    "Read-only until synced — this device can edit once another member has seen it join.";

fn app() -> App {
    let at = |path: &str| format!("{ROOT}/{path}");
    let files = [
        (
            "Notes/Plan.md",
            "# Plan\n\nShip the tools.\nThen the server.\n",
        ),
        ("Notes/Ideas.txt", "Live share, one day.\n"),
        ("Board.canvas", "{\"nodes\":[],\"edges\":[]}\n"),
        ("Draft.textbundle/text.md", "A bundle.\n"),
        ("Draft.textbundle/info.json", "{}"),
        ("photo.png", "binary"),
        (".workspace/manifest.json", "{\"secret\":true}"),
    ];
    let projects = Table {
        shape: json!({"name": "Projects", "fields": [
            {"name": "Name", "type": "string"},
            {"name": "Done", "type": "boolean"},
            {"name": "Age", "type": "number", "computed": true},
        ]}),
        rows: vec![
            json!({"id": "a", "Name": "Tools"}),
            json!({"id": "b", "Name": "Server"}),
        ],
    };
    App {
        workspaces: json!([
            {"id": "ws-1", "name": "Work", "folder": ROOT, "open": true, "access": "edit"},
            {"id": "ws-2", "name": "Home", "folder": "/Users/me/Home", "open": false},
        ]),
        files: files
            .iter()
            .map(|(path, text)| (at(path), text.to_string()))
            .collect(),
        tables: BTreeMap::from([(at("Projects.table"), projects)]),
        reads_tables: true,
        saves: vec![],
        based_on: vec![],
        changed: vec![],
        asked: vec![],
        next: 0,
    }
}

/// The app with its first workspace as a device that can't edit it.
fn app_with_access(access: &str, note: &str, refusal: &str) -> App {
    let mut app = app();
    app.workspaces[0]["access"] = access.into();
    app.workspaces[0]["note"] = note.into();
    app.workspaces[0]["refusal"] = refusal.into();
    app
}

impl App {
    /// What the app does for one need.
    fn answer(&mut self, need: &J) -> J {
        let text = |key: &str| need[key].as_str().unwrap().to_owned();
        let want = text("want");
        self.asked.push(want.clone());
        match want.as_str() {
            "workspaces" => json!({"workspaces": self.workspaces}),
            "files" => {
                let folder = format!("{}/", text("folder"));
                let under = |path: &String| path.strip_prefix(&folder).map(str::to_owned);
                let mut files: Vec<String> = self.files.keys().filter_map(under).collect();
                files.extend(self.tables.keys().filter_map(under));
                files.retain(|path| !path.split('/').any(|part| part.starts_with('.')));
                json!({"files": files})
            }
            "text" => {
                let path = text("path");
                let path = if path.ends_with(".textbundle") {
                    format!("{path}/text.md")
                } else {
                    path
                };
                json!({"text": self.files.get(&path)})
            }
            "save" => {
                let path = text("path");
                self.saves.push(path.clone());
                self.based_on
                    .push(need.get("basedOn").and_then(J::as_str).map(str::to_owned));
                self.files.insert(path, text("text"));
                json!({})
            }
            "tables" if !self.reads_tables => json!({"unsupported": true}),
            "tables" => match self.tables.get(&text("path")) {
                None => json!({"tables": null}),
                Some(table) => {
                    let mut shape = table.shape.clone();
                    shape["rows"] = table.rows.len().into();
                    json!({"tables": [shape]})
                }
            },
            "rows" => {
                let rows = &self.tables[&text("path")].rows;
                let offset = need["offset"].as_u64().unwrap() as usize;
                let limit = need["limit"].as_u64().unwrap() as usize;
                let page: Vec<&J> = rows.iter().skip(offset).take(limit).collect();
                json!({"rows": page, "total": rows.len()})
            }
            "change" => {
                self.changed.push(need.clone());
                let rows = &mut self.tables.get_mut(&text("path")).unwrap().rows;
                let mut added = vec![];
                for change in need["changes"].as_array().unwrap() {
                    let row_at =
                        |rows: &Vec<J>| rows.iter().position(|r| r["id"] == change["id"]).unwrap();
                    match change["op"].as_str().unwrap() {
                        "add" => {
                            self.next += 1;
                            let id = format!("new{}", self.next);
                            let mut row = json!({"id": id});
                            row.as_object_mut()
                                .unwrap()
                                .extend(change["values"].as_object().unwrap().clone());
                            rows.push(row);
                            added.push(id);
                        }
                        "set" => {
                            let at = row_at(rows);
                            rows[at]
                                .as_object_mut()
                                .unwrap()
                                .extend(change["values"].as_object().unwrap().clone());
                        }
                        _ => {
                            let at = row_at(rows);
                            rows.remove(at);
                        }
                    }
                }
                json!({"added": added, "problems": []})
            }
            "createTable" => {
                let shape =
                    json!({"name": text("table"), "fields": [{"name": "Name", "type": "string"}]});
                self.tables.insert(
                    text("path"),
                    Table {
                        shape,
                        rows: vec![],
                    },
                );
                json!({})
            }
            other => panic!("the app was asked for {other:?}"),
        }
    }

    /// Run an operation to its end, answering what it asks for.
    fn run(&mut self, name: &str, input: J) -> J {
        let mut have = Map::new();
        for _ in 0..200 {
            let out = call(
                "run",
                &json!({"name": name, "input": input, "have": have}).to_string(),
            );
            let out: J = serde_json::from_str(&out).unwrap();
            let Some(needs) = out.get("needs").and_then(J::as_array) else {
                return out;
            };
            assert!(!needs.is_empty(), "{name} asked for nothing");
            for need in needs {
                let key = need["key"].as_str().unwrap().to_owned();
                assert!(!have.contains_key(&key), "{name} asked for {key} twice");
                have.insert(key, self.answer(need));
            }
        }
        panic!("{name} never finished");
    }

    fn ok(&mut self, name: &str, input: J) -> J {
        let out = self.run(name, input);
        assert_eq!(out["ok"], true, "{name}: {out}");
        out["result"].clone()
    }

    /// The code and the words an operation refused with.
    fn refused(&mut self, name: &str, input: J) -> (String, String) {
        let out = self.run(name, input);
        assert_eq!(out["ok"], false, "{name} should have been refused: {out}");
        (
            out["code"].as_str().unwrap().into(),
            out["message"].as_str().unwrap().into(),
        )
    }
}

fn plan() -> String {
    format!("{ROOT}/Notes/Plan.md")
}

#[test]
fn every_operation_has_a_name_its_schema_its_annotations_and_its_leave() {
    let listed: J = serde_json::from_str(&call("operations", "{}")).unwrap();
    let operations = listed["operations"].as_array().unwrap();
    let names: Vec<&str> = operations
        .iter()
        .map(|op| op["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        names,
        [
            "workspaces_list",
            "documents_list",
            "documents_search",
            "document_read",
            "document_create",
            "markdown_edit",
            "table_rows_add",
            "table_rows_update",
            "table_rows_delete",
        ]
    );
    for op in operations {
        let name = op["name"].as_str().unwrap();
        assert!(
            name.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'),
            "{name}"
        );
        assert!(
            !op["title"].as_str().unwrap().is_empty()
                && !op["description"].as_str().unwrap().is_empty()
        );
        assert_eq!(op["input"]["type"], "object");
        assert_eq!(op["input"]["additionalProperties"], false);
        assert_eq!(op["annotations"]["openWorldHint"], false);
        // Only the reading ones say they only read, and they need leave to read and no more.
        let reads = [
            "workspaces_list",
            "documents_list",
            "documents_search",
            "document_read",
        ]
        .contains(&name);
        assert_eq!(op["annotations"]["readOnlyHint"], reads, "{name}");
        assert_eq!(
            op["can"],
            if reads {
                "/workspace/files/read"
            } else {
                "/workspace/files/edit"
            },
            "{name}"
        );
    }
}

#[test]
fn a_mistake_in_the_call_itself_is_an_error() {
    let error = |op: &str, input: &str| {
        serde_json::from_str::<J>(&call(op, input)).unwrap()["error"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    assert!(error("run", "not json").contains("isn't JSON"));
    assert!(error("run", "{}").contains("\"name\""));
    assert!(error("launch", "{}").contains("operations, run"));
}

#[test]
fn workspaces_each_with_whether_it_is_open_and_what_this_device_may_do() {
    assert_eq!(
        app().ok("workspaces_list", json!({}))["workspaces"],
        json!([{"id": "ws-1", "name": "Work", "open": true, "access": "edit"}, {"id": "ws-2", "name": "Home", "open": false}])
    );
    let mut viewer = app_with_access("view", "Read-only until synced", JOINING);
    assert_eq!(
        viewer.ok("workspaces_list", json!({}))["workspaces"][0],
        json!({"id": "ws-1", "name": "Work", "open": true, "access": "view", "note": "Read-only until synced"})
    );
}

#[test]
fn documents_each_once_a_package_as_itself_nothing_hidden_and_nothing_unread() {
    let mut app = app();
    assert_eq!(
        app.ok("documents_list", json!({"workspace": "Work"}))["documents"],
        json!([
            {"path": "Board.canvas", "kind": "canvas"},
            {"path": "Draft.textbundle", "kind": "markdown"},
            {"path": "Notes/Ideas.txt", "kind": "plaintext"},
            {"path": "Notes/Plan.md", "kind": "markdown"},
            {"path": "Projects.table", "kind": "table"},
        ])
    );
    assert_eq!(
        app.ok(
            "documents_list",
            json!({"workspace": "ws-1", "folder": "Notes", "limit": 1})
        ),
        json!({"documents": [{"path": "Notes/Ideas.txt", "kind": "plaintext"}], "total": 2, "truncated": true})
    );
    // By name, whatever its case.
    assert_eq!(
        app.ok("documents_list", json!({"workspace": "work"}))["total"],
        5
    );
    let (code, message) = app.refused("documents_list", json!({"workspace": "Nowhere"}));
    assert_eq!(code, "not_found");
    assert!(
        message.ends_with("Its workspaces: \"Work\", \"Home\"."),
        "{message}"
    );
}

#[test]
fn search_paths_first_then_text_with_the_line_it_is_on() {
    let mut app = app();
    assert_eq!(
        app.ok(
            "documents_search",
            json!({"workspace": "Work", "query": "SERVER"})
        )["matches"],
        json!([{"path": "Notes/Plan.md", "kind": "markdown", "in": "text", "line": "Then the server."}])
    );
    assert_eq!(
        app.ok(
            "documents_search",
            json!({"workspace": "Work", "query": "ideas"})
        )["matches"],
        json!([{"path": "Notes/Ideas.txt", "kind": "plaintext", "in": "path"}])
    );
}

#[test]
fn a_search_reads_a_few_documents_at_a_time_and_stops_once_it_has_enough() {
    let mut app = app();
    for i in 0..100 {
        app.files.insert(
            format!("{ROOT}/Many/{i:03}.md"),
            format!("first line\nNeedle {i}\n"),
        );
    }
    let found = app.ok(
        "documents_search",
        json!({"workspace": "Work", "query": "needle", "limit": 3}),
    );
    assert_eq!(found["truncated"], true);
    assert_eq!(
        found["matches"],
        json!([
            {"path": "Many/000.md", "kind": "markdown", "in": "text", "line": "Needle 0"},
            {"path": "Many/001.md", "kind": "markdown", "in": "text", "line": "Needle 1"},
            {"path": "Many/002.md", "kind": "markdown", "in": "text", "line": "Needle 2"},
        ])
    );
    // One batch, not all 103 documents.
    assert_eq!(app.asked.iter().filter(|want| *want == "text").count(), 32);
}

#[test]
fn reading_text_with_its_revision_a_table_with_its_fields_and_a_page_of_rows() {
    let mut app = app();
    let read = app.ok(
        "document_read",
        json!({"workspace": "Work", "path": "Notes/Plan.md"}),
    );
    assert_eq!(
        read["revision"],
        version_of("# Plan\n\nShip the tools.\nThen the server.\n")
    );
    assert_eq!(read["kind"], "markdown");
    assert_eq!(
        app.ok(
            "document_read",
            json!({"workspace": "Work", "path": "Draft.textbundle"})
        )["text"],
        "A bundle.\n"
    );
    let table = app.ok(
        "document_read",
        json!({"workspace": "Work", "path": "Projects.table", "offset": 1, "limit": 5}),
    );
    assert_eq!(
        table["rows"],
        json!({"table": "Projects", "offset": 1, "total": 2, "rows": [{"id": "b", "Name": "Server"}]})
    );
    assert_eq!(table["tables"][0]["rows"], 2);
    assert_eq!(
        app.refused(
            "document_read",
            json!({"workspace": "Work", "path": "photo.png"})
        )
        .0,
        "unsupported"
    );
    assert_eq!(
        app.refused(
            "document_read",
            json!({"workspace": "Work", "path": "Notes/Missing.md"})
        )
        .0,
        "not_found"
    );
}

#[test]
fn paths_stay_inside_the_workspace_and_never_reach_what_is_hidden_in_it() {
    let mut app = app();
    for path in [
        "../Home/x.md",
        "/etc/passwd",
        ".workspace/manifest.json",
        "Notes/../../x.md",
        "Notes\\x.md",
        "a//b.md",
    ] {
        assert_eq!(
            app.refused("document_read", json!({"workspace": "Work", "path": path}))
                .0,
            "invalid",
            "{path}"
        );
    }
    // Nothing was read for any of them.
    assert!(!app.asked.iter().any(|want| want == "text"));
}

#[test]
fn input_is_checked_before_an_operation_runs() {
    let mut app = app();
    assert!(app
        .refused("document_read", json!({"workspace": "Work"}))
        .1
        .contains("path is missing"));
    assert!(app
        .refused(
            "document_read",
            json!({"workspace": "Work", "path": "Notes/Plan.md", "extra": 1})
        )
        .1
        .contains("extra isn't something"));
    assert!(app
        .refused(
            "document_read",
            json!({"workspace": "Work", "path": "Projects.table", "limit": 10_000})
        )
        .1
        .contains("at most 500"));
    assert_eq!(app.refused("no_such_operation", json!({})).0, "not_found");
    // Refused before the app was asked for anything.
    assert!(app.asked.is_empty());
}

#[test]
fn an_edit_names_its_revision_and_each_find_must_be_there_once() {
    let mut app = app();
    let read = app.files[&plan()].clone();
    let revision = app.ok(
        "document_read",
        json!({"workspace": "Work", "path": "Notes/Plan.md"}),
    )["revision"]
        .clone();
    let done = app.ok(
        "markdown_edit",
        json!({"workspace": "Work", "path": "Notes/Plan.md", "revision": revision, "edits": [{"find": "Ship the tools.", "replace": "Shipped the tools."}], "append": "- [ ] App Intents\n"}),
    );
    assert_eq!(
        app.files[&plan()],
        "# Plan\n\nShipped the tools.\nThen the server.\n- [ ] App Intents\n"
    );
    assert_eq!(
        done,
        json!({"path": "Notes/Plan.md", "revision": version_of(&app.files[&plan()]), "changed": true})
    );
    assert_eq!(app.saves, [plan()]);
    // Saved against the text it was read at, so a version written since is kept as well.
    assert_eq!(app.based_on, [Some(read)]);
    // The same revision again: someone (the agent itself) changed it since.
    assert_eq!(app.refused("markdown_edit", json!({"workspace": "Work", "path": "Notes/Plan.md", "revision": revision, "append": "x"})).0, "changed");
    let now = done["revision"].clone();
    let edit = |edits: J| json!({"workspace": "Work", "path": "Notes/Plan.md", "revision": now, "edits": edits});
    assert!(app
        .refused(
            "markdown_edit",
            edit(json!([{"find": "nowhere", "replace": ""}]))
        )
        .1
        .contains("isn't in the document"));
    assert!(app
        .refused(
            "markdown_edit",
            edit(json!([{"find": "the", "replace": "a"}]))
        )
        .1
        .contains("more than once"));
    // A failed edit saves nothing, even when an earlier one in the list would have applied.
    app.refused(
        "markdown_edit",
        edit(json!([{"find": "Shipped", "replace": "Done"}, {"find": "nowhere", "replace": ""}])),
    );
    // An edit that changes nothing saves nothing.
    assert_eq!(
        app.ok(
            "markdown_edit",
            edit(json!([{"find": "Shipped", "replace": "Shipped"}]))
        )["changed"],
        false
    );
    assert_eq!(app.saves.len(), 1);
    assert_eq!(
        app.refused(
            "markdown_edit",
            json!({"workspace": "Work", "path": "Board.canvas", "revision": now, "append": "x"})
        )
        .0,
        "unsupported"
    );
    assert_eq!(
        app.refused(
            "markdown_edit",
            json!({"workspace": "Work", "path": "Notes/Plan.md", "revision": now})
        )
        .0,
        "invalid"
    );
}

#[test]
fn an_edit_finds_text_that_is_not_ascii_and_counts_overlapping_occurrences() {
    let mut app = app();
    app.files
        .insert(format!("{ROOT}/Café.md"), "né né\naaa\n".into());
    let revision = version_of("né né\naaa\n");
    let edit = |find: &str| json!({"workspace": "Work", "path": "Café.md", "revision": revision, "edits": [{"find": find, "replace": "x"}]});
    assert!(app
        .refused("markdown_edit", edit("né"))
        .1
        .contains("more than once"));
    assert!(app
        .refused("markdown_edit", edit("aa"))
        .1
        .contains("more than once"));
    assert_eq!(app.ok("markdown_edit", edit("é n"))["changed"], true);
    assert_eq!(app.files[&format!("{ROOT}/Café.md")], "nxé\naaa\n");
}

#[test]
fn creating_by_kind_never_over_a_document_a_canvas_as_json_canvas_a_table_empty() {
    let mut app = app();
    let create = |path: &str| json!({"workspace": "Work", "path": path});
    assert_eq!(
        app.ok(
            "document_create",
            json!({"workspace": "Work", "path": "Notes/New.md", "content": "# New\n"})
        ),
        json!({"path": "Notes/New.md", "kind": "markdown", "revision": version_of("# New\n")})
    );
    assert_eq!(app.files[&format!("{ROOT}/Notes/New.md")], "# New\n");
    // A new document isn't an edit of anything.
    assert_eq!(app.based_on, [None]);
    assert_eq!(
        app.refused("document_create", create("Notes/New.md")).0,
        "exists"
    );
    app.ok("document_create", create("Map.canvas"));
    assert_eq!(
        app.files[&format!("{ROOT}/Map.canvas")],
        "{\"nodes\":[],\"edges\":[]}\n"
    );
    assert_eq!(
        app.refused(
            "document_create",
            json!({"workspace": "Work", "path": "Bad.canvas", "content": "[1]"})
        )
        .0,
        "invalid"
    );
    assert_eq!(
        app.refused(
            "document_create",
            json!({"workspace": "Work", "path": "Bad.canvas", "content": "{"})
        )
        .0,
        "invalid"
    );
    app.ok(
        "document_create",
        json!({"workspace": "Work", "path": "Tasks.table", "table": "Tasks"}),
    );
    assert_eq!(
        app.tables[&format!("{ROOT}/Tasks.table")].shape["name"],
        "Tasks"
    );
    assert_eq!(
        app.refused("document_create", create("Projects.table")).0,
        "exists"
    );
    assert_eq!(
        app.refused("document_create", create("Projects.table/rows/x.md"))
            .0,
        "invalid"
    );
    assert_eq!(
        app.refused("document_create", create("photo.jpg")).0,
        "invalid"
    );
    assert_eq!(
        app.refused("document_create", create("New.textbundle")).0,
        "invalid"
    );
    assert_eq!(
        app.refused(
            "document_create",
            json!({"workspace": "Work", "path": "T.table", "content": "x"})
        )
        .0,
        "invalid"
    );
    assert_eq!(
        app.refused(
            "document_create",
            json!({"workspace": "Work", "path": "N.md", "table": "T"})
        )
        .0,
        "invalid"
    );
}

#[test]
fn rows_added_changed_and_removed_through_the_app_only_real_fields() {
    let mut app = app();
    let rows = |rows: J| json!({"workspace": "Work", "path": "Projects.table", "table": "Projects", "rows": rows});
    let mut add = rows(json!([{"Name": "Intents", "Done": false}]));
    add["after"] = "a".into();
    assert_eq!(
        app.ok("table_rows_add", add),
        json!({"added": ["new1"], "problems": []})
    );
    assert_eq!(
        app.changed[0]["changes"],
        json!([{"op": "add", "values": {"Name": "Intents", "Done": false}, "after": "a"}])
    );
    app.ok(
        "table_rows_update",
        rows(json!([{"id": "a", "values": {"Done": true}}])),
    );
    assert_eq!(
        app.changed[1]["changes"],
        json!([{"op": "set", "id": "a", "values": {"Done": true}}])
    );
    app.ok(
        "table_rows_delete",
        json!({"workspace": "Work", "path": "Projects.table", "table": "Projects", "ids": ["b"]}),
    );
    assert_eq!(
        app.changed[2]["changes"],
        json!([{"op": "delete", "id": "b"}])
    );
    assert_eq!(
        app.tables[&format!("{ROOT}/Projects.table")].rows,
        [
            json!({"id": "a", "Name": "Tools", "Done": true}),
            json!({"id": "new1", "Name": "Intents", "Done": false})
        ]
    );
    assert!(app
        .refused(
            "table_rows_update",
            rows(json!([{"id": "a", "values": {"Colour": "red"}}]))
        )
        .1
        .contains("no field \"Colour\""));
    assert!(app
        .refused(
            "table_rows_update",
            rows(json!([{"id": "a", "values": {"Age": 3}}]))
        )
        .1
        .contains("worked out"));
    assert!(app
        .refused("table_rows_add", rows(json!([{"id": "x"}])))
        .1
        .contains("table's to give"));
    let (code, message) = app.refused(
        "table_rows_add",
        json!({"workspace": "Work", "path": "Projects.table", "table": "Nope", "rows": [{}]}),
    );
    assert_eq!(code, "not_found");
    assert!(message.ends_with("Its tables: \"Projects\"."), "{message}");
    assert_eq!(app.changed.len(), 3);
}

#[test]
fn the_persons_access_and_no_more() {
    let mut viewer = app_with_access("view", "Read-only until synced", JOINING);
    let revision = viewer.ok(
        "document_read",
        json!({"workspace": "Work", "path": "Notes/Plan.md"}),
    )["revision"]
        .clone();
    let writes = [
        (
            "markdown_edit",
            json!({"workspace": "Work", "path": "Notes/Plan.md", "revision": revision, "append": "x"}),
        ),
        (
            "document_create",
            json!({"workspace": "Work", "path": "New.md"}),
        ),
        (
            "table_rows_add",
            json!({"workspace": "Work", "path": "Projects.table", "table": "Projects", "rows": [{"Name": "x"}]}),
        ),
        (
            "table_rows_delete",
            json!({"workspace": "Work", "path": "Projects.table", "table": "Projects", "ids": ["a"]}),
        ),
    ];
    for (name, input) in writes {
        // Refused in the app's own words for why.
        assert_eq!(
            viewer.refused(name, input),
            ("read_only".into(), JOINING.into()),
            "{name}"
        );
    }
    assert!(viewer.saves.is_empty() && viewer.changed.is_empty());

    let mut revoked = app_with_access(
        "revoked",
        "Access removed",
        "Your access to this workspace was removed.",
    );
    let create = json!({"workspace": "Work", "path": "New.md"});
    assert_eq!(
        revoked.refused("document_create", create.clone()),
        (
            "read_only".into(),
            "Your access to this workspace was removed.".into()
        )
    );

    // A workspace that isn't open: nothing changes, and reading still works.
    let mut closed = app();
    closed.workspaces[0]["open"] = false.into();
    assert_eq!(closed.refused("document_create", create).0, "not_open");
    assert_eq!(
        closed.ok(
            "document_read",
            json!({"workspace": "Work", "path": "Notes/Ideas.txt"})
        )["text"],
        "Live share, one day.\n"
    );
}

#[test]
fn an_app_that_does_not_read_tables_says_so_and_one_that_fails_is_passed_on() {
    let mut app = app();
    app.reads_tables = false;
    assert_eq!(
        app.refused(
            "document_read",
            json!({"workspace": "Work", "path": "Projects.table"})
        )
        .0,
        "unsupported"
    );

    // The app couldn't save: the operation fails with the app's words.
    let run = |have: J| -> J {
        let input = json!({"name": "document_create", "input": {"workspace": "Work", "path": "New.md"}, "have": have});
        serde_json::from_str(&call("run", &input.to_string())).unwrap()
    };
    let workspaces =
        json!({"workspaces": [{"id": "ws-1", "name": "Work", "folder": ROOT, "open": true}]});
    let text = json!({"text": null});
    let asks = run(json!({"workspaces": workspaces, format!("text:{ROOT}/New.md"): text}));
    assert_eq!(
        asks["needs"],
        json!([{"want": "save", "path": format!("{ROOT}/New.md"), "text": "", "key": format!("save:{ROOT}/New.md")}])
    );
    let failed = run(
        json!({"workspaces": workspaces, format!("text:{ROOT}/New.md"): text, format!("save:{ROOT}/New.md"): {"error": "The disk is full."}}),
    );
    assert_eq!(
        failed,
        json!({"ok": false, "code": "failed", "message": "The disk is full."})
    );
}

#[test]
fn a_long_document_is_read_in_part_and_says_so() {
    let mut app = app();
    let long = "é".repeat(1_000_001);
    app.files.insert(format!("{ROOT}/Long.md"), long.clone());
    let read = app.ok(
        "document_read",
        json!({"workspace": "Work", "path": "Long.md"}),
    );
    assert_eq!(read["truncated"], true);
    assert_eq!(read["text"].as_str().unwrap().chars().count(), 1_000_000);
    // The revision is of the whole document, so an edit is still checked against all of it.
    assert_eq!(read["revision"], version_of(&long));
}
