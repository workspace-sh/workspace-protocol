# workspace-ops-node

What can be done in a workspace (`crates/ops`) as a native Node add-on
(N-API), for the Linux app and the command line.

```sh
npm run build   # cargo build --release, then native/ops.<platform>-<arch>.node
npm test
```

```js
const ops = require("./native/ops.linux-x64.node");

JSON.parse(ops.call("operations", "{}"));
// → { operations: [{ name: "document_read", title, description, input, annotations, can }, …] }

JSON.parse(ops.call("run", JSON.stringify({ name: "workspaces_list", input: {}, have: {} })));
// → { needs: [{ key: "workspaces", want: "workspaces" }] }
```

- `call(op, input)` makes a call now and returns JSON text. `op` is
  `operations` or `run`.

It doesn't throw for a mistake in the call: that's `{"error": "…"}`. Running
an operation is quick and keeps nothing, so there is no timeout and no
worker thread: the app answers what a run asks for and calls again. The
calls are the crate's own (`crates/ops/src/lib.rs`).
