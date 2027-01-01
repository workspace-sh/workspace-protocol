# Where an action lives in a file

Placement in Markdown (and TextBundle and TextPack), JSON Canvas and
`.table`. Decided 25 Nov 2026; [Reference](./reference.md) lists every name.

The idea is Internet Explorer's conditional comments: put the action
where other readers already skip, and the result where they already
read. Every reader sees the result; only Workspace sees the action.

## Markdown, TextBundle and TextPack

```markdown
Dublin: <!--[kept geo/place {:q "Dublin"} :at #inst "2026-11-25T09:00:00Z"]-->53.3498, -6.2603<!--[kept/end]-->
Galway: <!--[kept geo/place {:q "Galway"} :at #inst "2026-11-25T09:00:00Z"]-->53.2707, -9.0568<!--[kept/end]-->
```

The action itself is in a file beside the document
([Where the actions are](#where-the-actions-are)), here
`actions/geo/place.edn`:

```clojure
{:id :geo/place :on :open :fresh {:days 1}
 :needs {:fetch ["nominatim.openstreetmap.org"]}
 :fn (fn [{:keys [q]} env ctx] …)}
```

- **A marker is EDN.** Take `<!--` and `-->` off and what's left is a
  vector: `kept`, the action's id, its inputs if it has any, then settings.
  `:as`, `:column` and `:row` are [Templates](./templates.md). `:at` and
  `:check` are the engine's own.
- **The kept value is wrapped,** between `<!--[kept …]-->` and
  `<!--[kept/end]-->`, so an action replaces exactly that text and nothing
  else.
- **The opening marker carries the action, its inputs and when it
  ran.** One action defined once serves every place that uses it, each
  with its own inputs: here, a `q` for each city.
- **Escaping:** an HTML comment can't contain `<!--`, `-->` or `--!>`. In
  an action typed into the text as an `<!--action … -->` comment, a writer writes every `<` and `>` inside a string as
  `\u003c` and `\u003e`, which EDN reads back as the same characters,
  and a symbol containing `-->` is refused. The EDN can then never end
  the comment.
- **A marker without a time** is a place that hasn't run yet, as a
  person writes one: `<!--[kept geo/place {:q "Cork"}]-->…<!--[kept/end]-->`.
- **In a table row,** a `|` in a marker's inputs is written `\u007c`.
- **In an HTML block** (a `<summary>`, a `<div>`), where Markdown isn't
  read, a value is written as HTML: `<strong>42</strong>`, `&lt;`, and a
  line break as `<br>`. A template that needs lines of its own can't go
  there.
- **Code is never read.** A marker or an action inside a fenced or indented
  block, or an inline code span, is text about actions, so a document can explain
  them without running anything.
- **A value that starts its line has no opening marker** (decided
  29 Nov 2026). Markdown reads a line that begins with a comment as HTML,
  so its formatting, or the list, title or table it belongs to, would be
  lost. The closing marker names the action instead, and the value is
  everything from the start of the line's text (after a bullet, a quote's
  `>`, a tick box, a heading's `#` or a row's `|`):

  ```markdown
  - 42<!--[kept/end trip/people :at #inst "2026-11-29T09:00:00Z" :check kvtqmx]--> **people** came
  ```

- **`:check`** is six letters made from a line-start value's words. Text
  typed in front of the value would otherwise be taken as part of it and
  replaced. When the words no longer match, the value isn't run or replaced
  until a person reconnects it (`reconnect`, which counts the line's text
  as the value and drops the time). A change of formatting or wrapping isn't an
  edit. It catches accidents and isn't a security check. A value between
  two markers needs none: what's between them is the action's.
- **An empty line-start value** is written `—`, which is also how a person
  writes one that hasn't run: `- —<!--[kept/end trip/people]--> came`.
- **A pair at the start of a line** (another editor may wrap one there) is
  still read, and is written as a line-start value by its next run.
- **A kept value is text,** unless it has a [template](./templates.md):
  a string as itself, a list of numbers or strings joined by `, `.
  Markdown's punctuation is escaped where it would mean something. A line
  break is a hard break, and a space in a heading or a table row.
- **A shown value (`{:show …}`) is never written to the file,** even where
  a person types in the page it's drawn on. The app holds the document as
  it's saved, draws values over a copy (`apply` with `shown`), and turns an
  edit of the copy back into an edit of the document (`unshown`): each
  drawn place goes back to what the document has there, and the rest is as
  it was typed. Deleting or copying a place whole is an edit like any
  other. Typing inside a shown value changes nothing. An edit that leaves
  only a scrap of one is refused, and the document is drawn again.

### Where the actions are

Decided 27 Dec 2026. A Markdown document's actions are not in its text.
Each is a file of its own in the document's assets folder, the one its
pictures are already in. Only the markers are in the text.

```
Trip.md                      Trip.textbundle/
Trip.assets/                 ├── info.json
├── photo.jpg                ├── text.md
└── actions/                 └── assets/
    ├── geo/                     ├── photo.jpg
    │   └── place.edn            └── actions/
    └── trip/                        ├── geo/
        └── total.edn                │   └── place.edn
                                     └── trip/
                                         └── total.edn
```

A TextPack is the TextBundle, zipped.

- **A file is one action,** named for its id: `:geo/place` is
  `actions/geo/place.edn`. Its text is exactly what a device allows by
  its hash. An id's parts are lower case letters, digits, `-`, `_` and `.`.
- **An action written in the text** (typed, or pasted) still works, and
  is used over the file of the same id. A writer moves it into its file.
- **The folder goes with the document.** An app that renames or moves the
  document renames or moves the folder, and points its picture links at
  it. A Markdown file copied without its folder keeps its values, which
  stop updating.
- **Between the forms,** the folder is renamed: `Trip.assets/` and a
  bundle's `assets/` hold the same things.
- **Not promised by others:** the [TextBundle
  specification](https://textbundle.org/spec/) has other apps keep what
  is in `info.json`, and says nothing of files in `assets/` the text
  doesn't link to.

## `.table`

```json
"fields": [{ "name": "cover", "type": "string", "x-action": "books/cover" }],
"x-actions": { "books/cover": "{:id :books/cover :on [:edit \"isbn\"] :fresh {:days 30} …}" }
```

A row keeps the value as an ordinary cell, and what made it beside it:

```json
{ "id": "r1", "isbn": "9780441013593", "cover": "https://covers.openlibrary.org/b/isbn/9780441013593-M.jpg",
  "x-kept": { "cover": { "action": "books/cover", "at": "2026-11-25T09:00Z", "from": { "isbn": "9780441013593" } } } }
```

The value and where it came from change in one edit, so undo and sync
never part them. Another reader, or a CSV export, sees an ordinary
`cover` column.

- **An action's inputs are its row,** as a map from field name to value,
  without the cell it fills.
- **`from` records the cell an `[:edit …]` trigger watches,** as it was
  when the value was made. When the row's cell no longer matches it, the
  value is out of date and the action runs the next time the table
  opens. An edit made in any app, Workspace or not, is caught this way.
  A row whose watched cell is empty doesn't run.
- **Writing a value changes that row's line and nothing else:** the
  other rows, and the row's own key order and spacing, stay byte for
  byte as they were.

Still to place: a button (an action on the selected rows) and a view's
action (many rows as one undo step).

## JSON Canvas

```json
{ "nodes": [
    { "id": "total", "type": "text", "text": "Total: £19,263",
      "x-action": "canvas/total",
      "x-kept": { "action": "canvas/total", "at": "2026-11-25T09:00:00Z", "check": "inwkuy" } } ],
  "x-actions": { "canvas/total": "{:id :canvas/total :on [:change \"household-budget.table\"] …}" } }
```

The kept value is a text node's own `text`, which every canvas app
shows. The canvas holds its actions by id in `"x-actions"`, as a
`.table` does, and a node names the one that fills it with `"x-action"`
(or holds the action's EDN there itself). `"x-kept"` records the run:
the action, when it ran, a check of the text, and its inputs as `"from"`
when it takes any. Only a text node can keep a value. Writing one changes that node's
`text` and `x-kept` and no other byte, so the file stays laid out as
the app that made it left it. Other canvas apps ignore unknown
properties.

- **`"check"`** is six letters made from the whole of the node's text. When
  they no longer match, a person changed the text and it's theirs: the action
  leaves it until they connect it again (`reconnect`, as for a line-start
  value in Markdown). All of the text is the value, so bold is an edit too.
  How its lines end, and space around it, aren't. Moving, resizing or
  colouring the node isn't an edit of its text.
- **Without one,** only a node whose text is empty or `—` is filled, as in
  Markdown: there's no telling whether other text was typed there.
- **A node that's duplicated** is a place of its own, kept or changed by itself.
- **The text is Markdown,** so a value is written as one is there: escaped,
  or by its action's [template](./templates.md), with lists, tables and the
  rest when it asks for them. An empty value is a `—`.

Still to place: what an edge carries (`"x-carries"`), a small dataflow
between nodes.

## A workspace

A workspace's own actions are kept beside its policy and synced through
its log; what they make are ordinary files. How they are stored, and
who may add one, is still to design.

## Plain text

None. A `.txt` file has no comment to hide an action in.

Up: [Workspace actions](./README.md) · [All docs](../README.md)
