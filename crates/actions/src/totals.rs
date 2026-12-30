//! How much an action may use over an hour and a day, on one device
//! (`docs/actions/running.md`, Totals). A run has limits of its own; these
//! hold what many small runs add up to. The app keeps what's been used, as
//! this gives it, and asks before each run and each request.
//!
//! Every number is here, for changing in one place. A device can lower one,
//! never raise it.

use jiff::Timestamp;
use serde_json::{json, Map, Value as J};

/// What's counted: its name, and how it's said.
const COUNTED: [(&str, &str); 6] = [
    ("runs", "runs"),
    ("computeUs", "computing time"),
    ("fetchedBytes", "fetching"),
    ("writtenBytes", "writing"),
    ("rows", "rows added"),
    ("requests", "requests"),
];

const MB: u64 = 1024 * 1024;
const SECOND: u64 = 1_000_000;

/// The most of each, in an hour and in a day, by what it's counted against:
/// one action in one document, one document, and one site across every
/// document on the device. No real document should ever meet one. Writing is
/// the tightest: every version is kept on every member's device.
const LIMITS: [(&str, &str, u64, u64); 11] = [
    ("action", "runs", 20_000, 100_000),
    ("action", "computeUs", 300 * SECOND, 900 * SECOND),
    ("action", "fetchedBytes", 25 * MB, 100 * MB),
    ("action", "writtenBytes", MB, 5 * MB),
    ("action", "rows", 1_000, 5_000),
    ("document", "runs", 50_000, 250_000),
    ("document", "computeUs", 600 * SECOND, 1_800 * SECOND),
    ("document", "fetchedBytes", 50 * MB, 200 * MB),
    ("document", "writtenBytes", 2 * MB, 10 * MB),
    ("document", "rows", 2_000, 10_000),
    ("site", "requests", 2_000, 10_000),
];

/// The most pictures one value may draw, and the most they may come to
/// together. The engine counts them; the bytes are held by what loads them.
pub const PICTURES: usize = 100;
pub const PICTURE_BYTES: u64 = 20 * MB;

const HOUR: i64 = 3600;
const DAY_HOURS: i64 = 24;

/// Every limit, as the app reads it.
pub fn limits() -> J {
    let mut out = json!({ "value": { "pictures": PICTURES, "pictureBytes": PICTURE_BYTES } });
    for (of, name, hour, day) in LIMITS {
        out[of][name] = json!({ "hour": hour, "day": day });
    }
    out
}

/// A limit, or what this device lowers it to.
fn lowered(lower: Option<&J>, of: &str, name: &str, span: &str, limit: u64) -> u64 {
    lower
        .and_then(|l| l.get(of)?.get(name)?.get(span)?.as_u64())
        .map_or(limit, |l| l.min(limit))
}

/// What's been used, by the hour: `{"<hour>": {"runs": 3, …}}`, hours since
/// 1970. Hours more than a day from now are dropped: past ones are done with,
/// and future ones come from a clock that was wrong.
type Used = Map<String, J>;

fn recent(used: Option<&J>, hour: i64) -> Used {
    let mut out = Used::new();
    for (h, counts) in used.and_then(J::as_object).into_iter().flatten() {
        let near = h.parse::<i64>().is_ok_and(|h| (hour - h).abs() < DAY_HOURS);
        if near && counts.is_object() {
            out.insert(h.clone(), counts.clone());
        }
    }
    out
}

fn count(counts: &J, name: &str) -> u64 {
    counts.get(name).and_then(J::as_u64).unwrap_or(0)
}

/// Whether something has used all it may.
#[derive(Debug, Clone, PartialEq)]
pub struct Spent {
    /// Said to the person.
    pub why: String,
    /// When there's room again.
    pub until: Timestamp,
}

/// Whether `of` (an action, a document or a site) has anything left at `now`.
pub fn spent(of: &str, used: Option<&J>, now: Timestamp, lower: Option<&J>) -> Option<Spent> {
    let hour = now.as_second().div_euclid(HOUR);
    let used = recent(used, hour);
    let mut worst: Option<Spent> = None;
    for (_, name, in_hour, in_day) in LIMITS.iter().filter(|l| l.0 == of) {
        let mut hours: Vec<(i64, u64)> = used
            .iter()
            .filter_map(|(h, c)| Some((h.parse().ok()?, count(c, name))))
            .collect();
        hours.sort_unstable();
        let this_hour: u64 = hours.iter().filter(|h| h.0 >= hour).map(|h| h.1).sum();
        let mut left: u64 = hours.iter().map(|h| h.1).sum();
        let in_day = lowered(lower, of, name, "day", *in_day);
        let in_hour = lowered(lower, of, name, "hour", *in_hour);
        // The day's first: it's the longer wait. Room comes as its oldest hours pass out of it.
        let (span, back) = if left >= in_day {
            let mut back = hour + DAY_HOURS;
            for (h, n) in &hours {
                left -= n;
                if left < in_day {
                    back = h + DAY_HOURS;
                    break;
                }
            }
            ("today", back)
        } else if this_hour >= in_hour {
            ("this hour", hour + 1)
        } else {
            continue;
        };
        let Ok(until) = Timestamp::from_second(back * HOUR) else {
            continue;
        };
        if worst.as_ref().is_none_or(|w| until > w.until) {
            let said = COUNTED.iter().find(|c| c.0 == *name).map_or("", |c| c.1);
            let subject = match of {
                "action" => "this action has",
                "document" => "this document's actions have",
                _ => "this site has",
            };
            let why = match of {
                "site" => format!("{subject} had all the {said} it may from this device {span}"),
                _ => format!("{subject} had all the {said} allowed {span}"),
            };
            worst = Some(Spent { why, until });
        }
    }
    worst
}

/// `used`, with `more` added to this hour.
pub fn add(used: Option<&J>, now: Timestamp, more: &J) -> J {
    let hour = now.as_second().div_euclid(HOUR);
    let mut used = recent(used, hour);
    let mut counts = used
        .remove(&hour.to_string())
        .and_then(|c| c.as_object().cloned())
        .unwrap_or_default();
    for (name, _) in COUNTED {
        let n = count(more, name);
        if n > 0 {
            let was = counts.get(name).and_then(J::as_u64).unwrap_or(0);
            counts.insert(name.into(), json!(was.saturating_add(n)));
        }
    }
    if !counts.is_empty() {
        used.insert(hour.to_string(), J::Object(counts));
    }
    J::Object(used)
}
