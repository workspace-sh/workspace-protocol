# The model (proposed)

How an action runs: its arguments, triggers, results, and what it may never do.

**A function of three arguments.** Shaped like a Ring handler and the
fetch handler most runtimes share (Cloudflare Workers, Deno, Bun, Hono:
`fetch(request, env, ctx)`), so it can line up with WinterTC (Ecma TC55)
and WASI HTTP later. Highly likely, not decided.

- `request`: what it's asked (the trigger's inputs: a row, a place name).
- `env`: what it's been granted, and nothing else.
  - `env/fetch`: requests to declared hosts. Reading (GET, HEAD) and
    sending (POST, PUT, PATCH, DELETE) are granted apart
    ([Fetching](./http.md)).
  - `env/read`, `env/write`: files by relative path (`env/write` proposed).
  - `env/conn`: a named connection; the host attaches the credential.
  - `env/locate`, `env/now`.
  - `env/ask`: confirm or choose, on screen, only in a run a tap started
    ([Asking](./reference.md#asking)).
- `ctx`: this run. The trigger, where in the document, who and which
  device, locale, its timeout, the last kept value.

**Runs to completion,** like a serverless function: within a timeout
its runner sets, with no state between runs. See [Running](./running.md).

**Triggers.** Opening the document (`:on :open`, once per open), a tap,
an edit nearby, a moment (`:at`) or a schedule (`:cron`); the
[Reference](./reference.md#triggers) lists them. `:fresh` says how
long a kept value is good for, so an open doesn't refetch what's fresh.
Nothing runs unless the document declares it and the device grants it.

**A grant is for what an action says, not its name.** An id is only a
name its author chose, and anyone who can edit a document can write
another action under it. So a device keeps a grant by the action's
content, in the document it's in (decided 30 Nov 2026):

- **The content is the SHA-256 of the action's EDN** as it's written
  (UTF-8, with the format's escapes undone), in hex. The same action has
  the same hash in Markdown, a canvas and a table. The engine works it
  out (`hash`), and looks grants up by it alone.
- **Any change asks again,** a space included. Nothing judges whether a
  change matters, since that can't be known from outside the code.
- **An answer is for the action as it was when it was given.** One
  rewritten afterwards asks again, and one put back as it was doesn't.
- **Another document asks for itself,** though it holds the same action:
  the files an action names are found from its document. Allowing it in
  one says nothing of another.
- **A site is named in ASCII.** A name in another script is written as
  DNS carries it (`xn--…`), so one that looks like another reads as what
  it is. An action that names one any other way isn't read.

**Two kinds of result.**

- `show`: drawn on this device only, never saved.
- `keep`: written into the document. Synced, undoable, and marked with
  where it came from. With `also`, the same run keeps values in other
  places of the document that name the same action, as one edit
  ([Results](./reference.md#results)).

**Effects are recorded, then applied.** A run produces a run record (its
inputs, what it fetched, what it was told, its result), and the write is
that record applied. Recorded results can be checked instead of re-run
(see [Trust](./credentials.md#trust)).

**Never.** Delete documents, leave its sandbox, outlive its run, open
sockets, reach paths outside the workspace, or write anything that isn't
an ordinary undoable edit.

Up: [Workspace actions](./README.md) · [All docs](../README.md)
