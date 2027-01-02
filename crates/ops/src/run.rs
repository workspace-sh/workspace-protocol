//! What each operation does.
//!
//! An operation only asks. It never reads a disk, appends to a log or opens
//! a table itself: it says what it needs from the app, the app does that its
//! own way (its own save, its own table library, its own access to files)
//! and runs the operation again with the answers. Running is pure: the same
//! input and answers always give the same outcome, so a run can be repeated
//! as answers arrive.
//!
//! An agent has the person's access and no more: it changes only an open
//! workspace this device can edit, refused in the words the app uses for the
//! same reason. A text edit names the revision it was read at, and is
//! refused if the document has changed since, rather than overwriting
//! someone's edit. Operations never run a document's actions; those keep
//! their own consent.
//!
//! # What an operation asks for
//!
//! Each need is `{"key", "want", ...}`; the app's answer goes in `have[key]`.
//! Paths in a need are absolute: a workspace's folder joined to a path that
//! was checked to stay inside it, with no hidden part. Any answer may be
//! `{"error": "…"}` when the app couldn't do it; the operation then fails
//! with those words.
//!
//! | `want`        | with                              | answer |
//! |---------------|-----------------------------------|--------|
//! | `workspaces`  |                                   | `{"workspaces": [{"id", "name", "folder", "open", "access"?, "note"?, "refusal"?}]}` |
//! | `files`       | `folder`                          | `{"files": [...]}`: every file under it, relative, hidden ones left out; a package as its files or as itself |
//! | `text`        | `path`                            | `{"text": "…"}`, or `{"text": null}` when there's none (a TextBundle's: its text file) |
//! | `save`        | `path`, `text`, `basedOn`?        | `{}`: saved as the app saves a person's edit, on disk and in the workspace |
//! | `tables`      | `path`                            | `{"tables": [{"name", "fields": [{"name", "type", "computed"?, "choices"?}], "rows"}]}`, `{"tables": null}` when there's no table document, or `{"unsupported": true}` |
//! | `rows`        | `path`, `table`, `offset`, `limit`| `{"rows": [{"id", ...}], "total"}` |
//! | `change`      | `path`, `table`, `changes`        | `{"added": [ids], "problems": [...]}` |
//! | `createTable` | `path`, `table`                   | `{}` |
//!
//! A workspace's `access` is `edit`, `view` or `revoked` (`edit` if not
//! given); `note` and `refusal` are the app's own words for anything but
//! `edit`: a short one for a list, and the sentence a refused change gives.

use serde_json::{json, Map, Value as J};

use crate::names::{document_path_of, is_text_bundle, kind_of, path_in, version_of, Kind};
use crate::registry::{limits, operation};
use crate::schema::mismatch;

/// Why an operation refused, as a code an adapter can map.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Code {
    Invalid,
    NotFound,
    Exists,
    NotOpen,
    ReadOnly,
    Changed,
    Unsupported,
    /// The app couldn't do what was asked of it.
    Failed,
}

impl Code {
    pub fn as_str(self) -> &'static str {
        match self {
            Code::Invalid => "invalid",
            Code::NotFound => "not_found",
            Code::Exists => "exists",
            Code::NotOpen => "not_open",
            Code::ReadOnly => "read_only",
            Code::Changed => "changed",
            Code::Unsupported => "unsupported",
            Code::Failed => "failed",
        }
    }
}

/// Why a run stopped short of a result.
enum Stop {
    /// The app is asked for these, and the operation run again with them.
    Needs(Vec<J>),
    /// Refused, in words to pass on.
    Refused(Code, String),
}

type Step<T> = Result<T, Stop>;

fn refuse<T>(code: Code, message: impl Into<String>) -> Step<T> {
    Err(Stop::Refused(code, message.into()))
}

/// How many documents' text a search asks for at once.
const SEARCH_BATCH: usize = 32;

const EMPTY_CANVAS: &str = "{\"nodes\":[],\"edges\":[]}\n";

/// Run the operation `name` with `input`, given what the app has answered
/// so far. See [`crate::call`] for what comes back.
pub fn run(name: &str, input: Option<&J>, have: &Map<String, J>) -> J {
    let Some(op) = operation(name) else {
        return refused(Code::NotFound, &format!("There's no operation \"{name}\"."));
    };
    let empty = json!({});
    let input = match input {
        None | Some(J::Null) => &empty,
        Some(input) => input,
    };
    if let Some(wrong) = mismatch(&op.input, input, "input") {
        return refused(Code::Invalid, &wrong);
    }
    let app = App { have };
    let outcome = match name {
        "workspaces_list" => workspaces_list(&app),
        "documents_list" => documents_list(&app, input),
        "documents_search" => documents_search(&app, input),
        "document_read" => document_read(&app, input),
        "document_create" => document_create(&app, input),
        "markdown_edit" => markdown_edit(&app, input),
        "table_rows_add" => {
            let after = input.get("after").and_then(J::as_str);
            let changes = list(input, "rows").iter().map(|values| match after {
                Some(after) => json!({ "op": "add", "values": values, "after": after }),
                None => json!({ "op": "add", "values": values }),
            });
            change_rows(&app, input, changes.collect())
        }
        "table_rows_update" => {
            let changes = list(input, "rows")
                .iter()
                .map(|row| json!({ "op": "set", "id": row["id"], "values": row["values"] }));
            change_rows(&app, input, changes.collect())
        }
        "table_rows_delete" => {
            let changes = list(input, "ids")
                .iter()
                .map(|id| json!({ "op": "delete", "id": id }));
            change_rows(&app, input, changes.collect())
        }
        // In the registry, with nothing here to run it: a mistake in this crate.
        _ => refuse(Code::Unsupported, format!("\"{name}\" can't be run yet.")),
    };
    match outcome {
        Ok(result) => json!({ "ok": true, "result": result }),
        Err(Stop::Needs(needs)) => json!({ "needs": needs }),
        Err(Stop::Refused(code, message)) => refused(code, &message),
    }
}

fn refused(code: Code, message: &str) -> J {
    json!({ "ok": false, "code": code.as_str(), "message": message })
}

// ---- The app, as its answers so far ----

struct App<'a> {
    have: &'a Map<String, J>,
}

impl<'a> App<'a> {
    /// The app's answer to `want`, or a stop that asks for it.
    fn ask(&self, key: String, mut want: J) -> Step<&'a J> {
        match self.have.get(&key) {
            Some(answer) => match answer.get("error") {
                Some(error) => refuse(
                    Code::Failed,
                    error.as_str().unwrap_or("It couldn't be done."),
                ),
                None => Ok(answer),
            },
            None => {
                want["key"] = J::String(key);
                Err(Stop::Needs(vec![want]))
            }
        }
    }

    fn workspaces(&self) -> Step<Vec<Workspace<'a>>> {
        let answer = self.ask("workspaces".into(), json!({ "want": "workspaces" }))?;
        Ok(list(answer, "workspaces")
            .iter()
            .map(Workspace::of)
            .collect())
    }

    fn files(&self, folder: &str) -> Step<Vec<&'a str>> {
        let answer = self.ask(
            format!("files:{folder}"),
            json!({ "want": "files", "folder": folder }),
        )?;
        Ok(list(answer, "files").iter().filter_map(J::as_str).collect())
    }

    fn text_need(path: &str) -> (String, J) {
        (
            format!("text:{path}"),
            json!({ "want": "text", "path": path }),
        )
    }

    /// A document's text, or `None` if there's none there.
    fn text(&self, path: &str) -> Step<Option<&'a str>> {
        let (key, want) = Self::text_need(path);
        Ok(self.ask(key, want)?.get("text").and_then(J::as_str))
    }

    fn save(&self, path: &str, text: &str, based_on: Option<&str>) -> Step<()> {
        let mut want = json!({ "want": "save", "path": path, "text": text });
        if let Some(based_on) = based_on {
            want["basedOn"] = J::String(based_on.into());
        }
        self.ask(format!("save:{path}"), want).map(|_| ())
    }

    /// A table document's tables, or `None` if there's no table document there.
    fn tables(&self, path: &str) -> Step<Option<&'a [J]>> {
        let answer = self.ask(
            format!("tables:{path}"),
            json!({ "want": "tables", "path": path }),
        )?;
        if answer.get("unsupported") == Some(&J::Bool(true)) {
            return refuse(
                Code::Unsupported,
                "Tables can't be read or changed from here yet.",
            );
        }
        Ok(answer
            .get("tables")
            .and_then(J::as_array)
            .map(Vec::as_slice))
    }
}

// ---- Workspaces, paths, access ----

struct Workspace<'a> {
    id: &'a str,
    name: &'a str,
    folder: &'a str,
    open: bool,
    access: &'a str,
    note: Option<&'a str>,
    refusal: Option<&'a str>,
}

impl<'a> Workspace<'a> {
    fn of(value: &'a J) -> Self {
        let text = |key: &str| value.get(key).and_then(J::as_str);
        Workspace {
            id: text("id").unwrap_or(""),
            name: text("name").unwrap_or(""),
            folder: text("folder").unwrap_or(""),
            open: value.get("open") == Some(&J::Bool(true)),
            access: text("access").unwrap_or("edit"),
            note: text("note"),
            refusal: text("refusal"),
        }
    }

    /// A checked path inside this workspace, as the app is given it.
    fn join(&self, path: &str) -> String {
        format!("{}/{}", self.folder.trim_end_matches('/'), path)
    }

    /// Passes if it's open and this device can edit it; refused otherwise,
    /// as the app words it.
    fn editable(&self) -> Step<()> {
        if !self.open {
            return refuse(
                Code::NotOpen,
                format!("\"{}\" isn't open in Workspace on this device; open it there to change its documents.", self.name),
            );
        }
        if self.access != "edit" {
            return refuse(
                Code::ReadOnly,
                self.refusal
                    .unwrap_or("This device can't edit this workspace."),
            );
        }
        Ok(())
    }
}

fn quoted<'a>(names: impl Iterator<Item = &'a str>) -> String {
    names
        .map(|name| format!("\"{name}\""))
        .collect::<Vec<_>>()
        .join(", ")
}

/// A workspace by its id, or by its name when only one has it.
fn workspace_of<'a>(app: &App<'a>, input: &J) -> Step<Workspace<'a>> {
    let wanted = text(input, "workspace");
    let mut all = app.workspaces()?;
    if let Some(at) = all.iter().position(|w| w.id == wanted) {
        return Ok(all.swap_remove(at));
    }
    let lower = wanted.to_lowercase();
    let named: Vec<usize> = (0..all.len())
        .filter(|&i| all[i].name.to_lowercase() == lower)
        .collect();
    match named[..] {
        [at] => Ok(all.swap_remove(at)),
        [] => {
            let names = quoted(all.iter().map(|w| w.name));
            let theirs = if names.is_empty() {
                String::new()
            } else {
                format!(" Its workspaces: {names}.")
            };
            refuse(
                Code::NotFound,
                format!("There's no workspace \"{wanted}\" on this device.{theirs}"),
            )
        }
        _ => refuse(
            Code::Invalid,
            format!(
                "More than one workspace is called \"{wanted}\"; give its id (workspaces_list)."
            ),
        ),
    }
}

/// A path the input gave, checked to be inside the workspace.
fn checked(path: &str) -> Step<&str> {
    match path_in(path) {
        Some(path) => Ok(path),
        None => refuse(
            Code::Invalid,
            format!("\"{path}\" isn't a path inside the workspace: give it from the workspace's folder, like \"Notes/Plan.md\"."),
        ),
    }
}

fn text<'a>(input: &'a J, key: &str) -> &'a str {
    input.get(key).and_then(J::as_str).unwrap_or("")
}

fn list<'a>(value: &'a J, key: &str) -> &'a [J] {
    value
        .get(key)
        .and_then(J::as_array)
        .map_or(&[], Vec::as_slice)
}

fn whole(input: &J, key: &str, otherwise: usize) -> usize {
    input
        .get(key)
        .and_then(J::as_f64)
        .map_or(otherwise, |n| n as usize)
}

// ---- Documents ----

struct Document<'a> {
    path: &'a str,
    kind: Kind,
}

impl Document<'_> {
    fn json(&self) -> J {
        json!({ "path": self.path, "kind": self.kind.as_str() })
    }
}

/// A workspace's documents, each once (a package's files are one document),
/// with their kinds, by path: letters before case.
fn documents_in<'a>(app: &App<'a>, found: &Workspace) -> Step<Vec<Document<'a>>> {
    let mut documents: Vec<Document> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for file in app.files(found.folder)? {
        if file.split('/').any(|part| part.starts_with('.')) {
            continue;
        }
        let path = document_path_of(file);
        if !seen.insert(path) {
            continue;
        }
        if let Some(kind) = kind_of(path) {
            documents.push(Document { path, kind });
        }
    }
    documents.sort_by_cached_key(|d| (d.path.to_lowercase(), d.path));
    Ok(documents)
}

fn read_text<'a>(app: &App<'a>, found: &Workspace, path: &str) -> Step<&'a str> {
    match app.text(&found.join(path))? {
        Some(text) => Ok(text),
        None => refuse(
            Code::NotFound,
            format!("There's no document \"{path}\" in \"{}\".", found.name),
        ),
    }
}

fn workspaces_list(app: &App) -> Step<J> {
    let all = app.workspaces()?;
    let shown = all.iter().map(|w| {
        if !w.open {
            return json!({ "id": w.id, "name": w.name, "open": false });
        }
        let mut one = json!({ "id": w.id, "name": w.name, "open": true, "access": w.access });
        if let Some(note) = w.note.filter(|_| w.access != "edit") {
            one["note"] = J::String(note.into());
        }
        one
    });
    Ok(json!({ "workspaces": shown.collect::<Vec<_>>() }))
}

fn documents_list(app: &App, input: &J) -> Step<J> {
    let found = workspace_of(app, input)?;
    let folder = match text(input, "folder") {
        "" => String::new(),
        folder => format!("{}/", checked(folder)?),
    };
    let limit = whole(input, "limit", 200);
    let documents = documents_in(app, &found)?;
    let inside: Vec<&Document> = documents
        .iter()
        .filter(|d| d.path.starts_with(&folder))
        .collect();
    let mut result = json!({
        "documents": inside.iter().take(limit).map(|d| d.json()).collect::<Vec<_>>(),
        "total": inside.len(),
    });
    if inside.len() > limit {
        result["truncated"] = J::Bool(true);
    }
    Ok(result)
}

/// The line of `text` that `query` (lowercase) first occurs on, cut to 300 characters.
fn line_with(text: &str, query: &str) -> Option<String> {
    let lower = text.to_lowercase();
    let at = lower.find(query)?;
    // Lowercasing never adds or removes a line break, so the line's number holds in the text as written.
    let line = lower[..at].matches('\n').count();
    Some(text.split('\n').nth(line)?.chars().take(300).collect())
}

fn documents_search(app: &App, input: &J) -> Step<J> {
    let found = workspace_of(app, input)?;
    let limit = whole(input, "limit", 20);
    let query = text(input, "query").to_lowercase();
    let documents = documents_in(app, &found)?;
    let mut matches: Vec<J> = Vec::new();
    let mut prose: Vec<&Document> = Vec::new();
    for d in &documents {
        if d.path.to_lowercase().contains(&query) {
            let mut one = d.json();
            one["in"] = "path".into();
            matches.push(one);
        } else if d.kind.is_prose() {
            prose.push(d);
        }
    }
    let searched = &prose[..prose.len().min(limits::SEARCHED)];
    for (i, d) in searched.iter().enumerate() {
        // One more than the limit says there were more.
        if matches.len() > limit {
            break;
        }
        let path = found.join(d.path);
        if !app.have.contains_key(&App::text_need(&path).0) {
            // Asked for a few at a time: a search usually ends before it has read them all.
            let needs = searched[i..]
                .iter()
                .map(|d| App::text_need(&found.join(d.path)))
                .filter(|(key, _)| !app.have.contains_key(key))
                .take(SEARCH_BATCH)
                .map(|(key, mut want)| {
                    want["key"] = J::String(key);
                    want
                });
            return Err(Stop::Needs(needs.collect()));
        }
        if let Some(line) = app.text(&path)?.and_then(|text| line_with(text, &query)) {
            let mut one = d.json();
            one["in"] = "text".into();
            one["line"] = J::String(line);
            matches.push(one);
        }
    }
    let truncated = matches.len() > limit || prose.len() > limits::SEARCHED;
    matches.truncate(limit);
    let mut result = json!({ "matches": matches });
    if truncated {
        result["truncated"] = J::Bool(true);
    }
    Ok(result)
}

/// A table document's tables, and the one asked for: by name, or the only
/// one when no name was given.
fn table_shape<'a>(
    app: &App<'a>,
    found: &Workspace,
    path: &str,
    table: Option<&str>,
) -> Step<(&'a [J], Option<&'a J>)> {
    let Some(tables) = app.tables(&found.join(path))? else {
        return refuse(
            Code::NotFound,
            format!(
                "There's no table document \"{path}\" in \"{}\".",
                found.name
            ),
        );
    };
    let Some(table) = table else {
        return Ok((tables, tables.first().filter(|_| tables.len() == 1)));
    };
    match tables
        .iter()
        .find(|t| t.get("name").and_then(J::as_str) == Some(table))
    {
        Some(shape) => Ok((tables, Some(shape))),
        None => refuse(
            Code::NotFound,
            format!(
                "\"{path}\" has no table \"{table}\". Its tables: {}.",
                quoted(tables.iter().map(|t| text(t, "name")))
            ),
        ),
    }
}

fn document_read(app: &App, input: &J) -> Step<J> {
    let found = workspace_of(app, input)?;
    let path = checked(text(input, "path"))?;
    let Some(kind) = kind_of(path) else {
        return refuse(
            Code::Unsupported,
            format!("\"{path}\" isn't a document Workspace reads: Markdown, plain text, a canvas or a table."),
        );
    };
    if kind != Kind::Table {
        let text = read_text(app, &found, path)?;
        let mut result =
            json!({ "path": path, "kind": kind.as_str(), "revision": version_of(text) });
        match text.char_indices().nth(limits::TEXT) {
            None => result["text"] = text.into(),
            Some((end, _)) => {
                result["text"] = text[..end].into();
                result["truncated"] = J::Bool(true);
            }
        }
        return Ok(result);
    }
    let (all, table) = table_shape(app, &found, path, input.get("table").and_then(J::as_str))?;
    let mut result = json!({ "path": path, "kind": kind.as_str(), "tables": all });
    let Some(table) = table else {
        return Ok(result);
    };
    let name = text(table, "name");
    let offset = whole(input, "offset", 0);
    let limit = whole(input, "limit", 100);
    let at = found.join(path);
    let page = app.ask(
        format!("rows:{at}:{name}:{offset}:{limit}"),
        json!({ "want": "rows", "path": at, "table": name, "offset": offset, "limit": limit }),
    )?;
    result["rows"] = json!({
        "table": name,
        "offset": offset,
        "total": page.get("total").cloned().unwrap_or(J::Null),
        "rows": list(page, "rows"),
    });
    Ok(result)
}

/// A canvas's text is JSON Canvas: an object whose nodes and edges, if
/// given, are lists.
fn check_canvas(text: &str) -> Step<()> {
    let Ok(value) = serde_json::from_str::<J>(text) else {
        return refuse(
            Code::Invalid,
            "A canvas is JSON Canvas, and this isn't JSON.",
        );
    };
    let lists = |key: &str| value.get(key).is_none_or(J::is_array);
    if !value.is_object() || !lists("nodes") || !lists("edges") {
        return refuse(
            Code::Invalid,
            "A canvas is JSON Canvas: an object with \"nodes\" and \"edges\" lists.",
        );
    }
    Ok(())
}

fn document_create(app: &App, input: &J) -> Step<J> {
    let found = workspace_of(app, input)?;
    let path = checked(text(input, "path"))?;
    let kind = match kind_of(path) {
        Some(kind) if !is_text_bundle(path) => kind,
        _ => {
            return refuse(
                Code::Invalid,
                "Name the document for its kind: \".md\", \".txt\", \".canvas\" or \".table\".",
            )
        }
    };
    if document_path_of(path) != path {
        return refuse(
            Code::Invalid,
            format!("\"{path}\" is inside another document."),
        );
    }
    found.editable()?;
    let at = found.join(path);
    let content = input.get("content").and_then(J::as_str);
    let table = input.get("table").and_then(J::as_str);
    let exists = || {
        refuse(
            Code::Exists,
            format!("There's a document \"{path}\" already."),
        )
    };
    if kind == Kind::Table {
        if content.is_some() {
            return refuse(
                Code::Invalid,
                "A table document starts empty; add rows with table_rows_add.",
            );
        }
        if app.tables(&at)?.is_some() {
            return exists();
        }
        let table = table.unwrap_or("Table");
        app.ask(
            format!("createTable:{at}"),
            json!({ "want": "createTable", "path": at, "table": table }),
        )?;
        return Ok(json!({ "path": path, "kind": kind.as_str() }));
    }
    if table.is_some() {
        return refuse(Code::Invalid, "\"table\" is for a table document.");
    }
    if app.text(&at)?.is_some() {
        return exists();
    }
    let text = content.unwrap_or(if kind == Kind::Canvas {
        EMPTY_CANVAS
    } else {
        ""
    });
    if kind == Kind::Canvas {
        check_canvas(text)?;
    }
    app.save(&at, text, None)?;
    Ok(json!({ "path": path, "kind": kind.as_str(), "revision": version_of(text) }))
}

fn markdown_edit(app: &App, input: &J) -> Step<J> {
    let found = workspace_of(app, input)?;
    let path = checked(text(input, "path"))?;
    if !kind_of(path).is_some_and(Kind::is_prose) {
        return refuse(
            Code::Unsupported,
            format!("\"{path}\" isn't Markdown or plain text."),
        );
    }
    let edits = list(input, "edits");
    let append = input.get("append").and_then(J::as_str);
    if edits.is_empty() && append.is_none() {
        return refuse(Code::Invalid, "Give edits, text to append, or both.");
    }
    found.editable()?;
    let before = read_text(app, &found, path)?;
    let revision = text(input, "revision");
    if version_of(before) != revision {
        return refuse(
            Code::Changed,
            format!("\"{path}\" has changed since that revision; read it again and make the edit against what's there now."),
        );
    }
    let mut after = before.to_owned();
    for (i, edit) in edits.iter().enumerate() {
        let find = text(edit, "find");
        let Some(at) = after.find(find) else {
            return refuse(
                Code::Invalid,
                format!("edits[{i}]: its \"find\" isn't in the document."),
            );
        };
        // Again from the next character on, so an occurrence that overlaps the first counts too.
        let next = at + after[at..].chars().next().map_or(1, char::len_utf8);
        if after[next..].contains(find) {
            return refuse(
                Code::Invalid,
                format!("edits[{i}]: its \"find\" occurs more than once; include more of the text around it."),
            );
        }
        after.replace_range(at..at + find.len(), text(edit, "replace"));
    }
    if let Some(append) = append {
        after.push_str(append);
    }
    if after == before {
        return Ok(json!({ "path": path, "revision": revision, "changed": false }));
    }
    // Against the text it was read at: a version saved since is kept as well, not written over.
    app.save(&found.join(path), &after, Some(before))?;
    Ok(json!({ "path": path, "revision": version_of(&after), "changed": true }))
}

// ---- Tables ----

/// Values an operation may set in a table: only its fields, none worked out
/// from others, never the id.
fn check_values(table: &J, values: &J, at: &str) -> Step<()> {
    let fields = list(table, "fields");
    for key in values.as_object().into_iter().flat_map(Map::keys) {
        if key == "id" {
            return refuse(
                Code::Invalid,
                format!("{at}: a row's id is the table's to give, not set."),
            );
        }
        let Some(field) = fields.iter().find(|f| text(f, "name") == key) else {
            return refuse(
                Code::Invalid,
                format!(
                    "{at}: \"{}\" has no field \"{key}\". Its fields: {}.",
                    text(table, "name"),
                    quoted(fields.iter().map(|f| text(f, "name")))
                ),
            );
        };
        if field.get("computed") == Some(&J::Bool(true)) {
            return refuse(
                Code::Invalid,
                format!("{at}: \"{key}\" is worked out from other fields, so it can't be set."),
            );
        }
    }
    Ok(())
}

fn change_rows(app: &App, input: &J, changes: Vec<J>) -> Step<J> {
    let found = workspace_of(app, input)?;
    let path = checked(text(input, "path"))?;
    found.editable()?;
    let name = text(input, "table");
    let (_, table) = table_shape(app, &found, path, Some(name))?;
    for (i, change) in changes.iter().enumerate() {
        if let (Some(table), Some(values)) = (table, change.get("values")) {
            check_values(table, values, &format!("rows[{i}]"))?;
        }
    }
    let at = found.join(path);
    let done = app.ask(
        format!("change:{at}:{name}"),
        json!({ "want": "change", "path": at, "table": name, "changes": changes }),
    )?;
    Ok(json!({ "added": list(done, "added"), "problems": list(done, "problems") }))
}
