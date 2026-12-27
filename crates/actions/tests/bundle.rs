//! A TextBundle keeps its actions in `info.json`, not in its text.

use workspace_actions::{bundle, markdown};

const EDN: &str = "{:id :geo/place :on :open :fn (fn [r env ctx] {:keep \"<a>\"})}";
const INFO: &str =
    "{\"version\": 2, \"type\": \"net.daringfireball.markdown\", \"com.example.other\": {\"x\": 1}}";

fn text() -> String {
    format!(
        "# Trip\n\n<!--[kept geo/place {{:q \"Cork\"}}]-->x<!--[kept/end]-->\n\n{}\n",
        markdown::action_block(EDN).unwrap()
    )
}

#[test]
fn storing_takes_the_action_out_of_the_text_and_keeps_its_content() {
    let before = markdown::read_doc(&text());
    let (stored, info) = bundle::store(&text(), INFO).unwrap();
    assert_eq!(
        stored,
        "# Trip\n\n<!--[kept geo/place {:q \"Cork\"}]-->x<!--[kept/end]-->\n"
    );
    // The same EDN, so the same grant.
    let after = markdown::read_doc_with(&stored, Some(&info));
    assert_eq!(after.actions, before.actions);
    assert_eq!(after.places, before.places);
    assert!(after.problems.is_empty(), "{:?}", after.problems);
    // Another app's key is as it was, and ours is where the specification says.
    let json: serde_json::Value = serde_json::from_str(&info).unwrap();
    assert_eq!(json["com.example.other"]["x"], 1);
    assert_eq!(json["sh.workspace.client"]["actions"]["geo/place"], EDN);
    // Again changes nothing.
    assert_eq!(bundle::store(&stored, &info).unwrap(), (stored, info));
}

#[test]
fn a_plain_file_gets_its_actions_back() {
    let (stored, info) = bundle::store(&text(), INFO).unwrap();
    let (plain, rest) = bundle::inline(&stored, &info).unwrap();
    assert_eq!(plain, text());
    assert!(!rest.contains("sh.workspace.client"));
}

#[test]
fn an_action_typed_into_the_text_is_newer_than_the_stored_one() {
    let (_, info) = bundle::store(&text(), INFO).unwrap();
    let newer = text().replace(":on :open", ":on :tap");
    assert!(markdown::read_doc_with(&newer, Some(&info)).actions[0]
        .edn
        .contains(":on :tap"));
    let (_, info) = bundle::store(&newer, &info).unwrap();
    assert!(info.contains(":on :tap"));
}

#[test]
fn one_that_cant_be_read_stays_where_it_can_be_put_right() {
    let broken = "<!--action\n{:id\n-->\n";
    assert_eq!(bundle::store(broken, INFO).unwrap().0, broken);
}
