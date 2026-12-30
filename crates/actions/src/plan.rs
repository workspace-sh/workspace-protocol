//! What runs now. Given a document's actions and places and something that
//! just happened, this decides which places run, which are held back and
//! why, and which wait for this device to grant what their action needs
//! (`docs/actions/reference.md`, Triggers; `docs/actions/running.md`).

use jiff::Timestamp;
use workspace_edn::Value;

use crate::action::{anonymous, parse_action, Needs};
use crate::chain::Chain;
use crate::place::{content_hash, Doc, Place, Problem};
use crate::trigger::Trigger;
use crate::window::{due, Due};

/// Something that happened, which may run actions.
#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    /// The document opened.
    Open,
    /// Time passed: only clocks are checked.
    Tick,
    /// Someone tapped a place's mark.
    Tap {
        key: String,
        /// The `:id` of the element that was tapped, when it was on one.
        part: Option<String>,
        /// The command chosen from the value's menu; `None` is a plain tap.
        command: Option<String>,
    },
    /// A field, or a named piece of text, changed; in a table, in that row.
    Edit { name: String, row: Option<String> },
    /// Another file changed, by path relative to the document.
    Change(String),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Run {
    pub key: String,
    pub action: String,
    /// The action's content: what it's granted by.
    pub hash: String,
    pub edn: String,
    pub request: Value,
    pub ctx: Value,
    /// What this device grants, within what the action declares.
    pub granted: Needs,
    /// The moment a clock run is for.
    pub slot: Option<Timestamp>,
}

/// A place whose trigger fired, held back by its window.
#[derive(Debug, Clone, PartialEq)]
pub struct Held {
    pub key: String,
    pub action: String,
    pub why: String,
    pub until: Option<Timestamp>,
}

/// An action that would run if this device granted what it's missing.
#[derive(Debug, Clone, PartialEq)]
pub struct Ungranted {
    pub action: String,
    /// The action's content: what it would be granted by.
    pub hash: String,
    pub missing: Needs,
    pub keys: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Plan {
    pub runs: Vec<Run>,
    /// Nothing ran, for the chain that led here is as long as one may be.
    pub stopped: bool,
    pub held: Vec<Held>,
    pub ungranted: Vec<Ungranted>,
    pub problems: Vec<Problem>,
}

fn kw(s: &str) -> Value {
    Value::Keyword(s.into())
}

fn field<'a>(map: &'a Value, name: &str) -> Option<&'a Value> {
    let Value::Map(entries) = map else {
        return None;
    };
    entries
        .iter()
        .find(|(k, _)| matches!(k, Value::Keyword(k) | Value::Str(k) if k == name))
        .map(|(_, v)| v)
}

fn empty(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Nil) => true,
        Some(Value::Str(s)) => s.is_empty(),
        _ => false,
    }
}

/// Whether the cell an `[:edit name]` trigger watches has something in it
/// that the last run wasn't made from.
fn inputs_changed(place: &Place, name: &str) -> bool {
    let now = field(&place.inputs, name);
    let then = place.from.as_ref().and_then(|f| field(f, name));
    !empty(now) && now != then
}

/// Whether `event` fires `trigger` at `place`, and whether it does so
/// because the place's inputs changed, which a fresh value doesn't hold back.
fn fires(trigger: &Trigger, event: &Event, place: &Place) -> (bool, bool) {
    match (trigger, event) {
        (Trigger::Open, Event::Open) => (true, false),
        (Trigger::At(_) | Trigger::Cron(..), Event::Open | Event::Tick) => (true, false),
        (Trigger::Tap | Trigger::None, Event::Tap { key, .. }) => (*key == place.key, false),
        // A format that records what a value was made from sees an edit
        // whenever it's made, by any app: the record no longer matches.
        (Trigger::Edit(name), Event::Open) if place.from.is_some() => {
            let changed = inputs_changed(place, name);
            (changed, changed)
        }
        (Trigger::Edit(name), Event::Edit { name: edited, row }) if name == edited => {
            let here = row
                .as_ref()
                .is_none_or(|r| place.key.starts_with(&format!("r:{r}:")));
            let changed = place.from.is_none() || inputs_changed(place, name);
            (here && changed, here && changed)
        }
        (Trigger::Change(path), Event::Change(changed)) => (path == changed, false),
        _ => (false, false),
    }
}

fn missing(declared: &Needs, granted: &Needs) -> Needs {
    Needs {
        fetch: declared
            .fetch
            .iter()
            .filter(|h| !granted.fetch.contains(h))
            .cloned()
            .collect(),
        read: declared
            .read
            .iter()
            .filter(|p| !granted.read.contains(p))
            .cloned()
            .collect(),
        locate: declared.locate && !granted.locate,
        ask: declared.ask && !granted.ask,
        who: declared.who && !granted.who,
        add: declared
            .add
            .iter()
            .filter(|p| !granted.add.contains(p))
            .cloned()
            .collect(),
    }
}

fn within(declared: &Needs, granted: &Needs) -> Needs {
    Needs {
        fetch: declared
            .fetch
            .iter()
            .filter(|h| granted.fetch.contains(h))
            .cloned()
            .collect(),
        read: declared
            .read
            .iter()
            .filter(|p| granted.read.contains(p))
            .cloned()
            .collect(),
        locate: declared.locate && granted.locate,
        ask: declared.ask && granted.ask,
        who: declared.who && granted.who,
        add: declared
            .add
            .iter()
            .filter(|p| granted.add.contains(p))
            .cloned()
            .collect(),
    }
}

/// What runs for `event`. `grants` says what this device grants each action,
/// by its content (`content_hash`), never its id. `base_ctx` is what the app knows about this run (its locale, the
/// member, the device, its timeout): every run's `ctx` starts from it.
pub fn plan(
    doc: &Doc,
    event: &Event,
    now: Timestamp,
    local_zone: Option<&str>,
    grants: &dyn Fn(&str) -> Needs,
    base_ctx: &Value,
) -> Plan {
    let led = Led {
        chain: &Chain::Person,
        path: "",
    };
    plan_with(
        doc,
        event,
        now,
        local_zone,
        grants,
        base_ctx,
        &|_| None,
        led,
    )
}

/// What led to an event, and where the document it happened to is.
#[derive(Debug, Clone, Copy)]
pub struct Led<'a> {
    pub chain: &'a Chain,
    /// The document's path in its workspace: the same on every device.
    pub path: &'a str,
}

/// Said of a run that would go round again, and of a chain that's too long.
const AROUND: &str =
    "it's one of the actions that led to this change, so running it again might never end";
const TOO_LONG: &str = "too many actions led to this change, one after another, so they've stopped until someone changes the file";

/// `plan`, with what this device put aside for each place's next run, and
/// what led to the event.
#[allow(clippy::too_many_arguments)]
pub fn plan_with(
    doc: &Doc,
    event: &Event,
    now: Timestamp,
    local_zone: Option<&str>,
    grants: &dyn Fn(&str) -> Needs,
    base_ctx: &Value,
    state: &dyn Fn(&Place) -> Option<Value>,
    led: Led,
) -> Plan {
    let mut out = Plan {
        problems: doc.problems.clone(),
        ..Plan::default()
    };
    for place in doc.places.iter().filter(|p| !p.edited) {
        let Some(defined) = doc.action(&place.action) else {
            out.problems.push(Problem::new(
                place.key.clone(),
                format!("no action {} in this document", place.action),
            ));
            continue;
        };
        let Ok(action) = parse_action(&defined.edn) else {
            continue;
        };
        // An action with commands answers a tap, whatever else it runs on.
        let tapped = [Trigger::Tap];
        let triggers = match event {
            Event::Tap { .. } if !action.commands.is_empty() => &tapped,
            _ => action.on.each(),
        };
        let fired: Vec<(&Trigger, bool)> = triggers
            .iter()
            .map(|t| (t, fires(t, event, place)))
            .filter(|(_, (fired, _))| *fired)
            .map(|(t, (_, for_new_inputs))| (t, for_new_inputs))
            .collect();
        if fired.is_empty() {
            continue;
        }
        // Only a change can be another run's doing: what a person does, and a clock, start afresh.
        if matches!(event, Event::Change(_) | Event::Edit { .. }) {
            let full = *led.chain == Chain::Full;
            if full || led.chain.has(led.path, &action.id) {
                out.stopped |= full;
                out.held.push(Held {
                    key: place.key.clone(),
                    action: action.id.clone(),
                    why: if full { TOO_LONG } else { AROUND }.into(),
                    until: None,
                });
                continue;
            }
        }
        let last = match place.at.as_deref().map(str::parse::<Timestamp>) {
            Some(Ok(t)) => Some(t),
            Some(Err(_)) => {
                out.problems.push(Problem::new(
                    place.key.clone(),
                    format!(
                        "{:?} isn't a time; the value is treated as never run",
                        place.at
                    ),
                ));
                None
            }
            None => None,
        };
        // The first of them that's due runs it; held back only when every one is.
        let mut ready = None;
        let mut held = None;
        let mut wrong = None;
        for (on, for_new_inputs) in fired {
            let fresh = action.fresh.as_deref().filter(|_| !for_new_inputs);
            match due(on, fresh, last, now, local_zone) {
                Ok(Due::Now { slot }) => {
                    ready = Some((on, slot));
                    break;
                }
                Ok(Due::Later { until, why }) => {
                    held.get_or_insert(Held {
                        key: place.key.clone(),
                        action: action.id.clone(),
                        why: why.into(),
                        until,
                    });
                }
                Err(message) => {
                    wrong.get_or_insert(Problem::new(action.id.clone(), message));
                }
            }
        }
        out.problems.extend(wrong);
        let Some((on, slot)) = ready else {
            out.held.extend(held);
            continue;
        };
        let hash = content_hash(&defined.edn);
        let granted = grants(&hash);
        let lacks = missing(&action.needs, &granted);
        if lacks != Needs::default() {
            match out.ungranted.iter_mut().find(|u| u.action == action.id) {
                Some(u) => u.keys.push(place.key.clone()),
                None => out.ungranted.push(Ungranted {
                    action: action.id.clone(),
                    hash,
                    missing: lacks,
                    keys: vec![place.key.clone()],
                }),
            }
            continue;
        }
        let trigger = match (on, event) {
            (Trigger::At(_) | Trigger::Cron(..), _) => kw("clock"),
            (_, Event::Open) => kw("open"),
            (_, Event::Tick) => kw("clock"),
            (_, Event::Tap { command, .. }) => {
                // With commands, a tap is the first of them.
                let chosen = command
                    .as_ref()
                    .or_else(|| action.commands.first().map(|c| &c.0));
                match chosen {
                    None => kw("tap"),
                    Some(name) if action.commands.iter().any(|c| c.0 == *name) => {
                        Value::Vector(vec![kw("command"), kw(name)])
                    }
                    Some(name) => {
                        let message = format!("{} has no command called :{name}", action.id);
                        out.problems.push(Problem::new(action.id.clone(), message));
                        continue;
                    }
                }
            }
            (_, Event::Edit { name, .. }) => {
                Value::Vector(vec![kw("edit"), Value::Str(name.clone())])
            }
            (_, Event::Change(path)) => Value::Vector(vec![kw("change"), Value::Str(path.clone())]),
        };
        let mut ctx = match base_ctx {
            Value::Map(entries) => entries.clone(),
            _ => Vec::new(),
        };
        ctx.retain(|(k, _)| !matches!(k, Value::Keyword(k) if ["trigger", "action", "place", "last", "last-at", "slot", "state", "part"].contains(&k.as_str())));
        ctx.push((kw("trigger"), trigger));
        ctx.push((kw("action"), kw(&action.id)));
        ctx.push((kw("place"), Value::Str(place.key.clone())));
        if place.at.is_some() {
            ctx.push((kw("last"), place.value.clone()));
            ctx.push((
                kw("last-at"),
                Value::Str(place.at.clone().unwrap_or_default()),
            ));
        }
        if let Some(state) = state(place) {
            ctx.push((kw("state"), state));
        }
        if let Event::Tap {
            part: Some(part), ..
        } = event
        {
            ctx.push((kw("part"), Value::Str(part.clone())));
        }
        if let Some(slot) = slot {
            ctx.push((kw("slot"), Value::Str(slot.to_string())));
        }
        let granted = within(&action.needs, &granted);
        // Who's running isn't in the run's input, nor so in its record, unless it may know.
        let ctx = if granted.who {
            Value::Map(ctx)
        } else {
            anonymous(&Value::Map(ctx))
        };
        out.runs.push(Run {
            key: place.key.clone(),
            action: action.id.clone(),
            hash,
            edn: defined.edn.clone(),
            request: place.inputs.clone(),
            ctx,
            granted,
            slot,
        });
    }
    out
}
