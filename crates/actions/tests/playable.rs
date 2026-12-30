//! Two documents a person can play, driven as an app drives them: plan on
//! what happened, run, answer what it asks, draw what it shows and keep its
//! state on the device (`docs/actions/interactive.md`).

use serde_json::{json, Value as J};
use workspace_actions::{api, markdown};
use workspace_edn::{read, Value};

fn op(name: &str, input: J) -> J {
    let out: J = serde_json::from_str(&api::call(name, &input.to_string(), &mut || false)).unwrap();
    assert_eq!(out["error"], J::Null, "{name}: {out}");
    out
}

/// A document open on one device.
struct Open {
    text: String,
    files: J,
    grants: J,
    states: Vec<J>,
    now: &'static str,
    seed: &'static str,
    /// The last run: what it added, and the document as it's drawn.
    add: J,
    drawn: String,
}

impl Open {
    fn new(id: &str, edn: &str, marker: &str) -> Open {
        // Granted as an app grants it: by the hash of what the document's reader gives.
        let edn = edn.trim();
        let described = op("describe", json!({ "edn": edn }));
        let hash = described["hash"].as_str().unwrap();
        let mut o = Open {
            text: format!("# Play\n\n{marker}\n\n<!--[kept/end]-->\n\nThat's all.\n"),
            files: json!({ format!("actions/{id}.edn"): edn }),
            grants: json!({ hash: described["needs"] }),
            states: vec![],
            now: "2026-12-30T18:00:00Z",
            seed: "0000000000000000",
            add: J::Null,
            drawn: String::new(),
        };
        o.happens(json!("open"));
        o
    }

    fn happens(&mut self, event: J) {
        let planned = op(
            "plan",
            json!({ "format": "markdown", "text": self.text, "files": self.files, "event": event,
                    "now": self.now, "zone": null, "ctx": { "member": { "id": "m1" } },
                    "grants": self.grants, "states": self.states }),
        );
        assert_eq!(planned["problems"], json!([]), "{planned}");
        assert_eq!(planned["runs"].as_array().unwrap().len(), 1, "{planned}");
        let run = &planned["runs"][0];
        let mut answers: Vec<J> = vec![];
        let out = loop {
            let out = op(
                "run",
                json!({ "edn": run["edn"], "input": run["input"], "answers": answers }),
            );
            if out["status"] != "needs" {
                break out;
            }
            let asked = out["requestEdn"].as_str().unwrap();
            let value = match asked {
                "{:op :now}" => self.now,
                "{:op :seed}" => self.seed,
                other => panic!("it asked for {other}"),
            };
            let answer = op("answer", json!({ "requestEdn": asked, "value": value }));
            answers.push(json!([asked, answer["answerEdn"]]));
        };
        assert_eq!(out["status"], "done", "{out}");
        self.states.retain(|s| s["inputs"] != run["inputs"]);
        self.states.push(json!({
            "action": run["action"], "inputs": run["inputs"], "stateEdn": out["stateEdn"],
        }));
        self.add = out["add"].clone();
        let drawn = op(
            "apply",
            json!({ "format": "markdown", "text": self.text, "files": self.files, "shown": true,
                    "results": [{ "key": run["key"], "action": run["action"], "inputs": run["inputs"],
                                  "at": self.now, "keepEdn": out["showEdn"] }] }),
        );
        assert_eq!(drawn["problems"], json!([]), "{drawn}");
        self.drawn = drawn["text"].as_str().unwrap().to_string();
    }

    fn tap(&mut self, part: &str) {
        self.happens(json!({ "tap": "m:0", "part": part }));
    }

    fn hold(&mut self, part: &str, command: &str) {
        self.happens(json!({ "tap": "m:0", "part": part, "command": command }));
    }

    /// The square, letter or key drawn with this name.
    fn face(&self, id: &str) -> &str {
        let from = self.drawn.split_once(&format!("id=\"{id}\"")).expect(id).1;
        let from = from.split_once('>').unwrap().1;
        from.split_once('<').unwrap().0
    }

    fn state(&self, name: &str) -> Value {
        let Value::Map(m) = read(self.states[0]["stateEdn"].as_str().unwrap()).unwrap() else {
            panic!()
        };
        let found = m.iter().find(|(k, _)| *k == Value::Keyword(name.into()));
        found.map_or(Value::Nil, |(_, v)| v.clone())
    }
}

const COLUMNS: &str = "abcdefghijklmnop";

fn square(n: i64, size: i64) -> String {
    format!("{}{}", &COLUMNS[(n % size) as usize..][..1], n / size + 1)
}

fn mines(o: &Open) -> Vec<i64> {
    let Value::Set(all) = o.state("mines") else {
        panic!("no mines are laid")
    };
    all.iter()
        .map(|v| match v {
            Value::Int(n) => *n,
            _ => panic!(),
        })
        .collect()
}

const MINES: &str = include_str!("documents/mines.edn");
const WORD: &str = include_str!("documents/word.edn");

#[test]
fn minesweeper_is_played_to_a_win() {
    let mut o = Open::new(
        "game/mines",
        MINES,
        "<!--[kept game/mines {:size 6 :mines 5}]-->",
    );
    let saved = o.text.clone();
    assert!(
        o.drawn.contains("5 left") && !o.drawn.contains("<time"),
        "{}",
        o.drawn
    );
    assert_eq!(o.face("c4"), "⬜");

    // The first square is never a mine, nor any round it, so it opens a patch.
    o.tap("c4");
    assert_eq!(o.face("c4"), "");
    assert!(o.drawn.contains("data-count=\"up\""), "{}", o.drawn);
    let laid = mines(&o);
    assert_eq!(laid.len(), 5);

    // Pressing and holding flags one; a tap on a flag does nothing.
    let mine = square(laid[0], 6);
    o.hold(&mine, "flag");
    assert_eq!(o.face(&mine), "🚩");
    assert!(o.drawn.contains("4 left"));
    o.tap(&mine);
    assert_eq!(o.face(&mine), "🚩");
    o.hold(&mine, "flag");
    assert_eq!(o.face(&mine), "⬜");

    for n in (0..36).filter(|n| !laid.contains(n)) {
        o.tap(&square(n, 6));
    }
    assert!(o.drawn.contains("Cleared!"), "{}", o.drawn);
    assert_eq!(mines(&o), laid, "the mines stay where they were laid");
    // The document itself was never written to.
    assert_eq!(o.text, saved);
    assert!(markdown::read_doc(&o.drawn).places.len() == 1);
}

#[test]
fn minesweeper_is_lost_on_a_mine() {
    let mut o = Open::new(
        "game/mines",
        MINES,
        "<!--[kept game/mines {:size 6 :mines 5}]-->",
    );
    o.tap("a1");
    let mine = square(mines(&o)[0], 6);
    o.tap(&mine);
    assert!(o.drawn.contains("Boom"));
    assert_eq!(o.drawn.matches("💣").count(), 5);
    let over = o.drawn.clone();
    o.tap("f6");
    assert_eq!(o.drawn, over);
}

#[test]
fn a_large_board_is_within_what_a_run_may_do() {
    let mut o = Open::new(
        "game/mines",
        MINES,
        "<!--[kept game/mines {:size 16 :mines 20}]-->",
    );
    o.tap("h8");
    assert_eq!(o.face("h8"), "");
}

#[test]
fn the_word_is_the_same_for_everyone_and_new_each_day() {
    let mut o = Open::new("game/word", WORD, "<!--[kept game/word]-->");
    // 30 December's word is "crane". Its second A is marked once it has been used.
    for k in ["s", "a", "l", "a", "d"] {
        o.tap(k);
    }
    o.tap("x");
    o.tap("delete");
    o.tap("d");
    o.tap("enter");
    assert_eq!(o.drawn.matches("🟩").count(), 0);
    assert_eq!(o.drawn.matches("🟨").count(), 1, "{}", o.drawn);
    assert_eq!(o.add, J::Null);
    for k in ["c", "r", "a", "n", "e", "enter"] {
        o.tap(k);
    }
    assert!(o.drawn.contains("Solved in 2"), "{}", o.drawn);
    assert_eq!(
        o.add,
        json!({ "to": "Scores.table", "row": { "day": 0, "who": "m1", "guesses": 2 } })
    );
    // Solved once is one row, however often it's tapped after.
    o.tap("enter");
    assert_eq!(o.add, J::Null);

    // At midnight UTC there's a new word and a clear board.
    o.now = "2026-12-31T00:00:00Z";
    o.happens(json!("open"));
    assert!(!o.drawn.contains("🟩") && o.drawn.contains("Guess the word"));
    for k in ["s", "l", "a", "t", "e", "enter"] {
        o.tap(k);
    }
    assert!(o.drawn.contains("Solved in 1"));
}
