/**
 * The icons a choice may name (docs/actions/reference.md, "What a choice
 * looks like"). The list belongs to the format and is closed: a name that
 * isn't here is no icon. It names things, never one platform's symbols, and
 * each app draws every one of them in its own.
 *
 * The one list there is. The engine reads this file as it's built
 * (crates/actions/src/choices.rs), so it holds nothing but the names, each in
 * double quotes. Adding one breaks nothing; renaming or taking one away does.
 */
export const CHOICE_ICONS = [
    // People and places
    "person", "people", "home", "building", "place", "flag", "globe",
    // Time
    "calendar", "clock", "sun", "moon",
    // Things
    "book", "file", "folder", "link", "mail", "phone", "camera", "image", "music", "key", "lock", "tag", "gift", "money", "cart", "tool", "bell",
    // Getting about
    "walk", "bike", "car", "bus", "train", "plane", "boat",
    // Food and nature
    "food", "drink", "leaf", "animal", "cloud", "rain",
    // Marks
    "star", "heart", "check", "close", "question", "warning", "info",
] as const;

/** One of them. */
export type ChoiceIcon = (typeof CHOICE_ICONS)[number];
