# Reference

Every name an action uses, and where each file format keeps it. The
names are the same in every format; only the place that holds them
differs. Decided 25 Nov 2026 unless marked **proposed**.

## Markers

| Name | What it holds |
| --- | --- |
| `action` | An action's definition, in EDN |
| `kept` | A kept value: the action that made it, its inputs, and when it ran. At the start of a line, also a `:check` of its words |

## An action's keys

| Key | What it says | Example |
| --- | --- | --- |
| `:id` | Its name: a keyword, unique where it's defined | `:geo/place` |
| `:on` | When it runs (see [Triggers](#triggers)): one trigger, or a set of them | `:open`, `#{:open :tap}` |
| `:fresh` | How long a kept value is good for, in `:seconds`, `:minutes`, `:hours`, `:days`, `:weeks`, `:months` or `:years` | `{:minutes 2}` |
| `:as` | How its values are shown ([Templates](./templates.md)) | `[:strong value]` |
| `:needs` | What it may ask for (see [Requests](#requests)) | `{:fetch ["nominatim.openstreetmap.org"]}` |
| `:commands` | What a person can do to one of its values, in order; a tap runs the first ([Commands](#commands)) | `[[:reveal "Reveal"] [:flag "Flag"]]` |
| `:title` | What heads those commands, in the document's own words ([Commands](#commands)) | `"Daily word"` |
| `:fn` | The function: `(fn [request env ctx] …)` | |

A key this version doesn't know is kept and ignored, so a later version
can add one.

## A run's `ctx`

What the third argument holds. The app supplies what it knows (its
locale, the member, the device, its timeout) and the engine adds the
rest.

| Key | What it holds |
| --- | --- |
| `:trigger` | What ran it: `:open`, `:tap`, `[:command :flag]`, `:clock`, `[:edit "isbn"]` or `[:change "budget.table"]` |
| `:action` | The action's id, as a keyword |
| `:place` | Which kept value this run is for: `"m:0"` (a document's first marker), `"n:<node id>"`, `"r:<row id>:<field>"` |
| `:last`, `:last-at` | The value kept now, as text in Markdown, and when it was kept, if it has run before |
| `:places` | Not built yet. Every other place in this document that names this action, each as `{:place "m:3" :request {…} :last "…" :last-at "…"}`. A run may write these too ([Results](#results)). A line-start value whose words no longer match its `:check` isn't listed |
| `:part` | Which part of the value was tapped: the `:id` its template gave that element, as text. Absent when the value has no parts, or the tap was on none of them |
| `:state` | What this action last put aside on this device for this value ([Results](#results)). Absent before the first time. Two markers with the same action and inputs share it |
| `:slot` | The moment a clock run is for |
| `:member`, `:device` | Who is running it: `{:id … :name …}` and the device. Only with `:needs {:who true}`, granted; otherwise absent, from the run's record too. Decided 27 Dec 2026 |
| `:locale` and others | Whatever the app supplied |

## Triggers

**In a document**, triggered by the document:

| Trigger | When |
| --- | --- |
| `:open` | Once each time the document opens |
| `:tap` | When someone taps its mark |
| `[:command :flag]` | When someone picks that command on one of its values ([Commands](#commands)) |
| `[:edit "isbn"]` | When that field (or that text) changes |
| `[:change "budget.table"]` | When that file changes |

**On a clock.** These follow what serverless platforms already use:
AWS EventBridge Scheduler's `at()` and `cron()` with a time-zone field,
and the five-field cron of Cloudflare Workers, Google Cloud Scheduler
and Vercel.

| Trigger | When |
| --- | --- |
| `[:at "2026-11-26T09:00:00+01:00[Europe/Madrid]"]` | Once, at that moment. RFC 9557, the form JavaScript's Temporal uses: a time, its offset, and the named zone |
| `[:cron {:minute 0 :hour 9 :weekday [:mon :tue :wed :thu :fri]}]` | On a schedule, in UTC |
| `[:cron {…} :tz "Europe/Madrid"]` | On a schedule, in a named IANA zone, so it follows that zone's daylight saving |
| `[:cron {…} :tz :local]` | On a schedule, in each member's own zone, run for each of them |
| `[:cron "0 9 * * 1-5"]` | A plain five-field cron string, read as the same map |

The cron map names cron's fields, so it converts to and from a cron
string exactly:

| Key | Values | Left out |
| --- | --- | --- |
| `:millisecond` | 0–999 | 0 |
| `:second` | 0–59 | 0 |
| `:minute` | 0–59 | `*` |
| `:hour` | 0–23 | `*` |
| `:day` | 1–31, the day of the month | `*` |
| `:month` | 1–12, or `:jan` … `:dec` | `*` |
| `:weekday` | `:mon` … `:sun`, or 0–6 with Sunday as 0 | `*` |

A value is a number, a list of them (`[:mon :fri]`), or cron's own text
for a step or range (`"*/15"`, `"9-17"`). Seconds and milliseconds go
beyond cron and default to 0, so a map without them runs when cron
would. When the clocks change, a time that's skipped moves forward by
the length of the gap (02:30 on a night that jumps from 02:00 to 03:00
runs at 03:30), and a time that happens twice runs once, at its first.
This is what iCalendar does (RFC 5545).

**Proposed:** a trigger on new data from a source (prices, a feed), so
an action runs when the source changes rather than polling a fast clock.

## Requests

An action only asks. Everything outside its own computation is a
request the app performs, if the action declares it in `:needs` and the
device grants it.

| Request | Does | Needs |
| --- | --- | --- |
| `(env/fetch url query)` | HTTP GET, with query parameters as a map | The host, in `:fetch` |
| `(env/fetch url query {:method :post :body … :headers {…}})` | Send: POST, PUT, PATCH or DELETE (and HEAD, which only reads) | The method and host, in `:fetch`: `[:post "api.example.org"]` |
| `(env/read path)` | Read another file in the workspace, by relative path | The path, in `:read` |
| `(env/write path content)` | Make or change a file, as an ordinary undoable edit | The path, in `:write`: **proposed** |
| `(env/now)` | The time | Nothing |
| `(env/format kind value)` | Format a value: `:currency`, `:number` or `:date` | Nothing |
| `(env/locate)` | Where this device is | `:locate true` |
| `(env/ask question)`, `(env/ask question choices)` | Ask the person to confirm or choose, only in a run a tap started ([Asking](#asking)) | `:ask true` |
| `(env/conn name)` | Use a named connection; the app adds the credential | The connection, in `:conn`: **later** |

Two needs aren't requests. `:who true` puts `:member` and `:device` in
`ctx`. `:add ["scores.table"]` lets a result add a row to that table
([Adding a row](#adding-a-row)).

A request comes back as a value, or fails as one: `:offline`,
`:timeout`, `:denied` or `:error`. A failed run keeps the last kept
value, marked stale.

A fetch's answer is the response read as JSON, or its text when it isn't
JSON. A response outside 200–299 fails as `:error`. A query's names are
sent in sorted order, so every device asks for the same address.
[Fetching](./http.md) says exactly what goes on the wire, and the rules
every device holds a fetch to.

What `env/read` gives, by format:

| File | Gives |
| --- | --- |
| Markdown, plain text | Its text |
| JSON Canvas, JSON | Its JSON, as EDN maps |
| `.table` | `{:fields […] :rows […]}` for its first table, and every table by name under `:tables` |

A row is a map from field name to value. In every map made from JSON, a
name that's a valid keyword is a keyword (`(:amount row)`), and any
other name stays a string (`(get row "unit price")`).

## Commands

What a person can do to a value, named by the action and offered by each
app in its own way: a press and hold on a phone. The format names no
gestures, and there's no trigger for pressing down or letting go. Decided
30 Dec 2026. Decided 27 Dec 2026: a document's commands have no icons and
sit apart from the app's own items, so none can look built in.

```clojure
{:id :field/square :on :tap
 :commands [[:reveal "Reveal"] [:flag "Flag"]]
 :fn (fn [{:keys [mine]} env ctx]
       (if (= (:trigger ctx) [:command :flag])
         {:keep "⚑"}
         {:keep (if mine "✹" "·")}))}
```

- **A tap runs the first command,** and its run is told
  `[:command :reveal]`. An action without `:commands` runs on a tap as
  before, told `:tap`.
- **The others are in the value's own menu:** where the app already puts
  a kept value's menu (a touch and hold, a secondary click), and as
  accessibility actions.
- **They're shown as the document's, never the app's:** in a section of
  their own, as plain text, at most 6 to an action and 40 characters
  each. An app may shorten or leave out more.
- **`:title` heads that section,** as one line of plain text, cut at 40
  characters. Without one the section has no heading. An action's `:id`
  is never shown there: it's a name for the format, not for a person.
- **They're part of the action,** so of its hash: changing one asks for
  the grant again.

## What a part is called

A part of a value is an element with an `:id`, and a screen reader says
its text. Where that doesn't say enough, `:aria-label` is said instead:
"⬜" is a white square to a screen reader, and what matters is that
nobody has opened it.

```clojure
[:td {:id (:id square) :aria-label (when-not (:open square) "Hidden")} (:face square)]
```

- **It's spoken, never drawn,** as one line of plain text, cut at 80
  characters.
- **It says what a part is called, not what it is.** A part is a button
  to a screen reader whatever it's called, and there's no attribute that
  makes it anything else.
- **Not where it is:** the app says a table cell's row and column itself.
- **`nil` is no name,** and the text is said.
- **Only a part has one:** on an element without an `:id` it's an error.
  A picture's words are its `:alt`.

In Markdown it's HTML's own `aria-label`, on the element that holds the
`id`.

## Asking

`env/ask` puts a question on screen, in the app's own way, for a choice
that's only known during the run. One known beforehand is a command.
Decided 21 Dec 2026. Asking is built on iOS, macOS and Linux. The web runs
no actions, so it asks nothing. The limit to a tap or a command isn't built
yet.

- **Only a person may start a run that asks:** a tap or a command. A run
  that opening the document, a clock, an edit or a change started is
  refused (`:denied`). A device with no screen refuses every ask.
- **It's put where the value is,** in a popover that points at it, under
  the document's own words, so it can't pass as the app's own. Its choices
  are its buttons, and there's never a field to type in.
- **With no choices it's a confirmation,** answered `true`. **With
  choices,** the answer is the one the person took, exactly as the action
  wrote it.
- **Dismissing it** fails the request as `:cancelled`: the run ends, and
  the kept value stays as it was.
- **One question at a time** in a document. Waiting for an answer doesn't
  count towards the run's timeout. Closing the document dismisses it.
- The question and its answer go into the run's record, so the run can be
  replayed like any other.

### What a choice looks like

A choice is a word or a number, or a map. Only `:value` is needed. Decided
2 Jan 2027.

```clojure
(env/ask "Which colour, or where?"
  [{:value "sunset" :label "Sunset" :color "#ff8800"}
   {:value "leaf" :label "Leaf" :color :green :icon "leaf"}
   {:value "office" :label "The office" :icon "building"}
   {:value "lake" :label "By the lake" :image "pictures/lake.jpg"}
   "Somewhere else"])
```

| Key | Is | When it's wrong or unknown |
| --- | --- | --- |
| `:value` | The answer the action is given: any value. Needed | The run fails, and says which choice |
| `:label` | What it's called, as one line of plain text, cut at 60 characters. All that's read out. Left out, the value as text | The value as text. The run fails when that says nothing either |
| `:color` | One of `gray`, `brown`, `red`, `orange`, `yellow`, `lime`, `green`, `mint`, `teal`, `cyan`, `blue`, `indigo`, `purple` and `pink`, as a word or a keyword, or `"#rgb"` or `"#rrggbb"` | Gray |
| `:icon` | An emoji, or a name from the list below, as a word or a keyword | No icon |
| `:image` | A picture in the workspace, by its path from the document | No picture |

- **One thing is shown:** the picture, or else the icon, or else a dot of
  the colour. An icon with a colour is drawn in it.
- **At most 50 choices.** With more, the run fails.
- **A choice that can't be used is named by its place** in the list, from
  1: `choice 3 has no :value, the answer it gives`.
- **A word alone** may still be shown with what it says: the name of a
  colour, among others that are, or an emoji at its front.
- **The words are `.table`'s,** where a field's choices have the same
  `value`, `label`, `color`, `icon` and `image`. A hex is allowed here and
  not there, where the colour is behind words that have to stay readable.

**The names an icon may have** belong to the format. They name things,
never one platform's symbols, and each app draws every one in its own. The
list is closed, and kept in one file that the engine and the apps both read
([`icons.ts`](../../packages/actions/src/icons.ts)). Adding a name breaks
nothing. Renaming one does.

| | |
| --- | --- |
| People and places | `person` `people` `home` `building` `place` `flag` `globe` |
| Time | `calendar` `clock` `sun` `moon` |
| Things | `book` `file` `folder` `link` `mail` `phone` `camera` `image` `music` `key` `lock` `tag` `gift` `money` `cart` `tool` `bell` |
| Getting about | `walk` `bike` `car` `bus` `train` `plane` `boat` |
| Food and nature | `food` `drink` `leaf` `animal` `cloud` `rain` |
| Marks | `star` `heart` `check` `close` `question` `warning` `info` |

Commands still have no icons, so that none can look built in
([Commands](#commands)).

**A picture is a file in the workspace.** Its path can't leave the
workspace or name anything hidden, and is never a web address: opening a
question would tell that website someone had. It's read as a value's
`[:img {:src …}]` is, and within the same limits
([Running](./running.md#totals)). The action only names it and never sees
it, so it needs no `:read`.

**The value it fills in** has the same look beside it, where the action's
choices are written in it. The document keeps only the answer. `describe`
gives an app those choices, as `asks`. Choices that are worked out as the
action runs can't be read that way, and the value then has no look.

## Randomness

`rand`, `rand-int`, `rand-nth` and `shuffle`, with Clojure's names.
Decided 21 Dec 2026. Built. Nobody can know a run's numbers before it
runs.

A run's first use asks the app for a seed, like `env/now`, and needs
nothing in `:needs`. The app answers with 64 bits from the system's
secure random source, as 16 hex digits. Everything after comes from that
seed, so the run's record holds one answer and replays exactly.

| Function | Gives |
| --- | --- |
| `(rand)` | A number from 0 up to, not including, 1 |
| `(rand n)` | A number from 0 up to `n` |
| `(rand-int n)` | A whole number from 0 up to `n - 1` |
| `(rand-nth xs)` | One item of `xs` |
| `(shuffle xs)` | `xs` in a random order |

The generator is SplitMix64, started from the seed. `rand` is the next
output's top 53 bits divided by 2⁵³. `rand-int` takes outputs until one
falls below the largest multiple of `n` that fits in 64 bits, and gives
that output modulo `n`, so every result is equally likely. `shuffle` is
Fisher–Yates, from the last item down, swapping each with `(rand-int (+
i 1))`. Any engine that follows this gives the same values for the same
seed. A template can't use them.

## Results

| Result | Means |
| --- | --- |
| `{:keep v}` | Written into the document: synced, undoable, and marked with where it came from |
| `{:show v}` | Drawn on this device only, never saved in the document |
| `{:state s}` | Put aside on this device and given back as `ctx`'s `:state` next time; `nil` clears it. Never drawn, never synced, and not secret from whoever's device it is. At most 64 KB |
| `{:add {:to "scores.table" :row {…}}}` | A row added to a `.table` ([Adding a row](#adding-a-row)). `nil` adds nothing |
| `{:also {"m:3" v …}}` | Not built yet. Kept in other places of this document that name this action, by their `:place` from `ctx`'s `:places`. Written with `:keep` as one edit, so one undo takes them all back. Decided 21 Dec 2026 |

`:also` may name only places in `:places`, and not the run's own: one
outside them fails the run as `:refused`, and nothing is written. Each
value is shown with its own place's template, and each place's marker
takes the run's time. A run writes no file but its own document.

An action returns any of these.

## Adding a row

Decided 27 Dec 2026. A result, not a request, so a run that fails adds
nothing.

- **The table is declared and granted:** `:add ["scores.table"]`, a
  `.table` by relative path.
- **Only a person's tap adds.** A run that opening the document, a clock,
  an edit or a change started is refused, so a table never fills while
  nobody's looking.
- **One row a run,** of 1 to 64 fields holding text, numbers, `true`,
  `false` or `nil`, at most 16 KB in all. `id` and names starting `x-`
  are the table's own. `:table` names one of several in the file.
- **The host adds it** with the table's own edit, so it syncs, has
  history and can be undone like any other row. Two devices adding at
  once both keep their rows.

It's a record, not proof: whoever can edit the workspace can edit the
table.

A run that doesn't finish fails, and says why:

| Reason | Means |
| --- | --- |
| `:offline`, `:timeout`, `:denied`, `:error` | A request failed that way |
| `:timeout` | The runner stopped the run: it took longer than that runner allows |
| `:refused` | It asked for something outside what it declares in `:needs`, or this device hasn't granted it |
| `:limit` | It nested, or made a value larger in bytes, than the runner allows to protect itself; checked before the value is made ([Running](./running.md)) |
| `:failed` | A mistake in the action itself |
| `:cancelled` | The person dismissed a question it asked. Not a mistake: nothing is marked |

A failure carries a message and, when something was misnamed,
suggestions: `(cuont xs)` fails with `count` suggested, and a fetch from a
host the action doesn't declare suggests the host it does.

## Run records

A run that ends has a record: what it was given, what it asked and was
told, and how it came out.

```clojure
{:v 1 :action :geo/place :place "m:0" :at "2026-11-27T10:00:00Z"
 :request {:q "Dublin"} :ctx {…} :granted {…}
 :asked [[{:op :fetch :url "…" :query {…}} {:value [{:lat "53.3498" :lon "-6.2603"}]}]]
 :result {:keep ["53.3498" "-6.2603"]}}
```

An action is pure apart from what it asks, so running it again with the
record's own answers gives the record's result. That's how a record is
checked without performing anything again. A failed run's `:result` is
`{:failed :offline :message "…"}`. A clock run's record also has `:slot`.

In a document, the `kept` marker is the short form every reader sees:
the action, its inputs and when it ran.

## The language

A small, pure part of Clojure over EDN values, with Clojure's names:

- Forms: `let`, `if`, `when`, `do`, `and`, `or`, `fn`, `for`.
- Functions: `=`, `not=`, `<`, `>`, `<=`, `>=`, `+`, `-`, `*`, `/`, `not`, `nil?`, `empty?`, `string?`, `number?`, `map?`, `vector?`, `count`, `first`, `second`, `last`, `rest`, `nth`, `get`, `get-in`, `assoc`, `contains?`, `keys`, `vals`, `vector`, `hash-map`, `concat`, `range`, `str`, `map`, `filter`, `reduce`, `sum`, `min`, `max`, `round`, `parse-number`.
- Text, with `clojure.string`'s names under `str/` (decided 21 Dec 2026): `subs`, `str/split`, `str/join`, `str/trim`, `str/blank?`, `str/includes?`, `str/starts-with?`, `str/ends-with?`, `str/index-of`, `str/replace`, `str/upper-case`, `str/lower-case`. They count in characters, as `count` does. A separator or pattern is plain text: EDN has no regular expressions. `(str/split "cat" "")` is its letters.
- Chance: `rand`, `rand-int`, `rand-nth`, `shuffle` ([Randomness](#randomness)).
- Lists and whole numbers, with Clojure's names: `conj`, `some`, `every?`, `mod`, `quot`, `abs`, `sort`, `sort-by`, `distinct`. `sort` orders numbers or text, not a mix.
- Time: `(seconds-between from to)`, whole seconds from one moment to another, each as `env/now` or `:last-at` gives it.
- A keyword looks itself up in a map: `(:lat r)`.

There's no mutation and nothing that outlives a run.

## Where each format keeps them

| Format | `action` | `kept` |
| --- | --- | --- |
| Markdown, TextBundle and TextPack | A file each, in the document's assets folder ([In files](./in-files.md)) | `<!--[kept geo/place {:q "Dublin"} :at #inst "2026-11-25T09:00:00Z"]-->53.3498, -6.2603<!--[kept/end]-->`, or a closing marker alone for a value that starts its line ([In files](./in-files.md)) |
| JSON Canvas | `"x-actions"` at the top, by id; a text node names its action with `"x-action"` | The node's own `text`, plus `"x-kept"` on the node |
| `.table` | `"x-actions"` in `schema.json`, by id; a field names its action with `"x-action"` | The cell itself, plus `"x-kept"` in the row |
| A workspace | Beside its policy, synced through its log | The files it writes |
| Plain text | None: a `.txt` file has nowhere to keep one | None |

Each reader that doesn't know actions skips the comment or the `x-` key
and reads the kept value as ordinary content. See
[Where an action lives in a file](./in-files.md).

Up: [Workspace actions](./README.md) · [All docs](../README.md)
