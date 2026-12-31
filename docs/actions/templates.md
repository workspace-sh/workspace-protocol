# Templates

How a kept value is shown in Markdown. Decided 29 Nov 2026.

An action says where data comes from. A template says how it looks. A
template is an EDN form in `:as`, and its result is
[Hiccup](https://github.com/weavejester/hiccup), the common way to write
markup as EDN: `[:tag {attributes} children…]`.

```markdown
There are <!--[kept trip/people :as [:strong value]]-->**42**<!--[kept/end]--> people coming.
```

## Where a template is

1. The marker's `:as`, for that place.
2. Otherwise the action's `:as`.
3. Otherwise the value, as text.

An action's `:as` may be a map of named looks, and a marker picks one:

```clojure
{:id :geo/place … :as {:default [:span lat ", " lon]
                       :link    [:a {:href map} name]}}
```

```markdown
We meet in <!--[kept geo/place {:q "Kyoto"} :as :link]-->[Kyoto](https://example.org)<!--[kept/end]-->.
```

Every reader gives the same result wherever the template is, so where it is
kept is only about tidiness. A writer puts a short template used once in the
marker, and a long or shared one in the action. It never moves one a person
wrote.

## What's in scope

- `value` is what the action kept. When that's a map, each of its names is
  also in scope.
- The language is the actions' own ([Reference](./reference.md#the-language)),
  with `(for [item items] …)`.
- There is no `env`: a template can't fetch, read, ask or draw a random number. It has a fixed
  amount of work and memory.

## Tags

Every formatting option of GitHub Flavoured Markdown. Text is only ever
text: nothing in the data becomes formatting. `nil` and `false` show nothing,
and a list of children is opened up.

| Markdown | Template |
| --- | --- |
| Heading | `[:h1 x]` … `[:h6 x]` |
| Paragraph, line break | `[:p x]`, `[:br]` |
| Bold, italic, struck through | `[:strong x]`, `[:em x]`, `[:del x]` |
| Subscript, superscript, underline | `[:sub x]`, `[:sup x]`, `[:ins x]` |
| Code, code block or diagram | `[:code x]`, `[:pre {:lang "js"} x]` |
| Link, image | `[:a {:href to} x]`, `[:img {:src file :alt "…"}]` |
| Quote, alert | `[:blockquote x]`, `[:blockquote {:alert :note} x]` |
| Lists | `[:ul …]`, `[:ol {:start 3} …]`, `[:li x [:ul …]]` |
| Tick box | `[:li {:checked true} x]` |
| Table | `[:table [:tr [:th {:align :right} x]] [:tr [:td y]]]` |
| Collapsed section | `[:details {:open true} [:summary x] y]` |
| Divider | `[:hr]` |
| Parts together | `[:span …]` in a line, `[:div …]` for blocks |

A child of a list that isn't `:li` is an item. `:math`, `:footnote` and
`:embed` are reserved: today they fail the run.

A link or image may point at `http`, `https`, `mailto` or a relative path.
Emphasis is written with Markdown's marks where Markdown reads them, and as
HTML's tags where it doesn't (`a<strong>(b)</strong>c`).

## Parts that can be tapped

Any element may have an `:id`. A tap on it runs the action with that id as `:part` in `ctx` ([Interactive documents](./interactive.md)).

```clojure
[:table (for [row rows]
          [:tr (for [square row]
                 [:td {:id (:id square) :width 32 :align :center} (:face square)])])]
```

- An id is 1 to 64 letters, digits, `-`, `_`, `.` or `:`, and is used once in
  a value. Another use of it fails the run.
- **The innermost wins:** a tap on an element inside another is told the inner
  one's id.
- **A link inside a value is still a link,** and isn't a part.
- **`:aria-label` says what a part is called** to a screen reader, where its
  text doesn't ([Reference](./reference.md#what-a-part-is-called)).
- **Written as HTML's own `id`,** on the element where HTML has it. A
  `:table` whose cells have an `:id`, `:width`, `:height`, `:valign`,
  `:colspan` or `:rowspan` is written as an HTML table, since a Markdown one
  can't hold them.
- **A table like that has at most 2,500 places,** counting every one its cells
  cover, and a cell covers at most 50 rows or columns. Past it, the run fails.
- `:div` may have `:align` and `:width`.
- `style`, `class` and anything that runs a script are never written or read.

`[:clock {:from "2026-12-30T18:00:00Z"}]` shows the time since then, counting.
It's for a value that's shown, not kept: in a kept one it fails the run.

## Where it goes

What follows the value in its paragraph decides.

| The place | A list or another block |
| --- | --- |
| On its own lines | Written there, between markers on lines of their own |
| Ends its paragraph | Below it, with the marker left in the text |
| Ends a list item | Below it, indented |
| Text follows it, a heading, a table row, a quote | A list is joined by `, `. Any other block fails the run, and the value stays as it was |

```markdown
Packing list: <!--[kept trip/packing :as [:ul value]]-->

- Passport
- Charger

<!--[kept/end]-->
```

## A column, or a cell

One marker under a table fills a column of it. The action runs once for each
row and is given the row, without the cell it fills, as its inputs.

```markdown
| City   | Guests |
|--------|--------|
| Dublin | 42     |

<!--[kept trip/guests :column "Guests"]-->
```

`:row "Total"` fills one cell: in the row whose first cell says that. The
cells hold nothing but their text. The whole cell is the action's. A column
that's renamed, or a row that's gone, stops with the value left as text.

## What later versions can add

1. **Settings.** A marker is an EDN vector: `kept`, an id, inputs, then
   settings. A setting this version doesn't know is kept as it's written.
2. **Tags.** A tag this version doesn't know fails that run, and the last
   value stays. It is never shown as something else.
3. **An action's keys.** Ones it doesn't know are ignored and kept.
4. **Kinds of marker.** A comment that isn't `[kept …]`, `[kept/end …]` or
   `action` isn't a marker, so a new word can be one.

These are tested (`crates/actions/tests/template.rs`).

## Known limits

- GitHub reads `$x$`, `:+1:` and `@name` in text as math, emoji and a
  mention, and has no escape for them.
- comrak 0.40 reads an escaped `[ ]` at the start of a list item as a tick box.

Up: [Workspace actions](./README.md) · [All docs](../README.md)
