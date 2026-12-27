//! A Markdown document's actions are files in its assets folder.

use serde_json::{Map, Value as J};
use workspace_actions::{assets, markdown};

const EDN: &str = "{:id :geo/place :on :open :fn (fn [r env ctx] {:keep \"<a>\"})}";

fn text() -> String {
    format!(
        "# Trip\n\n<!--[kept geo/place {{:q \"Cork\"}}]-->x<!--[kept/end]-->\n\n{}\n",
        markdown::action_block(EDN).unwrap()
    )
}

fn as_map(files: std::collections::BTreeMap<String, String>) -> Map<String, J> {
    files.into_iter().map(|(k, v)| (k, J::String(v))).collect()
}

#[test]
fn storing_takes_the_action_out_of_the_text_and_keeps_its_content() {
    let before = markdown::read_doc(&text());
    let (stored, files) = assets::store(&text());
    assert_eq!(
        stored,
        "# Trip\n\n<!--[kept geo/place {:q \"Cork\"}]-->x<!--[kept/end]-->\n"
    );
    assert_eq!(files["actions/geo/place.edn"], EDN);
    // The same EDN, so the same grant.
    let after = markdown::read_doc_with(&stored, Some(&as_map(files)));
    assert_eq!(after.actions, before.actions);
    assert_eq!(after.places, before.places);
    assert!(after.problems.is_empty(), "{:?}", after.problems);
    // Again changes nothing.
    assert_eq!(assets::store(&stored), (stored, Default::default()));
}

#[test]
fn an_action_typed_into_the_text_is_newer_than_the_file() {
    let (_, files) = assets::store(&text());
    let newer = text().replace(":on :open", ":on :tap");
    assert!(
        markdown::read_doc_with(&newer, Some(&as_map(files))).actions[0]
            .edn
            .contains(":on :tap")
    );
}

#[test]
fn a_file_is_named_for_its_action() {
    let (stored, mut files) = assets::store(&text());
    let edn = files.remove("actions/geo/place.edn").unwrap();
    files.insert("actions/geo/other.edn".into(), edn);
    let doc = markdown::read_doc_with(&stored, Some(&as_map(files)));
    assert!(doc.actions.is_empty());
    assert!(!doc.problems.is_empty());
}

#[test]
fn what_cant_be_a_file_stays_where_it_can_be_put_right() {
    let broken = "<!--action\n{:id\n-->\n";
    assert_eq!(assets::store(broken).0, broken);
    assert_eq!(
        assets::path("geo/place").as_deref(),
        Some("actions/geo/place.edn")
    );
    for id in ["Geo/place", "geo/..", "a/b?", "/a"] {
        assert_eq!(assets::path(id), None, "{id}");
    }
}
