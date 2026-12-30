//! What led to a change (`docs/actions/running.md`, Changes). A run's write
//! can start another run, and that one's write the first again. So a write
//! carries the chain of runs that led to it, from device to device, and an
//! action already in the chain doesn't run on it.
//!
//! A step is a hash of an action's document and its name, so a chain says
//! nothing of either to whoever only carries it. No chain at all is a
//! person's change.

use serde_json::Value as J;

/// The most steps a chain may have. One this long is full: nothing runs on it.
pub const STEPS: usize = 8;

/// How many hex digits a step has: 64 bits.
const DIGITS: usize = 16;

/// The chain that led to an event.
#[derive(Debug, Clone, Default, PartialEq)]
pub enum Chain {
    /// A person's change, or an event nothing led to.
    #[default]
    Person,
    /// The runs that led here, oldest first.
    Steps(Vec<String>),
    /// As long as a chain may be, or not one that can be read.
    Full,
}

/// One step: `action`, in the document at `path` in its workspace.
pub fn step(path: &str, action: &str) -> String {
    let mut h = hmac_sha256::Hash::new();
    h.update(b"workspace-action-step\0");
    h.update(path.as_bytes());
    h.update(b"\0");
    h.update(action.as_bytes());
    let all = h.finalize();
    all[..DIGITS / 2]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

impl Chain {
    /// As a change carries it. Anything that isn't a chain is a full one: a
    /// mistake, or a chain made to look like none, starts nothing.
    pub fn read(j: Option<&J>) -> Chain {
        let steps = match j {
            None | Some(J::Null) => return Chain::Person,
            Some(J::Array(steps)) => steps,
            Some(_) => return Chain::Full,
        };
        if steps.is_empty() || steps.len() >= STEPS {
            return Chain::Full;
        }
        let ok = |s: &str| {
            s.len() == DIGITS
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        };
        let read = |s: &J| s.as_str().filter(|s| ok(s)).map(str::to_string);
        match steps.iter().map(read).collect() {
            Some(steps) => Chain::Steps(steps),
            None => Chain::Full,
        }
    }

    /// Whether `action` in the document at `path` is one of its steps. A step
    /// for a document alone stands for every action in it.
    pub fn has(&self, path: &str, action: &str) -> bool {
        let Chain::Steps(steps) = self else {
            return false;
        };
        [step(path, action), step(path, "")]
            .iter()
            .any(|s| steps.contains(s))
    }

    /// The chain a write carries, one step longer: `action`'s, or the whole
    /// document's (`""`) when several of its actions were written at once.
    pub fn then(&self, path: &str, action: &str) -> Vec<String> {
        let mut steps = match self {
            Chain::Steps(steps) => steps.clone(),
            _ => Vec::new(),
        };
        steps.push(step(path, action));
        steps
    }
}
