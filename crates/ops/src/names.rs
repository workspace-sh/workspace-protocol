//! Paths, document kinds and revisions, as every app reads them.

/// A short, stable name for a version of a document's text: FNV-1a, 64-bit,
/// over its UTF-8, as 16 hex digits. Only compared for equality, to see
/// whether an edit was made to the text that's there now.
pub fn version_of(text: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.bytes() {
        h ^= u64::from(byte);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{h:016x}")
}

/// Whether `path` names something inside a workspace's folder: relative,
/// `/` separated and made only of real names, so joining it to the folder
/// can only land inside it. No leading `/`, no drive letter, no empty, `.`
/// or `..` part, no backslash and no NUL.
pub fn is_contained_path(path: &str) -> bool {
    if path.is_empty() || path.starts_with('/') || path.contains('\\') || path.contains('\0') {
        return false;
    }
    let mut parts = path.split('/');
    let first = parts.clone().next().unwrap_or("");
    let drive = first.len() == 2
        && first.as_bytes()[0].is_ascii_alphabetic()
        && first.as_bytes()[1] == b':';
    !drive && parts.all(|part| !part.is_empty() && part != "." && part != "..")
}

/// Whether `name` ends with `.ext`, whatever its case.
fn has_extension(name: &str, ext: &str) -> bool {
    let (name, ext) = (name.as_bytes(), ext.as_bytes());
    name.len() > ext.len()
        && name[name.len() - ext.len() - 1] == b'.'
        && name[name.len() - ext.len()..].eq_ignore_ascii_case(ext)
}

/// Whether a folder of this name is one document rather than a folder: a
/// TextBundle, a `.table`.
pub fn is_package_name(name: &str) -> bool {
    let name = name.strip_suffix('/').unwrap_or(name);
    has_extension(name, "textbundle") || has_extension(name, "table")
}

/// The document a file belongs to: a file inside a package is part of the
/// package (`Notes/Welcome.textbundle/text.md` is `Notes/Welcome.textbundle`);
/// any other file is a document of its own.
pub fn document_path_of(path: &str) -> &str {
    let mut end = 0;
    for part in path.split('/') {
        end += part.len();
        if is_package_name(part) {
            return &path[..end];
        }
        end += 1;
    }
    path
}

/// The kinds of document an operation reads and writes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Markdown,
    Plaintext,
    Canvas,
    Table,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Markdown => "markdown",
            Kind::Plaintext => "plaintext",
            Kind::Canvas => "canvas",
            Kind::Table => "table",
        }
    }

    /// Whether it's read and edited as text.
    pub fn is_prose(self) -> bool {
        matches!(self, Kind::Markdown | Kind::Plaintext)
    }
}

/// What a document is, by its name; `None` for anything Workspace doesn't read.
pub fn kind_of(path: &str) -> Option<Kind> {
    let path = path.strip_suffix('/').unwrap_or(path);
    const MARKDOWN: [&str; 7] = [
        "md",
        "markdown",
        "mdown",
        "mkdn",
        "mkd",
        "mdwn",
        "textbundle",
    ];
    if MARKDOWN.iter().any(|ext| has_extension(path, ext)) {
        Some(Kind::Markdown)
    } else if has_extension(path, "canvas") {
        Some(Kind::Canvas)
    } else if has_extension(path, "txt") {
        Some(Kind::Plaintext)
    } else if has_extension(path, "table") {
        Some(Kind::Table)
    } else {
        None
    }
}

/// Whether `path` names a TextBundle.
pub fn is_text_bundle(path: &str) -> bool {
    has_extension(path.strip_suffix('/').unwrap_or(path), "textbundle")
}

/// A path as an operation was given it, checked: inside the workspace, and
/// with no hidden part, so never `.workspace/`. Trailing slashes are dropped.
pub fn path_in(path: &str) -> Option<&str> {
    let trimmed = path.trim_end_matches('/');
    (is_contained_path(trimmed) && !trimmed.split('/').any(|part| part.starts_with('.')))
        .then_some(trimmed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_match_the_apps() {
        // As `versionOf` in the apps' core gives them.
        assert_eq!(version_of(""), "cbf29ce484222325");
        assert_eq!(
            version_of("# Plan\n\nShip the tools.\n"),
            "4741f5a3a6815373"
        );
        assert_eq!(version_of("héllo ✓"), "cab09e47690f70e7");
    }

    #[test]
    fn contained_paths() {
        for ok in ["a.md", "Notes/Plan.md", "a b/c.d/e"] {
            assert!(is_contained_path(ok), "{ok}");
        }
        for no in [
            "",
            "/etc/passwd",
            "../x",
            "a/../b",
            "a//b",
            "a/./b",
            "a\\b",
            "C:/x",
            "a\0b",
        ] {
            assert!(!is_contained_path(no), "{no:?}");
        }
        assert_eq!(path_in("Notes/"), Some("Notes"));
        assert_eq!(path_in(".workspace/manifest.json"), None);
        assert_eq!(path_in("Notes/.hidden/x.md"), None);
    }

    #[test]
    fn documents_and_kinds() {
        assert_eq!(
            document_path_of("Notes/Welcome.textbundle/text.md"),
            "Notes/Welcome.textbundle"
        );
        assert_eq!(
            document_path_of("Projects.TABLE/rows/a.edn"),
            "Projects.TABLE"
        );
        assert_eq!(document_path_of("Notes/Plan.md"), "Notes/Plan.md");
        assert_eq!(kind_of("README.Markdown"), Some(Kind::Markdown));
        assert_eq!(kind_of("Draft.textbundle"), Some(Kind::Markdown));
        assert_eq!(kind_of("Board.canvas"), Some(Kind::Canvas));
        assert_eq!(kind_of("a.txt"), Some(Kind::Plaintext));
        assert_eq!(kind_of("Projects.table/"), Some(Kind::Table));
        assert_eq!(kind_of("photo.png"), None);
        assert_eq!(kind_of("md"), None);
    }
}
