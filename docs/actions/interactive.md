# Interactive documents

Decided 30 Dec 2026. Nothing here is built unless it says so. The names it
uses are in the [Reference](./reference.md).

A document can respond to the person reading it: a game, a page showing your own details, a daily puzzle. This says what starts an action, what can be tapped, and where each thing it makes is kept.

## What starts an action

| Starts when | In the action | In the engine |
|---|---|---|
| The document opens | `:on :open` | Built |
| Someone taps the value | `:on :tap` | Built |
| Someone taps one part of it, such as one choice in a poll | `:on :tap`, and it's told `:part "sushi"` | Built |
| Someone presses and holds, and picks | `:commands [[:reveal "Reveal"] [:flag "Flag"]]` | Built |
| A field is edited | `:on [:edit "isbn"]` | Built |
| Another file changes | `:on [:change "Scores.table"]` | Built |
| A moment arrives | `:on [:at "2027-01-01T09:00:00Z"]` | Built |
| A schedule comes round | `:on [:cron {:minute 0 :hour 9}]` | Built |
| Any of several | `:on #{:open :tap}` | Built |

- A right-click, the keyboard and a screen reader reach the same commands as a long press.
- There's nothing for pressing down or letting go.

## What can be tapped

Any element an action draws. Give it an `:id`, and the action is told which one was tapped, as `:part`.

```clojure
[:td {:id "c4" :width 32 :align :center} "⬜"]
```

| Element | In a template |
|---|---|
| A word | `[:span {:id "yes"} "Yes"]` |
| A block | `[:div {:id "north" :align :center} "Go north"]` |
| A square on a board | `[:td {:id "c4" :width 32} "⬜"]` |
| A list item | `[:li {:id "milk"} "Milk"]` |
| A picture, as a whole | `[:img {:id "map" :src "map.svg" :alt "Map"}]` |

**Layout is the HTML that GitHub already allows,** with no new tags:

- `div`, with `align` and `width`
- layout tables, with cell sizes, alignment and cells that span others
- ordinary Markdown tables, lists and text

`style`, `class` and scripts are never read.

**An SVG is a picture.** It can animate. It never runs a script, never responds to a tap inside it, and never loads anything from elsewhere. Tapping the whole picture works as it does for any element.

## Where things are kept

This is the heart of it. An action says where each result goes:

| Result | Kept | Who sees it | For |
|---|---|---|---|
| `:show` *(engine built)* | This device | You | What's drawn for you |
| `:state` | This device | Nobody; the action gets it back next time | Mines, guesses, a start time |
| `:keep` *(built)* | The document | Everyone, in any app | A total, a price and its date |
| `:add` *(engine built)* | A row in a table | Everyone who can read the table | Scores, sign-ups, answers |

**The test: should someone else opening this file see it?** If so, `:keep` it. If not, `:show` it.

- **The marker is the same for everyone.** It names the action and its settings, never a person.
- **Two markers with the same action and settings are the same game.** Different settings make a separate one.
- **What's on the device stays there.** It doesn't sync, isn't in the document's history, and goes when the document is deleted from that device.
- **Opening the document again** draws what was last shown, without running the action.
- **Several people changing one thing** each add a row, and the action draws the result from the rows. Two people at once both keep theirs.
- **State isn't secret from the person whose device it's on.** Anyone who looks can find where the mines are, and anyone with the files can read the action. It keeps a game from spoiling itself, and protects nothing.

## A clock that counts

`[:clock {:from start}]` in something shown. The app does the counting, so the action doesn't run each second and nothing is saved.

## The same for everyone, for a while

A daily word, a weekly rota. The action works it out from the date, so every device gets the same answer with nothing sent between them.

```clojure
(let [day (quot (seconds-between "2026-01-01T00:00:00Z" (env/now)) 86400)]
  (nth words (mod day (count words))))
```

For hourly, divide by 3600. For weekly, by 604800.

## Three documents that test it

### Minesweeper

- **Device:** the mines, the board, the flags, the clock.
- **Document:** only the marker, and "Tap to play".
- **Shared:** a row in `Scores.table` for each win.

### One HR page, different for each member

- **Device:** your own details, shown to you.
- **Document:** the page HR wrote.
- **Shared:** `Employees.table`, which HR keeps up to date.

```clojure
{:id :people/me :on :open
 :needs {:who true :read ["Employees.table"]}
 :as [:ul [:li "Manager: " manager]
          [:li "Holiday left: " holiday " days"]]
 :fn (fn [request env ctx]
       (let [me (:id (:member ctx))]
         {:show (first (filter (fn [row] (= (:employee row) me))
                               (:rows (env/read "Employees.table"))))}))}
```

**Not possible yet.** The example runs, but every device holds the whole table, so it only leaves the other rows off the screen. It needs this from a table:

- **Rows a member can't read are never handed to an action.** `env/read` gives only the rows, and in them only the fields, that this member can open. An action is never trusted to hide the rest.
- **It says nothing of what's missing:** no placeholder, and no count.
- **Rows it can't read never fail the run.** A member with no row gets an empty list.
- **Who is looking** is `:member` in `ctx`, with an `:id` that's the same on all of a person's devices and is what the row holds. The name is only for showing. A page that shows every row it's given needs no `:who` at all.
- **It holds for every way in:** a relation to another table, a file changing, and the record of a run.
- **It can only be `:show`n.** A run that read rows not everyone can open can't `:keep`, since the document would hand them to everyone. Nor can it `:add` them, or send them with a fetch, without the person being told first.

The rules for which rows a member can open are [Roles and sharing](../permissions/roles-and-sharing.md)'s.

### A daily word puzzle

- **Same for everyone:** the day's word, from a list the action holds. 365 words last a year before any repeats. A puzzle that can't be picked from a list, such as a crossword, is made beforehand and kept in a table, and the date picks the row.
- **Device:** your guesses.
- **Shared:** your score, once you've finished.
- Letters are tapped, on keys the action draws.

## Other apps

They need only carry the file and show its text. The game isn't played there, and that's fine. If another app drops part of a file, the format doesn't try to prevent it. Workspace helps you repair it.

## Repairing a document

Open the document's Actions sheet. It lists anything broken, says what's wrong in plain words, and offers one fix for each:

| What's wrong | The fix |
|---|---|
| The action's file is missing | **Put It Back**, from the workspace's history |
| Half of a marker is missing | **Repair**, showing the text before and after, with ⟦ and ⟧ where a value starts and ends |
| Someone typed over a value | **Update**, which replaces it with a fresh one |
| The marker has gone altogether | **Restore**, from an earlier version of the document |

- **Repair All** shows everything it will change, and does it once the person agrees. Then it runs each action so its data is current. One Undo takes back everything it changed in the text.
- **Nothing is repaired without being asked.** An automatic fix could undo something a person meant to do.
- **A repair is an ordinary edit:** it syncs, and Undo takes it back. An action's file that was put back stays: nothing in the document changed with it.
- **A file is only put back where there is none.** One that's still arriving, or that can't be read, isn't missing, and nothing is ever written over it.
- **Only the marker goes back.** An earlier version says what it was and where. Nothing anyone has written since is changed or taken away. If that can't be made sure of, no repair is offered.
- **A value that was deleted stays deleted.** Only one whose text is still there can be restored, and that isn't called a problem: someone may have meant to keep the text by itself.
- **What can't be fixed says so.** A file outside a workspace has no history to restore from.
- The command-line tool offers the same. *It can already show a file's history and restore a version.*

## What has to be built

1. **Engine:** `:part`, `:state`, `:commands`, several triggers, `:clock`, and splitting text into letters. *Built, with Minesweeper and a daily word played through it as tests.*
2. **Drawing:** cell sizes and alignment in layout tables on iPhone and Mac; layout tables at all on Linux, Android and the web; reading each element's `id`.
3. **Apps:** telling an action which part was tapped, long press, keeping state on the device, saying who you are, and adding rows. On the Mac, showing a value without saving it.
4. **Repair:** finding what's broken, and the fixes in the Actions sheet. *Built: the engine finds broken and missing markers and puts them back, and the sheet offers it, along with an action whose file is gone. The command-line tool doesn't yet.*
5. **Rows only certain members can open,** which the HR page waits for.

## Decided for now

- **A new day starts at the same moment for everyone,** midnight UTC, so a leaderboard compares like with like.
- **Progress stays on the device it was made on.** It doesn't follow a person to their other devices.

Up: [Workspace actions](./README.md)
