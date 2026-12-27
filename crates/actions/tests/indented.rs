//! An action or a marker in an indented code block is an example, not one.

use workspace_actions::markdown::read_doc;

const ACTION: &str =
    "<!--action\n{:id :tea/brew :on :open :fn (fn [r env ctx] {:keep \"three\"})}\n-->";

/// How many actions `text` defines, with `ACTION` set where `{}` is, each of its
/// lines `indent` further in.
fn actions(text: &str, indent: &str) -> usize {
    let block = ACTION.replace('\n', &format!("\n{indent}"));
    read_doc(&text.replace("{}", &format!("{indent}{block}")))
        .actions
        .len()
}

#[test]
fn an_indented_example_is_not_an_action() {
    assert_eq!(actions("Write this:\n\n{}\n", ""), 1);
    assert_eq!(actions("Write this:\n\n{}\n", "    "), 0);
    assert_eq!(actions("{}\n", "    "), 0);
    assert_eq!(actions("# Heading\n{}\n", "    "), 0);
    assert_eq!(actions("Write this:\n\n{}\n", "\t"), 0);
    assert_eq!(actions("- Write this:\n\n{}\n", "      "), 0);
}

#[test]
fn an_action_held_further_in_is_still_one() {
    // A list item's own text, however deep the list.
    assert_eq!(actions("1. Brew\n\n{}\n", "    "), 1);
    assert_eq!(actions("- Tea\n  - Brew\n\n{}\n", "    "), 1);
    assert_eq!(actions("- Brew\n\n  More.\n\n{}\n", "    "), 1);
    // A paragraph's next line.
    assert_eq!(actions("Brew it:\n{}\n", "    "), 1);
    // Three spaces is not code.
    assert_eq!(actions("Brew it:\n\n{}\n", "   "), 1);
}

#[test]
fn a_marker_in_an_indented_example_is_not_read() {
    let marker = "<!--[kept tea/brew]-->three<!--[kept/end]-->";
    assert_eq!(
        read_doc(&format!("Write this:\n\n    {marker}\n"))
            .places
            .len(),
        0
    );
    assert_eq!(
        read_doc(&format!("> Write this:\n>\n>     {marker}\n"))
            .places
            .len(),
        0
    );
    assert_eq!(read_doc(&format!("- Tea:\n\n  {marker}\n")).places.len(), 1);
}
