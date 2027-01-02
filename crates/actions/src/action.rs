//! Workspace actions, `workspace-action-v1`: an action read from its EDN and
//! run to completion, or until whoever runs it stops it (`docs/actions/`).
//!
//! An action only asks. Every `env/…` call (a fetch, a read of another file,
//! the time, formatting, a location, a question on screen) is a request the
//! app answers; the evaluator has no network, files or clock of its own. A
//! run that reaches a request it has no answer for stops and says what it
//! needs. The app performs it and runs the action again with every answer so
//! far. The same action, inputs and answers always give the same result, and
//! the answers it used are its run record.
//!
//! A request outside what the action declares in `:needs`, or outside what
//! this device has granted, is refused here, before the app is asked.
//!
//! The language is a small, pure subset of Clojure over EDN values: literals,
//! `let`, `if`, `when`, `do`, `and`, `or`, `fn`, keywords as functions, and
//! the built-ins in `call_builtin`. There is no mutation, no recursion by
//! name, and nothing that outlives the run.

use std::cell::Cell;
use std::rc::Rc;

use workspace_edn::{print, read, Error, Value};

use crate::trigger::{self, Trigger};

/// How the runner protects itself during a run. None of this is part of the
/// spec: the spec's only limit is the runner's timeout, which `run` takes as
/// an interrupt. These stop a run from crashing its runner before the timeout
/// can fire. Deep nesting would overflow the thread's stack, and a single
/// enormous value (`(range 1e12)`) would exhaust memory in one step.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// How much of the thread's stack a run may use, in bytes. It's measured,
    /// not counted in levels, because a level's size differs between debug and
    /// release builds and between platforms. Run on a thread with at least
    /// twice this: the default suits a 512 KiB thread, iOS's smallest.
    pub stack_bytes: usize,
    /// The bytes one value may take, or `None` for no cap.
    pub max_bytes: Option<u64>,
    /// The bytes a run may hold at once, in all its values together, or `None`
    /// for no cap: many values each under `max_bytes` can't add up past it.
    /// A value is counted once however many names it has, and given back when
    /// nothing names it any more.
    pub max_run_bytes: Option<u64>,
    /// The bytes what a run keeps, or shows, may take as EDN.
    pub max_kept_bytes: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            stack_bytes: 256 * 1024,
            max_bytes: Some(256 * 1024 * 1024),
            max_run_bytes: Some(256 * 1024 * 1024),
            max_kept_bytes: crate::size::KEPT_BYTES,
        }
    }
}

/// How deeply a value an action builds may nest. Printing and comparing a
/// value recurse once per level, so this keeps them inside the stack. EDN
/// read from a file is held to the same by the reader.
const MAX_NESTING: usize = 256;

/// Whether `v` nests deeper than `MAX_NESTING`, found without recursion.
fn too_deep(v: &Value) -> bool {
    let mut stack: Vec<(&Value, usize)> = vec![(v, 1)];
    while let Some((v, d)) = stack.pop() {
        if d > MAX_NESTING {
            return true;
        }
        match v {
            Value::Vector(xs) | Value::List(xs) | Value::Set(xs) => {
                stack.extend(xs.iter().map(|x| (x, d + 1)))
            }
            Value::Map(entries) => {
                stack.extend(entries.iter().flat_map(|(k, x)| [(k, d + 1), (x, d + 1)]))
            }
            Value::Tagged(_, x) => stack.push((x, d + 1)),
            _ => {}
        }
    }
    false
}

/// Where this frame sits on the stack, to measure how far a run has grown it.
#[inline(always)]
fn stack_here() -> usize {
    let marker = 0u8;
    std::hint::black_box(&marker) as *const u8 as usize
}

/// How often, in evaluation steps, a run asks the runner whether to stop.
const INTERRUPT_EVERY: u64 = 1024;

/// What a value's slot takes, the unit a value's size is counted in.
const SLOT: usize = std::mem::size_of::<Value>();

/// How many bytes a builtin goes through for one step: a builtin that reads or
/// copies a large value counts as many steps, so the runner is asked whether to
/// stop within it, not only between the steps around it.
const BYTES_PER_STEP: usize = 4096;

/// The bytes a value takes: a slot for it and for everything in it, and its text. Found without recursion.
fn weight(v: &Value) -> usize {
    match v {
        Value::Str(s) | Value::Keyword(s) | Value::Symbol(s) | Value::BigInt(s) => {
            return SLOT + s.len()
        }
        v if length(v).is_none() && !matches!(v, Value::Tagged(..)) => return SLOT,
        _ => {}
    }
    let mut total = 0usize;
    let mut stack: Vec<&Value> = vec![v];
    while let Some(v) = stack.pop() {
        total = total.saturating_add(SLOT);
        match v {
            Value::Vector(xs) | Value::List(xs) | Value::Set(xs) => stack.extend(xs.iter()),
            Value::Map(entries) => stack.extend(entries.iter().flat_map(|(k, x)| [k, x])),
            Value::Tagged(t, x) => {
                total = total.saturating_add(t.len());
                stack.push(x);
            }
            Value::Str(s) | Value::Keyword(s) | Value::Symbol(s) | Value::BigInt(s) => {
                total = total.saturating_add(s.len())
            }
            _ => {}
        }
    }
    total
}

/// A collection's items, borrowed: none for a map or anything that isn't a list.
fn seq(v: &Value) -> Option<&[Value]> {
    match v {
        Value::Vector(xs) | Value::List(xs) | Value::Set(xs) => Some(xs),
        Value::Nil => Some(&[]),
        _ => None,
    }
}

/// A list's items, where they are; `list` has made a map's into pairs.
fn items(v: &Value) -> &[Value] {
    seq(v).unwrap_or(&[])
}

/// How many items a collection has, without copying it; none for what isn't one.
fn length(v: &Value) -> Option<usize> {
    match v {
        Value::Map(m) => Some(m.len()),
        other => seq(other).map(<[Value]>::len),
    }
}

/// What an action may ask for: declared by the action in `:needs`, and
/// granted by this device in the same shape. A request needs both.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Needs {
    /// What `env/fetch` may reach. A host alone (`nominatim.openstreetmap.org`)
    /// may be read from, with GET and HEAD. Changing something there needs
    /// the method too, written `[:post "api.example.org"]` and held here as
    /// `POST api.example.org`.
    pub fetch: Vec<String>,
    /// Files that `env/read` may read, by path relative to the document.
    pub read: Vec<String>,
    pub locate: bool,
    pub ask: bool,
    /// Whether the run is told who is running it (`:member`, `:device`).
    pub who: bool,
    /// The `.table`s a run may add a row to, by path relative to the document.
    pub add: Vec<String>,
}

impl Needs {
    pub fn from_value(v: Option<&Value>) -> Result<Needs, String> {
        let mut needs = Needs::default();
        let Some(v) = v else { return Ok(needs) };
        let Value::Map(entries) = v else {
            return Err(":needs is a map".into());
        };
        for (k, v) in entries {
            match k {
                Value::Keyword(k) if k == "fetch" => needs.fetch = fetch_entries(v)?,
                Value::Keyword(k) if k == "read" => needs.read = strings(v, ":needs :read")?,
                Value::Keyword(k) if k == "locate" => needs.locate = v == &Value::Bool(true),
                Value::Keyword(k) if k == "ask" => needs.ask = v == &Value::Bool(true),
                Value::Keyword(k) if k == "who" => needs.who = v == &Value::Bool(true),
                Value::Keyword(k) if k == "add" => needs.add = strings(v, ":needs :add")?,
                // A need a later version adds: kept, and never granted by this one.
                _ => {}
            }
        }
        if let Some(path) = needs
            .add
            .iter()
            .find(|p| !relative_path(p) || !p.ends_with(".table"))
        {
            return Err(format!("{path:?} isn't a .table inside the workspace"));
        }
        for path in &needs.read {
            if !relative_path(path) {
                return Err(format!("{path:?} isn't a path inside the workspace"));
            }
        }
        Ok(needs)
    }

    pub fn to_value(&self) -> Value {
        let list =
            |xs: &[String]| Value::Vector(xs.iter().map(|x| Value::Str(x.clone())).collect());
        Value::Map(vec![
            (kw("fetch"), list(&self.fetch)),
            (kw("read"), list(&self.read)),
            (kw("locate"), Value::Bool(self.locate)),
            (kw("ask"), Value::Bool(self.ask)),
            (kw("who"), Value::Bool(self.who)),
            (kw("add"), list(&self.add)),
        ])
    }
}

fn strings(v: &Value, what: &str) -> Result<Vec<String>, String> {
    match v {
        Value::Vector(xs) | Value::List(xs) | Value::Set(xs) => xs
            .iter()
            .map(|x| match x {
                Value::Str(s) => Ok(s.clone()),
                _ => Err(format!("{what} is a list of strings")),
            })
            .collect(),
        _ => Err(format!("{what} is a list of strings")),
    }
}

/// The methods `env/fetch` can use. GET and HEAD only read.
pub const METHODS: &[&str] = &["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];

/// `:needs :fetch`: each entry a host, or a method and a host.
fn fetch_entries(v: &Value) -> Result<Vec<String>, String> {
    let bad = || {
        ":needs :fetch is a list of hosts, each \"host\" to read from it or [:post \"host\"] to send to it".to_string()
    };
    let (Value::Vector(xs) | Value::List(xs) | Value::Set(xs)) = v else {
        return Err(bad());
    };
    // ASCII alone, so what a person is asked to allow is the name as it is: a
    // name in another script is written as DNS carries it (`xn--…`), and can't
    // pass for one it looks like.
    let is_host = |h: &str| {
        !h.is_empty()
            && h.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
    };
    xs.iter()
        .map(|x| match x {
            Value::Str(s) => match s.split_once(' ') {
                None if is_host(s) => Ok(s.clone()),
                None => Err(format!(
                    "{s:?} isn't a site's name alone, like \"api.example.org\""
                )),
                Some((m, host)) if METHODS.contains(&m) && !host.contains(' ') && is_host(host) => {
                    Ok(s.clone())
                }
                Some(_) => Err(bad()),
            },
            Value::Vector(pair) => match pair.as_slice() {
                [Value::Keyword(m), Value::Str(host)]
                    if METHODS.contains(&m.to_ascii_uppercase().as_str()) && is_host(host) =>
                {
                    let m = m.to_ascii_uppercase();
                    Ok(if m == "GET" || m == "HEAD" {
                        host.clone()
                    } else {
                        format!("{m} {host}")
                    })
                }
                _ => Err(bad()),
            },
            _ => Err(bad()),
        })
        .collect()
}

/// Headers an action may not set: who the request is from and how it's
/// carried are the app's to say, never the action's.
const APP_HEADERS: &[&str] = &[
    "authorization",
    "cookie",
    "host",
    "user-agent",
    "content-length",
    "connection",
    "proxy-authorization",
    "transfer-encoding",
    "upgrade",
    "origin",
    "referer",
];

/// A path inside the workspace: relative, with no `..`, no empty part and no backslash.
fn relative_path(p: &str) -> bool {
    !p.is_empty()
        && !p.starts_with('/')
        && !p.contains('\\')
        && p.split('/').all(|part| !part.is_empty() && part != "..")
}

/// An action as its document stores it.
#[derive(Debug, Clone)]
pub struct Action {
    /// What a person can do to one of its values, in order, each with its
    /// label. A tap runs the first.
    pub commands: Vec<(String, String)>,
    /// `:title`, the document's own words for it: what heads its commands.
    pub title: Option<String>,
    pub id: String,
    /// `:on`, read: a document trigger or a clock. `crate::window::due` says when a clock is due.
    pub on: Trigger,
    /// `:fresh`, how long a kept value is good for, as an ISO 8601 duration.
    pub fresh: Option<String>,
    /// `:as`, how its values are shown: a template, or a map of named ones.
    pub look: Option<Value>,
    pub needs: Needs,
    params: Vec<Value>,
    body: Vec<Value>,
}

impl Action {
    /// The choices of each question it asks, where they're written in it.
    pub fn asks(&self) -> Vec<serde_json::Value> {
        crate::choices::written(&self.body)
    }
}

/// Read an action's EDN: a map with `:id` (a keyword) and `:fn`, `(fn [request env ctx] …)`.
pub fn parse_action(text: &str) -> Result<Action, Error> {
    let fail = |m: String| Error {
        message: m,
        line: None,
        column: None,
    };
    let value = read(text)?;
    let Value::Map(entries) = &value else {
        return Err(fail("an action is a map".into()));
    };
    let get = |name: &str| {
        entries
            .iter()
            .find(|(k, _)| matches!(k, Value::Keyword(k) if k == name))
            .map(|(_, v)| v)
    };
    if let Some(v) = get("v") {
        if v != &Value::Int(1) {
            return Err(fail(format!(
                "this is version {}, and only version 1 can run here",
                print(v)
            )));
        }
    }
    let id = match get("id") {
        Some(Value::Keyword(k)) => k.clone(),
        _ => return Err(fail("an action's :id is a keyword, like :geo/place".into())),
    };
    let fresh = match get("fresh") {
        None => None,
        Some(Value::Map(m)) => Some(duration(m).map_err(fail)?),
        Some(_) => return Err(fail(":fresh is a map, like {:minutes 2}".into())),
    };
    let needs = Needs::from_value(get("needs")).map_err(fail)?;
    let (params, body) = match get("fn") {
        Some(Value::List(items)) if matches!(items.first(), Some(Value::Symbol(s)) if s == "fn") => {
            match items.get(1) {
                Some(Value::Vector(params)) if params.len() <= 3 && items.len() > 2 => {
                    (params.clone(), items[2..].to_vec())
                }
                _ => {
                    return Err(fail(
                        ":fn takes up to three arguments, [request env ctx], and has a body".into(),
                    ))
                }
            }
        }
        _ => return Err(fail("an action's :fn is (fn [request env ctx] …)".into())),
    };
    for p in &params {
        check_pattern(p).map_err(fail)?;
    }
    let on = trigger::parse(get("on")).map_err(fail)?;
    let commands = commands(get("commands")).map_err(fail)?;
    let title = match get("title") {
        None => None,
        Some(Value::Str(t)) => Some(
            crate::template::one_line(t, LABEL_CHARS)
                .ok_or_else(|| fail("an action's :title says something".into()))?,
        ),
        Some(_) => {
            return Err(fail(
                "an action's :title is text, like \"Daily word\"".into(),
            ))
        }
    };
    Ok(Action {
        commands,
        title,
        id,
        on,
        fresh,
        look: get("as").cloned(),
        needs,
        params,
        body,
    })
}

/// The most commands an action may offer, and the longest a label may be.
const COMMANDS: usize = 6;
const LABEL_CHARS: usize = 40;

/// `:commands [[:reveal "Reveal"] [:flag "Flag"]]`, each a name and what a
/// person sees. A tap runs the first.
fn commands(v: Option<&Value>) -> Result<Vec<(String, String)>, String> {
    const SHAPE: &str = ":commands is [[:name \"Label\"] …]";
    let Some(v) = v else {
        return Ok(Vec::new());
    };
    let Value::Vector(items) = v else {
        return Err(SHAPE.into());
    };
    if items.is_empty() || items.len() > COMMANDS {
        return Err(format!("an action has from 1 to {COMMANDS} commands"));
    }
    let mut out: Vec<(String, String)> = Vec::new();
    for item in items {
        let Value::Vector(pair) = item else {
            return Err(SHAPE.into());
        };
        let [Value::Keyword(name), Value::Str(label)] = pair.as_slice() else {
            return Err(SHAPE.into());
        };
        let label = label.trim();
        if label.is_empty() || label.chars().count() > LABEL_CHARS {
            return Err(format!(
                "a command's label has from 1 to {LABEL_CHARS} characters"
            ));
        }
        if label.chars().any(char::is_control) {
            return Err("a command's label is one line of plain text".into());
        }
        if out.iter().any(|(n, _)| n == name) {
            return Err(format!(":{name} is named twice in :commands"));
        }
        out.push((name.clone(), label.to_string()));
    }
    Ok(out)
}

/// `{:days 1 :hours 12}` as an ISO 8601 duration.
fn duration(m: &[(Value, Value)]) -> Result<String, String> {
    const UNITS: [(&str, char); 7] = [
        ("years", 'Y'),
        ("months", 'M'),
        ("weeks", 'W'),
        ("days", 'D'),
        ("hours", 'H'),
        ("minutes", 'M'),
        ("seconds", 'S'),
    ];
    let mut out = String::from("P");
    let known = |k: &Value| matches!(k, Value::Keyword(k) if UNITS.iter().any(|u| u.0 == k));
    if m.is_empty() || !m.iter().all(|(k, _)| known(k)) {
        return Err(
            ":fresh counts :seconds, :minutes, :hours, :days, :weeks, :months or :years".into(),
        );
    }
    for (i, (name, letter)) in UNITS.iter().enumerate() {
        if i == 4 {
            out.push('T');
        }
        match m
            .iter()
            .find(|(k, _)| matches!(k, Value::Keyword(k) if k == name))
        {
            None => {}
            Some((_, Value::Int(n))) if (0..=1_000_000).contains(n) => {
                out.push_str(&format!("{n}{letter}"))
            }
            Some(_) => return Err(format!(":{name} is a whole number")),
        }
    }
    Ok(out.trim_end_matches('T').to_string())
}

/// A template evaluated: `form` with `names` in scope, and nothing to ask
/// with. A template has no request, no `env` and a fixed amount of work.
pub fn evaluate(form: &Value, names: &[(String, Value)]) -> Result<Value, String> {
    let action = Action {
        commands: Vec::new(),
        title: None,
        id: "template".into(),
        on: Trigger::None,
        fresh: None,
        look: None,
        needs: Needs::default(),
        params: vec![],
        body: vec![],
    };
    let input = Input {
        request: Value::Nil,
        ctx: Value::Nil,
        granted: Needs::default(),
        answers: vec![],
    };
    let mut checks = 0u32;
    let mut interrupt = || {
        checks += 1;
        checks > TEMPLATE_CHECKS
    };
    let mut m = Machine {
        action: &action,
        input: &input,
        limits: Limits {
            max_bytes: Some(TEMPLATE_BYTES),
            max_run_bytes: Some(TEMPLATE_BYTES),
            ..Limits::default()
        },
        interrupt: &mut interrupt,
        steps: 0,
        stack_base: stack_here(),
        asked: vec![],
        rng: None,
    };
    meter(0);
    let mut evaluated = || {
        let mut scope = Scope::default();
        for (n, v) in names {
            let v = m.copied(v)?;
            scope = m.with(&scope, n, v)?;
        }
        let v = m.eval(form, &scope)?;
        m.data(v).map(own)
    };
    let out = evaluated();
    out.map_err(|e| match e {
        Stop::Needs(_) => NO_ASKING.into(),
        Stop::Failed(reason, ..) if reason == "refused" => NO_ASKING.into(),
        Stop::Failed(_, message, near) => match near.first() {
            Some(n) => format!("{message}. Did you mean {n}?"),
            None => message,
        },
    })
}

const NO_ASKING: &str = "a template can't ask for anything; the action does that";

/// How much work and memory a template may use.
const TEMPLATE_CHECKS: u32 = 4096;
const TEMPLATE_BYTES: u64 = 4 * 1024 * 1024;

/// How a request the app performed came out.
#[derive(Debug, Clone, PartialEq)]
pub enum Answer {
    Value(Value),
    /// `offline`, `timeout`, `denied` or `error`, and why.
    Failed(String, String),
}

/// What one run is given.
#[derive(Debug, Clone)]
pub struct Input {
    /// The trigger's inputs: a row, a place name.
    pub request: Value,
    /// This run: the trigger, where in the document, who, locale, the last kept value.
    pub ctx: Value,
    /// What this device grants the action.
    pub granted: Needs,
    /// The requests performed so far, by their printed form, and how each came out.
    pub answers: Vec<(String, Answer)>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    /// Ran to completion. `asked` is the run record: each request used and its answer.
    Done {
        keep: Option<Value>,
        /// Put aside on this device for the next run; `nil` clears it.
        state: Option<Value>,
        show: Option<Value>,
        /// A row for the app to add: `{:to "scores.table" :row {…}}`.
        add: Option<Value>,
        asked: Vec<(Value, Value)>,
    },
    /// Stopped at a request with no answer yet: perform it and run again.
    Needs {
        request: Value,
        asked: Vec<(Value, Value)>,
    },
    /// Why it failed, as a kind: `offline`, `timeout`, `denied` or `error` from an answer;
    /// `timeout` too when the runner stops it; `refused` for a request outside what's declared
    /// or granted; `limit` when the runner's self-protection is reached; `failed` for a mistake
    /// in the action. `suggestions` name what was probably meant, when something was misnamed.
    Failed {
        reason: String,
        message: String,
        suggestions: Vec<String>,
        asked: Vec<(Value, Value)>,
    },
}

/// Run `action` once with `input`. `interrupt` is called every so often while
/// it runs; when it returns true (the runner's timeout has passed, or the run
/// was cancelled), the run stops and fails as `timeout`.
pub fn run(
    action: &Action,
    input: &Input,
    limits: Limits,
    interrupt: &mut dyn FnMut() -> bool,
) -> Outcome {
    meter(0);
    let mut m = Machine {
        action,
        input,
        limits,
        interrupt,
        steps: 0,
        stack_base: stack_here(),
        asked: Vec::new(),
        rng: None,
    };
    let result = m.call_action();
    let asked = std::mem::take(&mut m.asked);
    match result {
        Ok(v) => match result_parts(v) {
            Ok(Parts {
                keep,
                state,
                show,
                add,
            }) => {
                if let Some(add) = &add {
                    if let Err((reason, message)) = check_add(add, action, input) {
                        return Outcome::Failed {
                            reason,
                            message,
                            suggestions: vec![],
                            asked,
                        };
                    }
                }
                let cap = limits.max_kept_bytes;
                let large = |v: &Option<Value>, what| {
                    v.as_ref()
                        .filter(|v| crate::size::over(v, cap))
                        .map(|_| crate::size::too_large(what, cap))
                };
                match large(&keep, "what it keeps")
                    .or_else(|| large(&state, "its state"))
                    .or_else(|| large(&show, "what it shows"))
                {
                    None => Outcome::Done {
                        keep,
                        state,
                        show,
                        add,
                        asked,
                    },
                    Some(message) => Outcome::Failed {
                        reason: "limit".into(),
                        message,
                        suggestions: vec![],
                        asked,
                    },
                }
            }
            Err(message) => Outcome::Failed {
                reason: "failed".into(),
                message,
                suggestions: vec![],
                asked,
            },
        },
        Err(Stop::Needs(request)) => Outcome::Needs { request, asked },
        Err(Stop::Failed(reason, message, suggestions)) => Outcome::Failed {
            reason,
            message,
            suggestions,
            asked,
        },
    }
}

/// The parts of a result: what it keeps, what it puts aside for its next run,
/// what it shows, and a row it adds.
struct Parts {
    keep: Option<Value>,
    state: Option<Value>,
    show: Option<Value>,
    add: Option<Value>,
}

/// An action returns `{:keep v}`, `{:show v}`, `{:state s}`, `{:add {…}}`, or more than one.
fn result_parts(v: Val) -> Result<Parts, String> {
    const NONE: &str = "an action returns a map with :keep, :show or :add";
    let entries = match v {
        Val::Data(held) => match own(held) {
            Value::Map(entries) => entries,
            _ => return Err(NONE.into()),
        },
        _ => return Err(NONE.into()),
    };
    let (mut keep, mut state, mut show, mut add) = (None, None, None, None);
    for (k, v) in entries {
        match k {
            Value::Keyword(k) if k == "keep" => keep = Some(v),
            Value::Keyword(k) if k == "state" => state = Some(v),
            Value::Keyword(k) if k == "show" => show = Some(v),
            // `{:add nil}` adds nothing, so `(when won {…})` can be written.
            Value::Keyword(k) if k == "add" => add = Some(v).filter(|v| *v != Value::Nil),
            other => {
                return Err(format!(
                    "an action returns :keep, :state, :show and :add, not {}",
                    print(&other)
                ))
            }
        }
    }
    if keep.is_none() && state.is_none() && show.is_none() && add.is_none() {
        return Err(NONE.into());
    }
    Ok(Parts {
        keep,
        state,
        show,
        add,
    })
}

/// The most fields one added row may have, and the most text in all of them.
const ROW_FIELDS: usize = 64;
const ROW_BYTES: usize = 16 * 1024;

/// Whether this run may add the row it says: the table is declared and granted,
/// a person's tap started the run, and the row is plain values.
fn check_add(add: &Value, action: &Action, input: &Input) -> Result<(), (String, String)> {
    let failed = |m: &str| Err(("failed".to_string(), m.to_string()));
    let refused = |m: String| Err(("refused".to_string(), m));
    const SHAPE: &str =
        ":add is {:to \"scores.table\" :row {…}}, with :table to name one of several";
    let Value::Map(entries) = add else {
        return failed(SHAPE);
    };
    let (mut to, mut row) = (None, None);
    for (k, v) in entries {
        match (k, v) {
            (Value::Keyword(k), Value::Str(path)) if k == "to" => to = Some(path),
            (Value::Keyword(k), Value::Str(_)) if k == "table" => {}
            (Value::Keyword(k), Value::Map(fields)) if k == "row" => row = Some(fields),
            _ => return failed(SHAPE),
        }
    }
    let (Some(to), Some(row)) = (to, row) else {
        return failed(SHAPE);
    };
    if !action.needs.add.contains(to) {
        return refused(format!(
            "the action doesn't declare adding to {to}; add it to :needs :add"
        ));
    }
    if !input.granted_for(&action.needs).add.contains(to) {
        return refused(format!("this device hasn't let the action add to {to}"));
    }
    // Opening a document, a clock or another file never fills a table while nobody's looking.
    let tapped = match field(&input.ctx, "trigger") {
        Some(Value::Vector(v)) => v.first() == Some(&kw("command")),
        t => t == Some(&kw("tap")),
    };
    if !tapped {
        return refused("a row is added only by a run a person's tap started".into());
    }
    if row.is_empty() || row.len() > ROW_FIELDS {
        return failed(&format!("a row has from 1 to {ROW_FIELDS} fields"));
    }
    let mut bytes = 0;
    for (name, value) in row {
        let (Value::Keyword(name) | Value::Str(name)) = name else {
            return failed("a row's fields are named by keywords or text");
        };
        if name == "id" || name.starts_with("x-") {
            return failed(&format!("{name} is the table's own to write"));
        }
        match value {
            Value::Str(s) => bytes += s.len(),
            Value::Float(f) if !f.is_finite() => return failed("a row's number must be finite"),
            Value::Nil | Value::Bool(_) | Value::Int(_) | Value::Float(_) => {}
            _ => return failed("a row holds text, numbers, true, false and nil"),
        }
        bytes += name.len();
    }
    if bytes > ROW_BYTES {
        return Err((
            "limit".into(),
            format!("the row is larger than {} KB", ROW_BYTES / 1024),
        ));
    }
    Ok(())
}

/// A map's value by name, whether the name is a keyword or text.
fn field<'a>(map: &'a Value, name: &str) -> Option<&'a Value> {
    let Value::Map(entries) = map else {
        return None;
    };
    entries
        .iter()
        .find(|(k, _)| matches!(k, Value::Keyword(k) | Value::Str(k) if k == name))
        .map(|(_, v)| v)
}

/// What says who is running: a run has them only when it's allowed to know.
pub(crate) const WHO: &[&str] = &["member", "device"];

/// `ctx` without who is running.
pub(crate) fn anonymous(ctx: &Value) -> Value {
    match ctx {
        Value::Map(entries) => Value::Map(
            entries
                .iter()
                .filter(|(k, _)| {
                    !matches!(k, Value::Keyword(k) | Value::Str(k) if WHO.contains(&k.as_str()))
                })
                .cloned()
                .collect(),
        ),
        other => other.clone(),
    }
}

/// Run an action from text, for the bindings: the action's EDN and an input map,
/// `{:request … :ctx … :granted {…} :answers [[request answer] …]}`, where an answer
/// is `{:value v}` or `{:failed :offline :message "…"}`. Returns the outcome as EDN:
/// `{:status :done :keep … :show … :asked […]}`, `{:status :needs :request … :asked […]}`
/// or `{:status :failed :reason :offline :message "…" :asked […]}`.
pub fn run_text(action: &str, input: &str, interrupt: &mut dyn FnMut() -> bool) -> String {
    let outcome = match (parse_action(action), read_input(input)) {
        (Ok(a), Ok(i)) => run(&a, &i, Limits::default(), interrupt),
        (Err(e), _) => Outcome::Failed {
            reason: "failed".into(),
            message: e.to_string(),
            suggestions: vec![],
            asked: vec![],
        },
        (_, Err(m)) => Outcome::Failed {
            reason: "failed".into(),
            message: m,
            suggestions: vec![],
            asked: vec![],
        },
    };
    print(&outcome_value(&outcome))
}

pub(crate) fn read_input(text: &str) -> Result<Input, String> {
    let v = read(text).map_err(|e| format!("the input: {e}"))?;
    let Value::Map(entries) = v else {
        return Err("the input is a map".into());
    };
    let mut input = Input {
        request: Value::Nil,
        ctx: Value::Nil,
        granted: Needs::default(),
        answers: vec![],
    };
    for (k, v) in entries {
        let Value::Keyword(k) = k else { continue };
        match k.as_str() {
            "request" => input.request = v,
            "ctx" => input.ctx = v,
            "granted" => input.granted = Needs::from_value(Some(&v))?,
            "answers" => {
                let (Value::Vector(pairs) | Value::List(pairs)) = v else {
                    return Err(":answers is a list of [request answer]".into());
                };
                for pair in pairs {
                    match pair {
                        Value::Vector(mut p) if p.len() == 2 => {
                            let answer = p.pop().unwrap();
                            let request = p.pop().unwrap();
                            input.answers.push((print(&request), answer_of(&answer)?));
                        }
                        _ => return Err(":answers is a list of [request answer]".into()),
                    }
                }
            }
            _ => {}
        }
    }
    Ok(input)
}

pub fn answer_of(v: &Value) -> Result<Answer, String> {
    let Value::Map(entries) = v else {
        return Err("an answer is {:value v} or {:failed :offline}".into());
    };
    let get = |name: &str| {
        entries
            .iter()
            .find(|(k, _)| matches!(k, Value::Keyword(k) if k == name))
            .map(|(_, v)| v)
    };
    if let Some(v) = get("value") {
        return Ok(Answer::Value(v.clone()));
    }
    match get("failed") {
        Some(Value::Keyword(reason)) if ["offline", "timeout", "denied", "error"].contains(&reason.as_str()) => {
            let message = match get("message") {
                Some(Value::Str(s)) => s.clone(),
                _ => String::new(),
            };
            Ok(Answer::Failed(reason.clone(), message))
        }
        _ => Err("an answer is {:value v} or {:failed :offline}; a failure is :offline, :timeout, :denied or :error".into()),
    }
}

fn answer_value(a: &Answer) -> Value {
    match a {
        Answer::Value(v) => Value::Map(vec![(kw("value"), v.clone())]),
        Answer::Failed(reason, message) => Value::Map(vec![
            (kw("failed"), kw(reason)),
            (kw("message"), Value::Str(message.clone())),
        ]),
    }
}

pub fn outcome_value(o: &Outcome) -> Value {
    let asked = |a: &[(Value, Value)]| {
        Value::Vector(
            a.iter()
                .map(|(r, x)| Value::Vector(vec![r.clone(), x.clone()]))
                .collect(),
        )
    };
    match o {
        Outcome::Done {
            keep,
            state,
            show,
            add,
            asked: a,
        } => {
            let mut m = vec![(kw("status"), kw("done")), (kw("asked"), asked(a))];
            if let Some(k) = keep {
                m.push((kw("keep"), k.clone()));
            }
            if let Some(s) = state {
                m.push((kw("state"), s.clone()));
            }
            if let Some(s) = show {
                m.push((kw("show"), s.clone()));
            }
            if let Some(a) = add {
                m.push((kw("add"), a.clone()));
            }
            Value::Map(m)
        }
        Outcome::Needs { request, asked: a } => Value::Map(vec![
            (kw("status"), kw("needs")),
            (kw("request"), request.clone()),
            (kw("asked"), asked(a)),
        ]),
        Outcome::Failed {
            reason,
            message,
            suggestions,
            asked: a,
        } => {
            let mut m = vec![
                (kw("status"), kw("failed")),
                (kw("reason"), kw(reason)),
                (kw("message"), Value::Str(message.clone())),
            ];
            if !suggestions.is_empty() {
                m.push((
                    kw("suggestions"),
                    Value::Vector(suggestions.iter().map(|s| Value::Str(s.clone())).collect()),
                ));
            }
            m.push((kw("asked"), asked(a)));
            Value::Map(m)
        }
    }
}

fn kw(name: &str) -> Value {
    Value::Keyword(name.to_string())
}

// ----------------------------------------------------------------------------
// The machine
// ----------------------------------------------------------------------------

/// A value while running: data, or a function, which can be passed but never kept.
#[derive(Debug, Clone)]
enum Val {
    Data(Data),
    Fn(Rc<Closure>),
    Builtin(&'static str),
    /// A request to the app, by its verb.
    Env(String),
}

/// Bytes counted against a run's meter while something is held, and given back when it goes.
#[derive(Debug)]
struct Hold {
    bytes: u64,
}

thread_local! {
    /// The bytes the run on this thread holds now, kept to `limits.max_run_bytes`. A run is one
    /// thread's, start to end, and nothing it holds outlives it.
    static METER: Cell<u64> = const { Cell::new(0) };
}

fn metered() -> u64 {
    METER.with(Cell::get)
}

fn meter(bytes: u64) {
    METER.with(|m| m.set(bytes));
}

impl Hold {
    fn take(&mut self, mut other: Hold) {
        self.bytes += other.bytes;
        other.bytes = 0;
    }
}

impl Drop for Hold {
    fn drop(&mut self) {
        meter(metered().saturating_sub(self.bytes));
    }
}

/// A value a run holds. Shared by every name for it, never copied to be read.
#[derive(Debug)]
struct Held {
    value: Value,
    hold: Hold,
}

/// A value as it's passed around: a number or a truth as itself, since it's as small as
/// a share of one; anything else shared and counted.
#[derive(Debug, Clone)]
enum Data {
    Small(Value),
    Shared(Rc<Held>),
}

impl Data {
    fn value(&self) -> &Value {
        match self {
            Data::Small(v) => v,
            Data::Shared(h) => &h.value,
        }
    }
    fn bytes(&self) -> u64 {
        match self {
            Data::Small(_) => SLOT as u64,
            Data::Shared(h) => h.hold.bytes,
        }
    }
}

fn small(v: &Value) -> bool {
    matches!(
        v,
        Value::Nil | Value::Bool(_) | Value::Int(_) | Value::Float(_)
    )
}

/// A value taken out of what holds it, copied only if something else still does.
fn own(held: Data) -> Value {
    match held {
        Data::Small(v) => v,
        Data::Shared(h) => match Rc::try_unwrap(h) {
            Ok(h) => h.value,
            Err(shared) => shared.value.clone(),
        },
    }
}

/// How many closures and names may hang one from another. They are let go one
/// inside the other, so a longer chain could end the thread's stack.
const MAX_CHAIN: usize = 512;

#[derive(Debug)]
struct Closure {
    params: Vec<Value>,
    body: Vec<Value>,
    scope: Scope,
    _hold: Option<Hold>,
}

/// Names in scope: a chain of frames, innermost first.
#[derive(Debug, Clone, Default)]
struct Scope(Option<Rc<Frame>>);

#[derive(Debug)]
struct Frame {
    name: String,
    value: Val,
    parent: Scope,
    /// The longest chain that hangs from here.
    chain: usize,
    _hold: Hold,
}

impl Scope {
    fn chain(&self) -> usize {
        self.0.as_ref().map_or(0, |f| f.chain)
    }
    fn names(&self) -> Vec<String> {
        let mut out = vec![];
        let mut at = &self.0;
        while let Some(frame) = at {
            out.push(frame.name.clone());
            at = &frame.parent.0;
        }
        out
    }
    fn get(&self, name: &str) -> Option<Val> {
        let mut at = &self.0;
        while let Some(frame) = at {
            if frame.name == name {
                return Some(frame.value.clone());
            }
            at = &frame.parent.0;
        }
        None
    }
}

enum Stop {
    Needs(Value),
    Failed(String, String, Vec<String>),
}

type R<T> = Result<T, Stop>;

fn fail<T>(message: impl Into<String>) -> R<T> {
    Err(Stop::Failed("failed".into(), message.into(), vec![]))
}

fn fail_suggesting<T>(message: impl Into<String>, suggestions: Vec<String>) -> R<T> {
    Err(Stop::Failed("failed".into(), message.into(), suggestions))
}

struct Machine<'a> {
    action: &'a Action,
    input: &'a Input,
    limits: Limits,
    interrupt: &'a mut dyn FnMut() -> bool,
    steps: u64,
    stack_base: usize,
    asked: Vec<(Value, Value)>,
    /// The state of this run's chance, once it has a seed.
    rng: Option<u64>,
}

const SPECIAL: &[&str] = &["let", "if", "when", "do", "and", "or", "fn", "for"];

const ENV_VERBS: &[&str] = &["fetch", "read", "now", "format", "locate", "ask"];

const BUILTINS: &[&str] = &[
    "=",
    "not=",
    "<",
    ">",
    "<=",
    ">=",
    "+",
    "-",
    "*",
    "/",
    "not",
    "nil?",
    "empty?",
    "count",
    "first",
    "second",
    "last",
    "rest",
    "nth",
    "get",
    "get-in",
    "assoc",
    "contains?",
    "keys",
    "vals",
    "vector",
    "hash-map",
    "str",
    "map",
    "filter",
    "reduce",
    "sum",
    "min",
    "max",
    "round",
    "parse-number",
    "string?",
    "number?",
    "map?",
    "vector?",
    "concat",
    "range",
    "conj",
    "some",
    "every?",
    "mod",
    "quot",
    "abs",
    "sort",
    "sort-by",
    "distinct",
    "rand",
    "rand-int",
    "rand-nth",
    "shuffle",
    "seconds-between",
    "subs",
    "str/split",
    "str/join",
    "str/trim",
    "str/blank?",
    "str/includes?",
    "str/starts-with?",
    "str/ends-with?",
    "str/index-of",
    "str/replace",
    "str/upper-case",
    "str/lower-case",
];

impl<'a> Machine<'a> {
    fn call_action(&mut self) -> R<Val> {
        let granted = self.input.granted_for(&self.action.needs);
        let ctx = if granted.who {
            self.input.ctx.clone()
        } else {
            anonymous(&self.input.ctx)
        };
        let args = [
            self.copied(&self.input.request)?,
            self.held(granted.to_value())?,
            self.copied(&ctx)?,
        ];
        let closure = Closure {
            params: self.action.params.clone(),
            body: self.action.body.clone(),
            scope: Scope::default(),
            _hold: None,
        };
        self.apply_closure(&closure, args[..closure.params.len()].to_vec())
    }

    fn step(&mut self) -> R<()> {
        self.steps += 1;
        if self.steps.is_multiple_of(INTERRUPT_EVERY) && (self.interrupt)() {
            return Err(Stop::Failed(
                "timeout".into(),
                "the run was stopped: it took longer than this device allows".into(),
                vec![],
            ));
        }
        Ok(())
    }

    /// Nothing held yet, for what's about to be made.
    fn hold(&self) -> Hold {
        Hold { bytes: 0 }
    }

    /// `amount` more bytes about to be held: checked before they are, against
    /// the cap for one value and for the run. Making them is work too.
    #[inline]
    fn grow(&mut self, hold: &mut Hold, amount: usize) -> R<()> {
        let amount = amount as u64;
        if let Some(max) = self.limits.max_bytes {
            if hold.bytes.saturating_add(amount) > max {
                return Err(Stop::Failed(
                    "limit".into(),
                    format!("the action made a value larger than this device allows ({max} bytes)"),
                    vec![],
                ));
            }
        }
        if let Some(max) = self.limits.max_run_bytes {
            if metered().saturating_add(amount) > max {
                return Err(Stop::Failed(
                    "limit".into(),
                    format!("the action held more than this device allows at once ({max} bytes)"),
                    vec![],
                ));
            }
        }
        hold.bytes += amount;
        meter(metered() + amount);
        self.work(amount as usize)
    }

    /// A value made, with what it was counted as.
    fn keep(&self, value: Value, hold: Hold) -> Val {
        Val::Data(Data::Shared(Rc::new(Held { value, hold })))
    }

    /// A small value made: counted once it is.
    fn held(&mut self, value: Value) -> R<Val> {
        if small(&value) {
            return Ok(Val::Data(Data::Small(value)));
        }
        let mut hold = self.hold();
        self.grow(&mut hold, weight(&value))?;
        Ok(self.keep(value, hold))
    }

    /// A copy of part of a larger value: counted before it's copied.
    fn copied(&mut self, value: &Value) -> R<Val> {
        if small(value) {
            return Ok(Val::Data(Data::Small(value.clone())));
        }
        let mut hold = self.hold();
        self.grow(&mut hold, weight(value))?;
        Ok(self.keep(value.clone(), hold))
    }

    /// A value to put in another, which then holds it: moved if nothing else holds it, copied otherwise.
    fn put(&mut self, v: Val, into: &mut Hold) -> R<Value> {
        let held = match self.data(v)? {
            Data::Small(v) => {
                self.grow(into, SLOT)?;
                return Ok(v);
            }
            Data::Shared(h) => h,
        };
        match Rc::try_unwrap(held) {
            Ok(h) => {
                // Held already, so the run holds no more than it did.
                self.grow(into, 0)?;
                into.take(h.hold);
                self.grow(into, 0)?;
                Ok(h.value)
            }
            Err(shared) => {
                self.grow(into, shared.hold.bytes as usize)?;
                Ok(shared.value.clone())
            }
        }
    }

    /// A copy of part of a larger value, to put in another.
    fn part(&mut self, v: &Value, into: &mut Hold) -> R<Value> {
        self.grow(into, weight(v))?;
        Ok(v.clone())
    }

    /// `scope` with one more name.
    fn with(&mut self, scope: &Scope, name: &str, value: Val) -> R<Scope> {
        let hangs = match &value {
            Val::Fn(c) => c.scope.chain(),
            _ => 0,
        };
        let chain = scope.chain().max(hangs) + 1;
        if chain > MAX_CHAIN {
            return Err(Stop::Failed(
                "limit".into(),
                format!("the action has more than {MAX_CHAIN} names and functions, each inside the last"),
                vec![],
            ));
        }
        let mut hold = self.hold();
        self.grow(&mut hold, std::mem::size_of::<Frame>() + name.len())?;
        Ok(Scope(Some(Rc::new(Frame {
            name: name.to_string(),
            value,
            parent: scope.clone(),
            chain,
            _hold: hold,
        }))))
    }

    /// Work a builtin does on `bytes` of values: counted as steps, so a long one is still stopped.
    #[inline]
    fn work(&mut self, bytes: usize) -> R<()> {
        if bytes < BYTES_PER_STEP {
            return Ok(());
        }
        let before = self.steps / INTERRUPT_EVERY;
        self.steps = self.steps.saturating_add((bytes / BYTES_PER_STEP) as u64);
        if self.steps / INTERRUPT_EVERY != before && (self.interrupt)() {
            return Err(Stop::Failed(
                "timeout".into(),
                "the run was stopped: it took longer than this device allows".into(),
                vec![],
            ));
        }
        Ok(())
    }

    fn eval_body(&mut self, body: &[Value], scope: &Scope) -> R<Val> {
        let mut last = self.held(Value::Nil)?;
        for form in body {
            last = self.eval(form, scope)?;
        }
        Ok(last)
    }

    fn eval(&mut self, form: &Value, scope: &Scope) -> R<Val> {
        self.step()?;
        if stack_here().abs_diff(self.stack_base) > self.limits.stack_bytes {
            return Err(Stop::Failed(
                "limit".into(),
                "the action nested deeper than this device allows".into(),
                vec![],
            ));
        }
        self.eval_inner(form, scope)
    }

    fn eval_inner(&mut self, form: &Value, scope: &Scope) -> R<Val> {
        match form {
            Value::Symbol(name) => {
                if let Some(v) = scope.get(name) {
                    return Ok(v);
                }
                if let Some(b) = BUILTINS.iter().find(|b| **b == name.as_str()) {
                    return Ok(Val::Builtin(b));
                }
                if let Some(verb) = name.strip_prefix("env/") {
                    return Ok(Val::Env(verb.to_string()));
                }
                let mut known: Vec<String> = BUILTINS
                    .iter()
                    .chain(SPECIAL)
                    .map(|s| s.to_string())
                    .collect();
                known.extend(scope.names());
                fail_suggesting(format!("{name} isn't defined"), closest(name, &known))
            }
            Value::Vector(items) => {
                let (items, hold) = self.eval_data(items, scope)?;
                self.made(Value::Vector(items), hold)
            }
            Value::Set(items) => {
                let (items, hold) = self.eval_data(items, scope)?;
                self.made(Value::Set(dedupe(items)), hold)
            }
            Value::Map(entries) => {
                let mut hold = self.hold();
                self.grow(&mut hold, SLOT)?;
                let mut out = Vec::with_capacity(entries.len());
                for (k, v) in entries {
                    let k = self.eval_into(k, scope, &mut hold)?;
                    let v = self.eval_into(v, scope, &mut hold)?;
                    out.push((k, v));
                }
                self.made(Value::Map(dedupe_map(out)), hold)
            }
            Value::List(items) if items.is_empty() => self.held(Value::List(vec![])),
            Value::List(items) => self.eval_list(items, scope),
            Value::Tagged(tag, _) => fail(format!("#{tag} values can't be used in an action")),
            other => self.copied(other),
        }
    }

    /// A value this run just made: held to the nesting cap.
    fn made(&self, v: Value, hold: Hold) -> R<Val> {
        if too_deep(&v) {
            return Err(Stop::Failed(
                "limit".into(),
                format!("the action made a value nested deeper than {MAX_NESTING} levels"),
                vec![],
            ));
        }
        Ok(self.keep(v, hold))
    }

    /// What `form` gives, to put in another value. One written out is copied straight in.
    fn eval_into(&mut self, form: &Value, scope: &Scope, hold: &mut Hold) -> R<Value> {
        if matches!(form, Value::Keyword(_) | Value::Str(_)) {
            self.step()?;
            return self.part(form, hold);
        }
        let v = self.eval(form, scope)?;
        self.put(v, hold)
    }

    fn eval_data(&mut self, items: &[Value], scope: &Scope) -> R<(Vec<Value>, Hold)> {
        let mut hold = self.hold();
        self.grow(&mut hold, SLOT)?;
        let mut out = Vec::with_capacity(items.len());
        for item in items {
            out.push(self.eval_into(item, scope, &mut hold)?);
        }
        Ok((out, hold))
    }

    fn data(&self, v: Val) -> R<Data> {
        match v {
            Val::Data(d) => Ok(d),
            _ => fail("a function can't be kept in data"),
        }
    }

    fn eval_list(&mut self, items: &[Value], scope: &Scope) -> R<Val> {
        if let Value::Symbol(head) = &items[0] {
            if SPECIAL.contains(&head.as_str()) && scope.get(head).is_none() {
                return self.special(head, &items[1..], scope);
            }
        }
        let f = self.eval(&items[0], scope)?;
        let mut args = Vec::with_capacity(items.len() - 1);
        for item in &items[1..] {
            args.push(self.eval(item, scope)?);
        }
        self.apply(f, args)
    }

    fn special(&mut self, head: &str, args: &[Value], scope: &Scope) -> R<Val> {
        match head {
            "let" => {
                let Some(Value::Vector(bindings)) = args.first() else {
                    return fail("let takes [name value …] and a body");
                };
                if bindings.len() % 2 != 0 {
                    return fail("let's bindings come in pairs");
                }
                let mut inner = scope.clone();
                for pair in bindings.chunks(2) {
                    check_pattern(&pair[0]).or_else(fail)?;
                    let v = self.eval(&pair[1], &inner)?;
                    inner = self.bind(&pair[0], v, inner)?;
                }
                self.eval_body(&args[1..], &inner)
            }
            "if" => {
                if args.len() < 2 || args.len() > 3 {
                    return fail("if takes a test, a then and an optional else");
                }
                if truthy(&self.eval(&args[0], scope)?) {
                    self.eval(&args[1], scope)
                } else if let Some(e) = args.get(2) {
                    self.eval(e, scope)
                } else {
                    self.held(Value::Nil)
                }
            }
            "when" => {
                let Some(test) = args.first() else {
                    return fail("when takes a test and a body");
                };
                if truthy(&self.eval(test, scope)?) {
                    self.eval_body(&args[1..], scope)
                } else {
                    self.held(Value::Nil)
                }
            }
            "do" => self.eval_body(args, scope),
            "and" => {
                let mut last = self.held(Value::Bool(true))?;
                for a in args {
                    last = self.eval(a, scope)?;
                    if !truthy(&last) {
                        break;
                    }
                }
                Ok(last)
            }
            "or" => {
                let mut last = self.held(Value::Nil)?;
                for a in args {
                    last = self.eval(a, scope)?;
                    if truthy(&last) {
                        break;
                    }
                }
                Ok(last)
            }
            "fn" => {
                let Some(Value::Vector(params)) = args.first() else {
                    return fail("fn takes [params] and a body");
                };
                for p in params {
                    check_pattern(p).or_else(fail)?;
                }
                let mut hold = self.hold();
                let body = args[1..]
                    .iter()
                    .chain(params)
                    .map(weight)
                    .fold(0, usize::saturating_add);
                self.grow(&mut hold, body)?;
                Ok(Val::Fn(Rc::new(Closure {
                    params: params.clone(),
                    body: args[1..].to_vec(),
                    scope: scope.clone(),
                    _hold: Some(hold),
                })))
            }
            "for" => {
                let Some(Value::Vector(b)) = args.first() else {
                    return fail("for takes [name list] and a body");
                };
                let [pattern, xs] = b.as_slice() else {
                    return fail("for takes one [name list]");
                };
                check_pattern(pattern).or_else(fail)?;
                let xs = self.eval(xs, scope)?;
                let xs = self.list(xs)?;
                let mut hold = self.hold();
                self.grow(&mut hold, SLOT)?;
                let mut out = Vec::new();
                for x in items(xs.value()) {
                    self.step()?;
                    let x = self.copied(x)?;
                    let inner = self.bind(pattern, x, scope.clone())?;
                    let v = self.eval_body(&args[1..], &inner)?;
                    out.push(self.put(v, &mut hold)?);
                }
                self.made(Value::List(out), hold)
            }
            _ => unreachable!(),
        }
    }

    /// Bind a pattern: a name, `_`, `{:keys [a b]}` or `[a b]`.
    fn bind(&mut self, pattern: &Value, v: Val, scope: Scope) -> R<Scope> {
        match pattern {
            Value::Symbol(s) if s == "_" => Ok(scope),
            Value::Symbol(s) => self.with(&scope, s, v),
            Value::Map(entries) => {
                let data = self.data(v)?;
                let mut scope = scope;
                for (k, names) in entries {
                    match (k, names) {
                        (Value::Keyword(k), Value::Vector(names)) if k == "keys" => {
                            for n in names {
                                let Value::Symbol(n) = n else { unreachable!() };
                                let found = self.copied(lookup(data.value(), &kw(n)))?;
                                scope = self.with(&scope, n, found)?;
                            }
                        }
                        (Value::Keyword(k), Value::Symbol(n)) if k == "as" => {
                            scope = self.with(&scope, n, Val::Data(data.clone()))?
                        }
                        _ => unreachable!(),
                    }
                }
                Ok(scope)
            }
            Value::Vector(names) => {
                let data = self.data(v)?;
                let items = match data.value() {
                    Value::Vector(xs) | Value::List(xs) => xs.as_slice(),
                    Value::Nil => &[],
                    other => {
                        return fail(format!(
                            "{} can't be taken apart as a list",
                            said(std::slice::from_ref(other))
                        ))
                    }
                };
                let mut scope = scope;
                for (i, n) in names.iter().enumerate() {
                    let item = self.copied(items.get(i).unwrap_or(&Value::Nil))?;
                    scope = self.bind(n, item, scope)?;
                }
                Ok(scope)
            }
            _ => unreachable!(),
        }
    }

    fn apply(&mut self, f: Val, args: Vec<Val>) -> R<Val> {
        match f {
            Val::Fn(c) => self.apply_closure(&c, args),
            Val::Env(verb) => self.env_call(&verb, args),
            Val::Builtin(name) => self.call_builtin(name, args),
            // A keyword looks itself up: (:lat r), (:lat r default).
            Val::Data(k) if matches!(k.value(), Value::Keyword(_)) => {
                if args.is_empty() || args.len() > 2 {
                    return fail(format!(
                        "{} takes a map and an optional default",
                        print(k.value())
                    ));
                }
                let mut args = args.into_iter();
                let m = self.data(args.next().unwrap())?;
                let default = args.next().map(|d| self.data(d)).transpose()?;
                match lookup(m.value(), k.value()) {
                    Value::Nil => match default {
                        Some(d) => Ok(Val::Data(d)),
                        None => self.held(Value::Nil),
                    },
                    found => self.copied(found),
                }
            }
            Val::Data(other) => fail(format!(
                "{} isn't a function",
                said(std::slice::from_ref(other.value()))
            )),
        }
    }

    fn apply_closure(&mut self, c: &Closure, args: Vec<Val>) -> R<Val> {
        if args.len() != c.params.len() {
            return fail(format!(
                "a function of {} argument(s) was given {}",
                c.params.len(),
                args.len()
            ));
        }
        let mut scope = c.scope.clone();
        for (p, a) in c.params.iter().zip(args) {
            scope = self.bind(p, a, scope)?;
        }
        self.eval_body(&c.body, &scope)
    }

    // ------------------------------------------------------------------------
    // Requests: everything the app performs
    // ------------------------------------------------------------------------

    fn env_call(&mut self, verb: &str, args: Vec<Val>) -> R<Val> {
        let mut asking = self.hold();
        let mut given = Vec::with_capacity(args.len());
        for a in args {
            given.push(self.put(a, &mut asking)?);
        }
        let args = given;
        let granted = self.input.granted_for(&self.action.needs);
        let refused = |m: String, s: Vec<String>| Err(Stop::Failed("refused".into(), m, s));
        let request = match (verb, args.as_slice()) {
            ("fetch", [Value::Str(url), rest @ ..]) if rest.len() <= 2 => {
                let Some(host) = https_host(url) else {
                    return fail(format!("{url:?} isn't an https:// address"));
                };
                let options = match rest.get(1) {
                    None | Some(Value::Nil) => &[][..],
                    Some(Value::Map(entries)) => entries.as_slice(),
                    Some(_) => return fail(
                        "env/fetch's third argument is a map: {:method :post :body … :headers {…}}",
                    ),
                };
                let option = |name: &str| {
                    options
                        .iter()
                        .find(|(k, _)| matches!(k, Value::Keyword(k) if k == name))
                        .map(|(_, v)| v)
                };
                if let Some((k, _)) = options.iter().find(|(k, _)| {
                    !matches!(k, Value::Keyword(k) if ["method", "body", "headers"].contains(&k.as_str()))
                }) {
                    return fail(format!("env/fetch takes :method, :body and :headers, not {}", print(k)));
                }
                let method = match option("method") {
                    None => "GET".to_string(),
                    Some(Value::Keyword(m))
                        if METHODS.contains(&m.to_ascii_uppercase().as_str()) =>
                    {
                        m.to_ascii_uppercase()
                    }
                    Some(other) => {
                        return fail_suggesting(
                            format!("{} isn't a method env/fetch can use", print(other)),
                            METHODS
                                .iter()
                                .map(|m| format!(":{}", m.to_ascii_lowercase()))
                                .collect(),
                        )
                    }
                };
                let reads = method == "GET" || method == "HEAD";
                let entry = if reads {
                    host.to_string()
                } else {
                    format!("{method} {host}")
                };
                let written = if reads {
                    format!("\"{host}\"")
                } else {
                    format!("[:{} \"{host}\"]", method.to_ascii_lowercase())
                };
                if !self.action.needs.fetch.contains(&entry) {
                    let what = if reads {
                        format!("fetching from {host}")
                    } else {
                        format!("sending to {host} with {method}")
                    };
                    return refused(
                        format!(
                            "the action doesn't declare {what}; add {written} to :needs :fetch"
                        ),
                        closest(&entry, &self.action.needs.fetch),
                    );
                }
                if !granted.fetch.contains(&entry) {
                    let what = if reads {
                        format!("fetch from {host}")
                    } else {
                        format!("send to {host} with {method}")
                    };
                    return refused(format!("this device hasn't let the action {what}"), vec![]);
                }
                let mut r = vec![
                    (kw("op"), kw("fetch")),
                    (kw("url"), Value::Str(url.clone())),
                ];
                // A plain GET is written as it always was, so its record reads the same.
                if method != "GET" {
                    r.push((kw("method"), kw(&method.to_ascii_lowercase())));
                }
                match rest.first() {
                    None | Some(Value::Nil) => {}
                    Some(q @ Value::Map(_)) => r.push((kw("query"), q.clone())),
                    Some(_) => {
                        return fail(
                            "env/fetch takes an address, an optional map of query parameters, and an optional map of :method, :body and :headers",
                        )
                    }
                }
                if let Some(body) = option("body") {
                    if reads {
                        return fail(format!("a {method} has no :body"));
                    }
                    r.push((kw("body"), body.clone()));
                }
                match option("headers") {
                    None => {}
                    Some(Value::Map(headers)) => {
                        let mut lowered = Vec::new();
                        for (k, v) in headers {
                            let (Value::Str(name) | Value::Keyword(name), Value::Str(value)) =
                                (k, v)
                            else {
                                return fail(":headers is a map from a header's name to its text");
                            };
                            let name = name.to_ascii_lowercase();
                            let token = !name.is_empty()
                                && name.bytes().all(|b| {
                                    b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b)
                                });
                            if !token || value.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0) {
                                return fail(format!(
                                    "{name:?} isn't a header an action can send as written"
                                ));
                            }
                            if APP_HEADERS.contains(&name.as_str())
                                || name.starts_with("sec-")
                                || name.starts_with("proxy-")
                            {
                                return refused(
                                    format!("an action can't set the {name} header: that's the app's to send"),
                                    vec![],
                                );
                            }
                            lowered.push((Value::Str(name), Value::Str(value.clone())));
                        }
                        r.push((kw("headers"), Value::Map(lowered)));
                    }
                    Some(_) => return fail(":headers is a map from a header's name to its text"),
                }
                Value::Map(r)
            }
            ("read", [Value::Str(path)]) => {
                if !self.action.needs.read.contains(path) {
                    return refused(
                        format!(
                            "the action doesn't declare reading {path}; add it to :needs :read"
                        ),
                        closest(path, &self.action.needs.read),
                    );
                }
                if !granted.read.contains(path) {
                    return refused(
                        format!("this device hasn't let the action read {path}"),
                        vec![],
                    );
                }
                Value::Map(vec![
                    (kw("op"), kw("read")),
                    (kw("path"), Value::Str(path.clone())),
                ])
            }
            ("now", []) => Value::Map(vec![(kw("op"), kw("now"))]),
            ("format", [Value::Keyword(kind) | Value::Str(kind), v]) => Value::Map(vec![
                (kw("op"), kw("format")),
                (kw("as"), kw(kind)),
                (kw("value"), v.clone()),
            ]),
            ("locate", []) => {
                if !(self.action.needs.locate && granted.locate) {
                    return refused(
                        "the action may not ask where this device is; it needs :locate true".into(),
                        vec![],
                    );
                }
                Value::Map(vec![(kw("op"), kw("locate"))])
            }
            ("ask", [question, rest @ ..]) if rest.len() <= 1 => {
                if !(self.action.needs.ask && granted.ask) {
                    return refused(
                        "the action may not ask questions on screen; it needs :ask true".into(),
                        vec![],
                    );
                }
                let mut r = vec![(kw("op"), kw("ask")), (kw("question"), question.clone())];
                let choices = rest.first().map_or(Ok(None), crate::choices::choices);
                match choices {
                    Ok(Some(choices)) => r.push((kw("choices"), choices)),
                    Ok(None) => {}
                    Err(why) => return fail(why),
                }
                Value::Map(r)
            }
            ("fetch" | "read" | "now" | "format" | "locate" | "ask", _) => {
                return fail(format!("env/{verb} was given the wrong arguments"))
            }
            _ => {
                let verbs: Vec<String> = ENV_VERBS.iter().map(|v| v.to_string()).collect();
                return fail_suggesting(
                    format!("env/{verb} isn't something an action can ask for"),
                    closest(verb, &verbs)
                        .into_iter()
                        .map(|v| format!("env/{v}"))
                        .collect(),
                );
            }
        };
        self.requested(request)
    }

    /// What the app answered to `request`, or a stop for it to perform it.
    fn requested(&mut self, request: Value) -> R<Val> {
        // Canonical, so a request reads and prints the same wherever it was made, and its recorded answer matches.
        let key = print(&request);
        let request = read(&key).unwrap_or(request);
        match self.input.answers.iter().find(|(k, _)| *k == key) {
            None => Err(Stop::Needs(request)),
            Some((_, answer)) => {
                if !self.asked.iter().any(|(r, _)| print(r) == key) {
                    self.asked.push((request.clone(), answer_value(answer)));
                }
                match answer {
                    Answer::Value(v) => self.copied(v),
                    Answer::Failed(reason, message) => {
                        Err(Stop::Failed(reason.clone(), message.clone(), vec![]))
                    }
                }
            }
        }
    }

    // ------------------------------------------------------------------------
    // Built-ins
    // ------------------------------------------------------------------------

    fn call_builtin(&mut self, name: &str, args: Vec<Val>) -> R<Val> {
        // Two whole numbers, as most arithmetic is. One that overflows goes on, to say so.
        if let [Val::Data(Data::Small(Value::Int(a))), Val::Data(Data::Small(Value::Int(b)))] =
            args.as_slice()
        {
            let (a, b) = (*a, *b);
            let v = match name {
                "+" => a.checked_add(b).map(Value::Int),
                "-" => a.checked_sub(b).map(Value::Int),
                "*" => a.checked_mul(b).map(Value::Int),
                "<" => Some(Value::Bool((a as f64) < b as f64)),
                ">" => Some(Value::Bool(a as f64 > b as f64)),
                "<=" => Some(Value::Bool(a as f64 <= b as f64)),
                ">=" => Some(Value::Bool(a as f64 >= b as f64)),
                "=" => Some(Value::Bool(a == b)),
                _ => None,
            };
            if let Some(v) = v {
                return Ok(Val::Data(Data::Small(v)));
            }
        }
        // Most of what a run does: arithmetic on numbers, which nothing need be counted for.
        if matches!(name, "+" | "-" | "*" | "/" | "<" | ">" | "<=" | ">=" | "=")
            && args.iter().all(|a| matches!(a, Val::Data(Data::Small(_))))
        {
            let numbers: Vec<Value> = args
                .into_iter()
                .filter_map(|a| match a {
                    Val::Data(Data::Small(v)) => Some(v),
                    _ => None,
                })
                .collect();
            let v = self.plain(name, &numbers)?;
            return Ok(Val::Data(Data::Small(v)));
        }
        // Functions that take a function.
        match name {
            "some" | "every?" => {
                let [f, xs] = <[Val; 2]>::try_from(args)
                    .or_else(|_| fail(format!("{name} takes a function and a list")))?;
                let xs = self.list(xs)?;
                for x in items(xs.value()) {
                    self.step()?;
                    let x = self.copied(x)?;
                    let found = self.apply(f.clone(), vec![x])?;
                    match (name, truthy(&found)) {
                        ("some", true) => return Ok(found),
                        ("every?", false) => return self.held(Value::Bool(false)),
                        _ => {}
                    }
                }
                return self.held(match name {
                    "every?" => Value::Bool(true),
                    _ => Value::Nil,
                });
            }
            "sort" | "sort-by" => return self.sorted(name, args),
            "rand" | "rand-int" | "rand-nth" | "shuffle" => return self.random(name, args),
            "map" | "filter" => {
                let [f, xs] = <[Val; 2]>::try_from(args)
                    .or_else(|_| fail(format!("{name} takes a function and a list")))?;
                let xs = self.list(xs)?;
                let mut hold = self.hold();
                self.grow(&mut hold, SLOT)?;
                let mut out = Vec::new();
                for x in items(xs.value()) {
                    self.step()?;
                    let x = self.copied(x)?;
                    if name == "map" {
                        let r = self.apply(f.clone(), vec![x])?;
                        out.push(self.put(r, &mut hold)?);
                    } else if truthy(&self.apply(f.clone(), vec![x.clone()])?) {
                        out.push(self.put(x, &mut hold)?);
                    }
                }
                return self.made(Value::Vector(out), hold);
            }
            "reduce" => {
                let (f, init, xs) = match <[Val; 3]>::try_from(args) {
                    Ok([f, init, xs]) => (f, Some(init), self.list(xs)?),
                    Err(args) => match <[Val; 2]>::try_from(args) {
                        Ok([f, xs]) => (f, None, self.list(xs)?),
                        Err(_) => {
                            return fail("reduce takes a function, an optional start and a list")
                        }
                    },
                };
                let mut rest = items(xs.value()).iter();
                let mut acc = match init {
                    Some(v) => Val::Data(self.data(v)?),
                    None => self.copied(rest.next().unwrap_or(&Value::Nil))?,
                };
                for x in rest {
                    self.step()?;
                    let x = self.copied(x)?;
                    acc = self.apply(f.clone(), vec![acc, x])?;
                }
                return Ok(acc);
            }
            _ => {}
        }
        if let ("=", [Val::Data(a), Val::Data(b)]) = (name, args.as_slice()) {
            if let (Value::Str(a), Value::Str(b)) | (Value::Keyword(a), Value::Keyword(b)) =
                (a.value(), b.value())
            {
                return Ok(Val::Data(Data::Small(Value::Bool(a == b))));
            }
        }
        let held: Vec<Data> = args.into_iter().map(|a| self.data(a)).collect::<R<_>>()?;
        let size: usize = held
            .iter()
            .map(|h| h.bytes() as usize)
            .fold(0, usize::saturating_add);
        // What reads its arguments whole does work in proportion to their size.
        if matches!(
            name,
            "=" | "not=" | "contains?" | "sum" | "min" | "max" | "parse-number"
        ) {
            self.work(size)?;
        }
        if name == "subs" || name.starts_with("str/") {
            if let Some(v) = self.words(name, &held)? {
                return Ok(v);
            }
        }
        // What makes a value out of others: each part counted before it's copied.
        let mut hold = self.hold();
        match (name, held.as_slice()) {
            ("vector", _) => {
                self.grow(&mut hold, SLOT)?;
                let mut out = Vec::with_capacity(held.len());
                for h in held {
                    out.push(self.put(Val::Data(h), &mut hold)?);
                }
                return self.made(Value::Vector(out), hold);
            }
            ("hash-map", xs) if xs.len() % 2 == 0 => {
                self.grow(&mut hold, SLOT)?;
                let mut out = Vec::with_capacity(xs.len());
                for h in held {
                    out.push(self.put(Val::Data(h), &mut hold)?);
                }
                let mut pairs = Vec::with_capacity(out.len() / 2);
                let mut out = out.into_iter();
                while let (Some(k), Some(v)) = (out.next(), out.next()) {
                    pairs.push((k, v));
                }
                return self.made(Value::Map(dedupe_map(pairs)), hold);
            }
            ("assoc", [m, rest @ ..])
                if matches!(m.value(), Value::Map(_) | Value::Nil)
                    && rest.len() % 2 == 0
                    && !rest.is_empty() =>
            {
                let mut held = held.into_iter();
                let mut out = match self.put(Val::Data(held.next().unwrap()), &mut hold)? {
                    Value::Map(m) => m,
                    _ => vec![],
                };
                while let (Some(k), Some(v)) = (held.next(), held.next()) {
                    let k = self.put(Val::Data(k), &mut hold)?;
                    let v = self.put(Val::Data(v), &mut hold)?;
                    self.work(out.len().saturating_mul(SLOT))?;
                    out.retain(|(old, _)| !equal(old, &k));
                    out.push((k, v));
                }
                // What it replaced is no longer held.
                let map = Value::Map(out);
                let (now, counted) = (weight(&map) as u64, hold.bytes);
                if now < counted {
                    hold.bytes = now;
                    meter(metered().saturating_sub(counted - now));
                }
                return self.made(map, hold);
            }
            ("conj", [coll, more @ ..])
                if matches!(
                    coll.value(),
                    Value::Vector(_) | Value::List(_) | Value::Set(_) | Value::Nil
                ) =>
            {
                self.grow(&mut hold, SLOT + coll.bytes() as usize)?;
                let mut out = items(coll.value()).to_vec();
                for x in more {
                    let x = self.part(x.value(), &mut hold)?;
                    match coll.value() {
                        // As Clojure: a vector gains at its end, a list at its start.
                        Value::Vector(_) => out.push(x),
                        Value::Set(_) => {
                            self.work(out.len().saturating_mul(SLOT))?;
                            if !out.iter().any(|y| equal(y, &x)) {
                                out.push(x);
                            }
                        }
                        _ => {
                            self.work(out.len().saturating_mul(SLOT))?;
                            out.insert(0, x);
                        }
                    }
                }
                let out = match coll.value() {
                    Value::Vector(_) => Value::Vector(out),
                    Value::Set(_) => Value::Set(out),
                    _ => Value::List(out),
                };
                return Ok(self.keep(out, hold));
            }
            ("distinct", [a]) => {
                let xs = self.list(Val::Data(a.clone()))?;
                self.grow(&mut hold, SLOT + xs.bytes() as usize)?;
                let mut out: Vec<Value> = vec![];
                for x in items(xs.value()) {
                    self.work(out.len().saturating_mul(SLOT))?;
                    if !out.iter().any(|y| equal(y, x)) {
                        out.push(x.clone());
                    }
                }
                return Ok(self.keep(Value::Vector(out), hold));
            }
            ("concat", _) => {
                self.grow(&mut hold, SLOT)?;
                let mut out = vec![];
                for h in &held {
                    let xs = self.list(Val::Data(h.clone()))?;
                    self.grow(&mut hold, xs.bytes() as usize)?;
                    out.extend(items(xs.value()).iter().cloned());
                }
                return Ok(self.keep(Value::Vector(out), hold));
            }
            ("rest", [a]) => {
                let xs = self.list(Val::Data(a.clone()))?;
                self.grow(&mut hold, xs.bytes() as usize)?;
                let out = items(xs.value()).iter().skip(1).cloned().collect();
                return Ok(self.keep(Value::Vector(out), hold));
            }
            ("keys" | "vals", [a]) => {
                if let Value::Map(m) = a.value() {
                    self.grow(&mut hold, SLOT)?;
                    let mut out = Vec::with_capacity(m.len());
                    for (k, v) in m {
                        let x = self.part(if name == "keys" { k } else { v }, &mut hold)?;
                        out.push(x);
                    }
                    return Ok(self.keep(Value::Vector(out), hold));
                }
            }
            ("range", [n]) => {
                if let &Value::Int(n) = n.value() {
                    if n >= 0 {
                        self.grow(
                            &mut hold,
                            (n as usize).saturating_add(1).saturating_mul(SLOT),
                        )?;
                        return Ok(self.keep(Value::Vector((0..n).map(Value::Int).collect()), hold));
                    }
                }
            }
            ("str", _) => {
                // Text is as long as it's counted, a number shorter; what's printed can be twice
                // as long, for what's escaped in it. Counted as the most it can be, then as it is.
                let printed = held.iter().any(|h| length(h.value()).is_some());
                self.grow(
                    &mut hold,
                    if printed {
                        size.saturating_mul(2)
                    } else {
                        size
                    }
                    .saturating_add(SLOT),
                )?;
                let mut whole = String::new();
                for h in &held {
                    match h.value() {
                        Value::Str(s) => whole.push_str(s),
                        v => whole.push_str(&text(v)),
                    }
                }
                let (now, counted) = ((SLOT + whole.len()) as u64, hold.bytes);
                if now < counted {
                    hold.bytes = now;
                    meter(metered().saturating_sub(counted - now));
                }
                return Ok(self.keep(Value::Str(whole), hold));
            }
            // A part of what it's given, which is read where it is.
            ("first" | "second" | "last" | "nth", [a, rest @ ..]) => {
                let n = match (name, rest) {
                    ("nth", [n]) => match n.value() {
                        Value::Int(n) => Some(*n),
                        _ => None,
                    },
                    ("nth", _) => None,
                    (_, []) => Some(match name {
                        "first" => 0,
                        "second" => 1,
                        _ => -1,
                    }),
                    _ => None,
                };
                if let Some(n) = n {
                    let xs = self.list(Val::Data(a.clone()))?;
                    let xs = items(xs.value());
                    let found = if name == "last" {
                        xs.last()
                    } else {
                        usize::try_from(n).ok().and_then(|n| xs.get(n))
                    };
                    return self.copied(found.unwrap_or(&Value::Nil));
                }
            }
            ("get", [m, k]) => return self.copied(lookup(m.value(), k.value())),
            ("get", [m, k, default]) => {
                return match lookup(m.value(), k.value()) {
                    Value::Nil => Ok(Val::Data(default.clone())),
                    v => self.copied(v),
                }
            }
            ("get-in", [m, path]) => {
                if let Value::Vector(path) = path.value() {
                    let found = path.iter().fold(m.value(), |at, k| lookup(at, k));
                    return self.copied(found);
                }
            }
            ("min" | "max", [_, ..]) => {
                let mut best = &held[0];
                for x in &held[1..] {
                    let (a, b) = (number(best.value())?, number(x.value())?);
                    if (name == "min" && b < a) || (name == "max" && b > a) {
                        best = x;
                    }
                }
                number(best.value())?;
                return Ok(Val::Data(best.clone()));
            }
            ("count", [a]) => {
                let n = match a.value() {
                    Value::Str(s) => s.chars().count(),
                    v => match length(v) {
                        Some(n) => n,
                        None => {
                            return fail(format!("{} isn't a list", said(std::slice::from_ref(v))))
                        }
                    },
                };
                return self.held(Value::Int(n as i64));
            }
            ("empty?", [a]) => {
                let empty = match a.value() {
                    Value::Str(s) => s.is_empty(),
                    v => match length(v) {
                        Some(n) => n == 0,
                        None => {
                            return fail(format!("{} isn't a list", said(std::slice::from_ref(v))))
                        }
                    },
                };
                return self.held(Value::Bool(empty));
            }
            ("sum", [a]) => {
                let xs = self.list(Val::Data(a.clone()))?;
                let mut counted = Vec::with_capacity(items(xs.value()).len());
                for x in items(xs.value()) {
                    if !matches!(x, Value::Nil) && *x != Value::Str(String::new()) {
                        counted.push(self.part(x, &mut hold)?);
                    }
                }
                let total = arithmetic("+", &counted)?;
                return self.held(total);
            }
            ("contains?", [m, k]) => match m.value() {
                Value::Map(m) => {
                    return self.held(Value::Bool(m.iter().any(|(mk, _)| equal(mk, k.value()))))
                }
                Value::Set(s) => {
                    return self.held(Value::Bool(s.iter().any(|x| equal(x, k.value()))))
                }
                _ => {}
            },
            ("=", [a, rest @ ..]) => {
                return self.held(Value::Bool(
                    rest.iter().all(|b| equal(a.value(), b.value())),
                ))
            }
            ("not=", [a, b]) => return self.held(Value::Bool(!equal(a.value(), b.value()))),
            ("nil?", [a]) => return self.held(Value::Bool(*a.value() == Value::Nil)),
            ("not", [a]) => return self.held(Value::Bool(!truthy_value(a.value()))),
            ("string?", [a]) => return self.held(Value::Bool(matches!(a.value(), Value::Str(_)))),
            ("number?", [a]) => {
                return self.held(Value::Bool(matches!(
                    a.value(),
                    Value::Int(_) | Value::Float(_)
                )))
            }
            ("map?", [a]) => return self.held(Value::Bool(matches!(a.value(), Value::Map(_)))),
            ("vector?", [a]) => {
                return self.held(Value::Bool(matches!(a.value(), Value::Vector(_))))
            }
            _ => {}
        }
        // What's left takes numbers or text, and makes one.
        let mut taken = self.hold();
        let mut args = Vec::with_capacity(held.len());
        for h in held {
            // None of these takes a collection: its first items are enough to say so.
            if length(h.value()).is_some_and(|n| n > 0) {
                args.push(shortened(h.value()));
            } else {
                args.push(self.put(Val::Data(h), &mut taken)?);
            }
        }
        let v = self.plain(name, &args)?;
        self.held(v)
    }

    /// `clojure.string`'s functions, and `subs`. They count in characters, as
    /// `count` does, and a separator is plain text: EDN has no patterns.
    /// Nothing when they can't take what they're given.
    fn words(&mut self, name: &str, args: &[Data]) -> R<Option<Val>> {
        let mut hold = self.hold();
        if let "str/join" = name {
            let (between, xs) = match args {
                [xs] => ("", xs),
                [between, xs] => match between.value() {
                    Value::Str(s) => (s.as_str(), xs),
                    _ => return Ok(None),
                },
                _ => return Ok(None),
            };
            let xs = self.list(Val::Data(xs.clone()))?;
            let all = items(xs.value());
            // The most it can be: text as long as it is, what's printed twice as long.
            let most = (xs.bytes() as usize)
                .saturating_mul(2)
                .saturating_add(between.len().saturating_mul(all.len()))
                .saturating_add(SLOT);
            self.grow(&mut hold, most)?;
            let mut out = String::new();
            for (n, x) in all.iter().enumerate() {
                if n > 0 {
                    out.push_str(between);
                }
                match x {
                    Value::Str(s) => out.push_str(s),
                    x => out.push_str(&text(x)),
                }
            }
            return self.made(Value::Str(out), hold).map(Some);
        }
        if let ("str/blank?", [x]) = (name, args) {
            if *x.value() == Value::Nil {
                return self.held(Value::Bool(true)).map(Some);
            }
        }
        let Some((Value::Str(s), rest)) = args.split_first().map(|(s, rest)| (s.value(), rest))
        else {
            return Ok(None);
        };
        self.work(s.len())?;
        let words: Vec<&str> = rest
            .iter()
            .filter_map(|a| match a.value() {
                Value::Str(s) => Some(s.as_str()),
                _ => None,
            })
            .collect();
        let numbers: Vec<i64> = rest
            .iter()
            .filter_map(|a| match a.value() {
                Value::Int(n) => Some(*n),
                _ => None,
            })
            .collect();
        if words.len() + numbers.len() != rest.len() {
            return Ok(None);
        }
        // Where the `n`th character starts, when there's one or it's the end.
        let at = |n: i64| {
            let n = usize::try_from(n).ok()?;
            let mut starts = s.char_indices().map(|(i, _)| i).chain([s.len()]);
            starts.nth(n)
        };
        let made = match (name, words.as_slice(), numbers.as_slice()) {
            ("subs", [], [from, to @ ..]) if to.len() < 2 => {
                let end = to.first().map_or(Some(s.len()), |n| at(*n));
                let (Some(from), Some(to)) = (at(*from), end) else {
                    return fail("subs was asked for characters past the end of the text");
                };
                if from > to {
                    return fail("subs was asked for text that ends before it starts");
                }
                self.grow(&mut hold, SLOT + to - from)?;
                Value::Str(s[from..to].to_string())
            }
            ("str/split", [by], []) => {
                let parts = if by.is_empty() {
                    s.chars().count()
                } else {
                    s.matches(by).count() + 1
                };
                let most = parts.saturating_add(1).saturating_mul(SLOT);
                self.grow(&mut hold, most.saturating_add(s.len()))?;
                let mut out: Vec<Value> = if by.is_empty() {
                    s.chars().map(|c| Value::Str(c.to_string())).collect()
                } else {
                    s.split(by).map(|p| Value::Str(p.to_string())).collect()
                };
                // As Clojure: nothing after the last separator isn't a part, and no text is one empty part.
                let empty = |v: Option<&Value>| matches!(v, Some(Value::Str(s)) if s.is_empty());
                while !s.is_empty() && empty(out.last()) {
                    out.pop();
                }
                if s.is_empty() && out.is_empty() {
                    out.push(Value::Str(String::new()));
                }
                Value::Vector(out)
            }
            ("str/trim", [], []) => {
                self.grow(&mut hold, SLOT + s.len())?;
                Value::Str(s.trim().to_string())
            }
            ("str/upper-case" | "str/lower-case", [], []) => {
                // One character can become three.
                self.grow(&mut hold, SLOT.saturating_add(s.len().saturating_mul(3)))?;
                Value::Str(match name {
                    "str/upper-case" => s.to_uppercase(),
                    _ => s.to_lowercase(),
                })
            }
            ("str/replace", [from, to], []) => {
                let grown = s.matches(from).count().saturating_mul(to.len());
                self.grow(
                    &mut hold,
                    grown.saturating_add(s.len()).saturating_add(SLOT),
                )?;
                Value::Str(s.replace(from, to))
            }
            ("str/blank?", [], []) => Value::Bool(s.trim().is_empty()),
            ("str/includes?", [part], []) => Value::Bool(s.contains(part)),
            ("str/starts-with?", [part], []) => Value::Bool(s.starts_with(part)),
            ("str/ends-with?", [part], []) => Value::Bool(s.ends_with(part)),
            ("str/index-of", [part], []) => match s.find(part) {
                Some(i) => Value::Int(s[..i].chars().count() as i64),
                None => Value::Nil,
            },
            _ => return Ok(None),
        };
        self.made(made, hold).map(Some)
    }

    /// A builtin that takes numbers or text, and makes one.
    fn plain(&self, name: &str, args: &[Value]) -> R<Value> {
        Ok(match (name, args) {
            ("=", [a, rest @ ..]) => Value::Bool(rest.iter().all(|b| equal(a, b))),
            ("<" | ">" | "<=" | ">=", [_, _, ..]) => {
                let ns = args.iter().map(number).collect::<R<Vec<_>>>()?;
                Value::Bool(ns.windows(2).all(|w| match name {
                    "<" => w[0] < w[1],
                    ">" => w[0] > w[1],
                    "<=" => w[0] <= w[1],
                    _ => w[0] >= w[1],
                }))
            }
            ("+" | "*", _) => arithmetic(name, args)?,
            ("-" | "/", [_, ..]) => arithmetic(name, args)?,
            ("round", [x]) => match x {
                Value::Int(_) => x.clone(),
                _ => float_or_int(number(x)?.round()),
            },
            ("round", [x, Value::Int(places)]) if (0..=15).contains(places) => {
                let scale = 10f64.powi(*places as i32);
                Value::Float((number(x)? * scale).round() / scale)
            }
            // Text to a number, as a fetched JSON value often is ("53.3498"); nil when it isn't one.
            ("parse-number", [Value::Str(s)]) => match s.trim().parse::<i64>() {
                Ok(i) => Value::Int(i),
                Err(_) => match s.trim().parse::<f64>() {
                    Ok(f) if f.is_finite() => Value::Float(f),
                    _ => Value::Nil,
                },
            },
            ("parse-number", [n @ (Value::Int(_) | Value::Float(_))]) => n.clone(),
            ("parse-number", [_]) => Value::Nil,
            // As Clojure: `mod` takes the divisor's sign, `quot` drops the fraction.
            ("mod" | "quot", [Value::Int(a), Value::Int(b)]) => {
                let (a, b) = (*a, *b);
                if b == 0 {
                    return fail("can't divide by zero");
                }
                match name {
                    "quot" => match a.checked_div(b) {
                        Some(q) => Value::Int(q),
                        None => return fail("the number is too large"),
                    },
                    _ => {
                        let r = a.checked_rem(b).unwrap_or(0);
                        Value::Int(if r != 0 && (r < 0) != (b < 0) {
                            r + b
                        } else {
                            r
                        })
                    }
                }
            }
            ("mod" | "quot", [a, b]) => {
                let (a, b) = (number(a)?, number(b)?);
                if b == 0.0 {
                    return fail("can't divide by zero");
                }
                float_or_int(match name {
                    "quot" => (a / b).trunc(),
                    _ => a - b * (a / b).floor(),
                })
            }
            ("abs", [Value::Int(n)]) => match n.checked_abs() {
                Some(n) => Value::Int(n),
                None => return fail("the number is too large"),
            },
            ("abs", [x]) => Value::Float(number(x)?.abs()),
            // Whole seconds from one moment to another: env/now, :last-at, a kept time.
            ("seconds-between", [from, to]) => {
                Value::Int(moment(to)?.as_second() - moment(from)?.as_second())
            }
            _ => return fail(format!("{name} can't take {}", said(args))),
        })
    }

    /// `(sort xs)` and `(sort-by f xs)`: smallest first, numbers or text, equal ones as they were.
    fn sorted(&mut self, name: &str, args: Vec<Val>) -> R<Val> {
        let mut args = args.into_iter();
        let by = match name {
            "sort-by" => args.next(),
            _ => None,
        };
        let (Some(xs), None) = (args.next(), args.next()) else {
            return fail(match name {
                "sort-by" => "sort-by takes a function and a list",
                _ => "sort takes a list",
            });
        };
        let xs = self.list(xs)?;
        let mut hold = self.hold();
        self.grow(&mut hold, SLOT + xs.bytes() as usize)?;
        let mut pairs: Vec<(Value, Value)> = Vec::with_capacity(items(xs.value()).len());
        for x in items(xs.value()) {
            self.step()?;
            let key = match &by {
                Some(f) => {
                    let item = self.copied(x)?;
                    let key = self.apply(f.clone(), vec![item])?;
                    self.put(key, &mut hold)?
                }
                None => x.clone(),
            };
            pairs.push((key, x.clone()));
        }
        let numbers = pairs.iter().all(|(k, _)| number(k).is_ok());
        let text = pairs.iter().all(|(k, _)| matches!(k, Value::Str(_)));
        if !(numbers || text) {
            return fail("sort orders numbers, or text, not both or anything else");
        }
        // About n log n comparisons, counted before they're made.
        let n = pairs.len();
        self.work(
            n.saturating_mul(n.max(2).ilog2() as usize)
                .saturating_mul(SLOT),
        )?;
        pairs.sort_by(|(a, _), (b, _)| match (a, b) {
            (Value::Str(a), Value::Str(b)) => a.cmp(b),
            _ => number(a)
                .ok()
                .zip(number(b).ok())
                .and_then(|(a, b)| a.partial_cmp(&b))
                .unwrap_or(std::cmp::Ordering::Equal),
        });
        let out = pairs.into_iter().map(|(_, x)| x).collect();
        Ok(self.keep(Value::Vector(out), hold))
    }

    /// The next 64 bits of this run's chance (SplitMix64). The first use asks
    /// the app for a seed, so the run's record holds it and replays exactly.
    fn next_random(&mut self) -> R<u64> {
        let state = match self.rng {
            Some(state) => state,
            None => {
                let seed = self.requested(Value::Map(vec![(kw("op"), kw("seed"))]))?;
                let seed = self.data(seed)?;
                match seed.value() {
                    Value::Str(s) if s.len() == 16 && s.bytes().all(|b| b.is_ascii_hexdigit()) => {
                        u64::from_str_radix(s, 16).unwrap_or(0)
                    }
                    _ => return fail("the app's seed isn't 16 hex digits"),
                }
            }
        };
        let state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        self.rng = Some(state);
        let mut z = state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        Ok(z ^ (z >> 31))
    }

    /// From 0 up to `n - 1`, each equally likely. `n` is more than 0.
    fn random_below(&mut self, n: u64) -> R<u64> {
        let limit = u64::MAX - (u64::MAX % n);
        loop {
            self.step()?;
            let x = self.next_random()?;
            if x < limit {
                return Ok(x % n);
            }
        }
    }

    fn random(&mut self, name: &str, args: Vec<Val>) -> R<Val> {
        let held: Vec<Data> = args.into_iter().map(|a| self.data(a)).collect::<R<_>>()?;
        match (name, held.as_slice()) {
            ("rand", rest) if rest.len() <= 1 => {
                let top = match rest.first() {
                    Some(n) => number(n.value())?,
                    None => 1.0,
                };
                let unit = (self.next_random()? >> 11) as f64 / (1u64 << 53) as f64;
                self.held(Value::Float(unit * top))
            }
            ("rand-int", [n]) => match n.value() {
                &Value::Int(n) if n > 0 => {
                    let x = self.random_below(n as u64)?;
                    self.held(Value::Int(x as i64))
                }
                _ => fail("rand-int takes a whole number more than 0"),
            },
            ("rand-nth", [xs]) => {
                let xs = self.list(Val::Data(xs.clone()))?;
                let n = items(xs.value()).len();
                if n == 0 {
                    return fail("rand-nth needs a list with something in it");
                }
                let i = self.random_below(n as u64)? as usize;
                self.copied(&items(xs.value())[i])
            }
            // Fisher–Yates, from the last item down.
            ("shuffle", [xs]) => {
                let xs = self.list(Val::Data(xs.clone()))?;
                let mut hold = self.hold();
                self.grow(&mut hold, SLOT + xs.bytes() as usize)?;
                let mut out = items(xs.value()).to_vec();
                for i in (1..out.len()).rev() {
                    let j = self.random_below(i as u64 + 1)? as usize;
                    out.swap(i, j);
                }
                Ok(self.keep(Value::Vector(out), hold))
            }
            _ => fail(format!("{name} was given the wrong arguments")),
        }
    }

    /// A list to go through: a map as its `[key value]` pairs, which are made; nil as none.
    fn list(&mut self, v: Val) -> R<Data> {
        let held = self.data(v)?;
        match held.value() {
            Value::Vector(_) | Value::List(_) | Value::Set(_) | Value::Nil => Ok(held),
            Value::Map(entries) => {
                let mut hold = self.hold();
                self.grow(&mut hold, SLOT + entries.len().saturating_mul(SLOT))?;
                let mut pairs = Vec::with_capacity(entries.len());
                for (k, v) in entries {
                    let (k, v) = (self.part(k, &mut hold)?, self.part(v, &mut hold)?);
                    pairs.push(Value::Vector(vec![k, v]));
                }
                Ok(Data::Shared(Rc::new(Held {
                    value: Value::Vector(pairs),
                    hold,
                })))
            }
            other => fail(format!(
                "{} isn't a list",
                said(std::slice::from_ref(other))
            )),
        }
    }
}

impl Input {
    /// What this device grants, within what the action declares.
    fn granted_for(&self, declared: &Needs) -> Needs {
        Needs {
            fetch: declared
                .fetch
                .iter()
                .filter(|h| self.granted.fetch.contains(h))
                .cloned()
                .collect(),
            read: declared
                .read
                .iter()
                .filter(|p| self.granted.read.contains(p))
                .cloned()
                .collect(),
            locate: declared.locate && self.granted.locate,
            ask: declared.ask && self.granted.ask,
            who: declared.who && self.granted.who,
            add: declared
                .add
                .iter()
                .filter(|p| self.granted.add.contains(p))
                .cloned()
                .collect(),
        }
    }
}

/// A pattern `bind` takes; checked when the action is read, so binding never meets another.
fn check_pattern(p: &Value) -> Result<(), String> {
    match p {
        Value::Symbol(s) if !s.contains('/') && !SPECIAL.contains(&s.as_str()) => Ok(()),
        Value::Vector(xs) => xs.iter().try_for_each(check_pattern),
        Value::Map(entries) => entries.iter().try_for_each(|(k, v)| match (k, v) {
            (Value::Keyword(k), Value::Vector(names)) if k == "keys" => {
                names.iter().try_for_each(|n| match n {
                    Value::Symbol(s) if !s.contains('/') => Ok(()),
                    _ => Err("{:keys [...]} names symbols".to_string()),
                })
            }
            (Value::Keyword(k), Value::Symbol(_)) if k == "as" => Ok(()),
            _ => Err("a map pattern is {:keys [a b]} with an optional :as".to_string()),
        }),
        other => Err(format!("{} can't name a value", print(other))),
    }
}

/// The host of an `https://` address, without a port or user.
pub(crate) fn https_host(url: &str) -> Option<&str> {
    let rest = url.strip_prefix("https://")?;
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let host = &rest[..end];
    if host.is_empty() || host.contains('@') || host.contains(':') {
        return None;
    }
    Some(host)
}

fn truthy(v: &Val) -> bool {
    match v {
        Val::Data(d) => truthy_value(d.value()),
        _ => true,
    }
}

fn truthy_value(v: &Value) -> bool {
    !matches!(v, Value::Nil | Value::Bool(false))
}

/// Equal as values: maps and sets regardless of order, `1` and `1.0` not (as EDN has them).
fn equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Str(a), Value::Str(b)) => a == b,
        (Value::Keyword(a), Value::Keyword(b)) => a == b,
        (Value::Int(a), Value::Int(b)) => a == b,
        (Value::Vector(a), Value::Vector(b)) | (Value::List(a), Value::List(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| equal(a, b))
        }
        (Value::Map(m), Value::Map(n)) => {
            m.len() == n.len()
                && (m
                    .iter()
                    .zip(n)
                    .all(|((k, v), (l, w))| equal(k, l) && equal(v, w))
                    || print(a) == print(b))
        }
        (Value::Set(x), Value::Set(y)) => {
            x.len() == y.len()
                && (x.iter().zip(y).all(|(a, b)| equal(a, b)) || print(a) == print(b))
        }
        _ if length(a).is_some() != length(b).is_some() => false,
        _ => print(a) == print(b),
    }
}

/// What a map or list has at `k`, where it is; nil when it has nothing.
fn lookup<'v>(m: &'v Value, k: &Value) -> &'v Value {
    const NIL: &Value = &Value::Nil;
    match (m, k) {
        (Value::Map(entries), _) => entries
            .iter()
            .find(|(mk, _)| equal(mk, k))
            .map_or(NIL, |(_, v)| v),
        (Value::Vector(xs), Value::Int(i)) if *i >= 0 => xs.get(*i as usize).unwrap_or(NIL),
        _ => NIL,
    }
}

fn dedupe(items: Vec<Value>) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::with_capacity(items.len());
    for x in items {
        if !out.iter().any(|y| equal(y, &x)) {
            out.push(x);
        }
    }
    out
}

/// A later entry with the same key wins, as `assoc` would.
fn dedupe_map(entries: Vec<(Value, Value)>) -> Vec<(Value, Value)> {
    let mut out: Vec<(Value, Value)> = Vec::with_capacity(entries.len());
    for (k, v) in entries {
        out.retain(|(ok, _)| !equal(ok, &k));
        out.push((k, v));
    }
    out
}

/// The first of a large value, to stand for it in a message.
fn shortened(v: &Value) -> Value {
    const MOST: usize = 20;
    match v {
        Value::Vector(xs) | Value::List(xs) | Value::Set(xs) => {
            Value::Vector(xs.iter().take(MOST).map(shortened).collect())
        }
        Value::Map(m) => Value::Map(
            m.iter()
                .take(MOST)
                .map(|(k, v)| (shortened(k), shortened(v)))
                .collect(),
        ),
        Value::Str(s) => Value::Str(s.chars().take(200).collect()),
        other => other.clone(),
    }
}

/// Arguments as an error message says them: each cut to a few hundred characters, so a
/// mistake made with a large value doesn't make a message as large.
fn said(args: &[Value]) -> String {
    const MOST: usize = 200;
    args.iter()
        .map(|a| {
            let p = if weight(a) > 4096 {
                print(&shortened(a))
            } else {
                print(a)
            };
            match p.char_indices().nth(MOST) {
                Some((at, _)) => format!("{}…", &p[..at]),
                None => p,
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// A value as `str` writes it: text as itself, nil as nothing, anything else printed.
fn text(v: &Value) -> String {
    match v {
        Value::Str(s) => s.clone(),
        Value::Nil => String::new(),
        Value::Char(c) => c.to_string(),
        other => print(other),
    }
}

fn number(v: &Value) -> R<f64> {
    match v {
        Value::Int(i) => Ok(*i as f64),
        Value::Float(f) => Ok(*f),
        other => fail(format!(
            "{} isn't a number",
            said(std::slice::from_ref(other))
        )),
    }
}

fn float_or_int(f: f64) -> Value {
    if f.fract() == 0.0 && f.abs() < 9.007_199_254_740_992e15 {
        Value::Int(f as i64)
    } else {
        Value::Float(f)
    }
}

/// Integers stay integers (refusing overflow); a float anywhere makes a float. `/` always divides as floats.
fn arithmetic(op: &str, args: &[Value]) -> R<Value> {
    let ints: Option<Vec<i64>> = args
        .iter()
        .map(|a| {
            if let Value::Int(i) = a {
                Some(*i)
            } else {
                None
            }
        })
        .collect();
    // Whole numbers that divide exactly give a whole number, as in Clojure.
    let exact = |ints: &Vec<i64>| {
        ints.len() > 1
            && ints[1..]
                .iter()
                .try_fold(ints[0], |a, x| match a.checked_rem(*x) {
                    Some(0) => a.checked_div(*x),
                    _ => None,
                })
                .is_some()
    };
    let whole = ints.filter(|i| op != "/" || exact(i));
    if let Some(ints) = whole {
        let overflow = || fail::<Value>("the number is too large");
        let mut acc: i64 = match (op, ints.as_slice()) {
            ("+", []) => return Ok(Value::Int(0)),
            ("*", []) => return Ok(Value::Int(1)),
            ("-", [x]) => return x.checked_neg().map(Value::Int).map_or_else(overflow, Ok),
            _ => ints[0],
        };
        for x in &ints[1..] {
            let next = match op {
                "+" => acc.checked_add(*x),
                "-" => acc.checked_sub(*x),
                "/" => acc.checked_div(*x),
                _ => acc.checked_mul(*x),
            };
            acc = match next {
                Some(n) => n,
                None => return overflow(),
            };
        }
        return Ok(Value::Int(acc));
    }
    let ns = args.iter().map(number).collect::<R<Vec<_>>>()?;
    let result = match (op, ns.as_slice()) {
        ("+", _) => ns.iter().sum(),
        ("*", _) => ns.iter().product(),
        ("-", [x]) => -x,
        ("/", [x]) => 1.0 / x,
        _ => ns[1..].iter().fold(ns[0], |acc, x| match op {
            "-" => acc - x,
            _ => acc / x,
        }),
    };
    if !result.is_finite() {
        return fail(if op == "/" {
            "division by zero"
        } else {
            "the number is too large"
        });
    }
    Ok(Value::Float(result))
}

/// The names closest to `name`, for a "did you mean": at most two edits away, nearest first, up to three.
pub(crate) fn closest(name: &str, known: &[String]) -> Vec<String> {
    let mut scored: Vec<(usize, &String)> = known
        .iter()
        .filter(|k| k.as_str() != name)
        .map(|k| (edit_distance(name, k), k))
        .filter(|(d, k)| {
            let len = k.chars().count();
            *d <= (len / 5).max(2).min(len.saturating_sub(1)).max(1)
        })
        .collect();
    scored.sort();
    scored.dedup_by(|a, b| a.1 == b.1);
    // Only the closest: a farther one beside it is noise.
    let best = scored.first().map(|(d, _)| *d);
    scored.retain(|(d, _)| Some(*d) == best);
    scored.into_iter().take(3).map(|(_, k)| k.clone()).collect()
}

fn edit_distance(a: &str, b: &str) -> usize {
    let (a, b): (Vec<char>, Vec<char>) = (a.chars().collect(), b.chars().collect());
    // Two rows back, for two letters swapped, which is one slip ("cuont").
    let mut before: Vec<usize> = vec![0; b.len() + 1];
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for i in 1..=a.len() {
        let mut next = vec![i; b.len() + 1];
        for j in 1..=b.len() {
            next[j] = (row[j] + 1)
                .min(next[j - 1] + 1)
                .min(row[j - 1] + usize::from(a[i - 1] != b[j - 1]));
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                next[j] = next[j].min(before[j - 2] + 1);
            }
        }
        before = std::mem::replace(&mut row, next);
    }
    row[b.len()]
}

/// A moment: RFC 3339 text, or `#inst` of it.
fn moment(v: &Value) -> R<jiff::Timestamp> {
    let text = match v {
        Value::Str(s) => Some(s.as_str()),
        Value::Tagged(tag, inner) if tag == "inst" => match inner.as_ref() {
            Value::Str(s) => Some(s.as_str()),
            _ => None,
        },
        _ => None,
    };
    match text.and_then(|s| s.parse::<jiff::Timestamp>().ok()) {
        Some(t) => Ok(t),
        None => fail(format!(
            "{} isn't a moment in time",
            said(std::slice::from_ref(v))
        )),
    }
}
