//! How much a run may keep (`docs/actions/running.md`, How much may be kept).
//! A kept value is in the file, so in every member's copy of it. Sizes are
//! found before anything is printed: printing is what a large value costs.

use workspace_edn::{print, Value};

/// The most one value may take: as EDN, and as it's written in its file. A
/// starting point, decided 30 Nov 2026.
pub const KEPT_BYTES: usize = 64 * 1024;

/// The most every kept value in one document may take together, as written:
/// its text, its markers and what its record says. One already past it may
/// only shrink.
pub const DOCUMENT_KEPT_BYTES: usize = 1024 * 1024;

/// The most a file or a `.table` an action reads may hold, as text.
pub const READ_BYTES: u64 = 5 * 1024 * 1024;

/// Whether `v` printed as EDN is larger than `cap`, found without printing it
/// and without going on once it is.
pub fn over(v: &Value, cap: usize) -> bool {
    let mut left = cap;
    let mut take = |n: usize| match left.checked_sub(n) {
        Some(l) => {
            left = l;
            true
        }
        None => false,
    };
    let mut stack: Vec<&Value> = vec![v];
    while let Some(v) = stack.pop() {
        let fits = match v {
            Value::Str(s) => {
                take(2 + s.len())
                    && take(
                        s.bytes()
                            .filter(|b| *b < b' ' || matches!(b, b'"' | b'\\'))
                            .count(),
                    )
            }
            Value::Keyword(s) | Value::Symbol(s) | Value::BigInt(s) | Value::Decimal(s) => {
                take(1 + s.len())
            }
            Value::Vector(xs) | Value::List(xs) | Value::Set(xs) => {
                // A separator for each, before going through them: a long list is refused by its length.
                let ok = take(2 + xs.len().saturating_sub(1).saturating_add(xs.len().min(1)));
                if ok {
                    stack.extend(xs);
                }
                ok
            }
            Value::Map(entries) => {
                let ok = take(2 + entries.len() * 2);
                if ok {
                    stack.extend(entries.iter().flat_map(|(k, x)| [k, x]));
                }
                ok
            }
            Value::Tagged(tag, x) => {
                stack.push(x);
                take(2 + tag.len())
            }
            scalar => take(print(scalar).len()),
        };
        if !fits {
            return true;
        }
    }
    false
}

/// What's said of a value that's too large.
pub fn too_large(what: &str, cap: usize) -> String {
    format!(
        "{what} is larger than {} KB, the most a value may take",
        cap / 1024
    )
}

/// What's said when a document's kept values together would be too large.
pub fn document_full() -> String {
    format!(
        "this document's kept values together would be larger than {} MB",
        DOCUMENT_KEPT_BYTES / 1024 / 1024
    )
}

/// A document's kept values as they're written back: each no larger than one
/// may be, and all of them together no larger than a document's may be.
pub struct Budget {
    total: usize,
}

impl Budget {
    /// `total`: what the document's kept values take now.
    pub fn new(total: usize) -> Self {
        Self { total }
    }

    /// Whether what's kept in a place may go from `was` bytes to `now`: counted if so.
    pub fn take(&mut self, was: usize, now: usize) -> Result<(), String> {
        let total = self.total.saturating_sub(was) + now;
        // One already past it may shrink.
        if now > was && total > DOCUMENT_KEPT_BYTES {
            return Err(document_full());
        }
        self.total = total;
        Ok(())
    }
}
