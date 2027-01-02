// The binding, loaded as the Linux app and the command line load it. The
// operations' own tests cover what they decide; these check what crosses
// into JavaScript: the one call.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ops = require(`../native/ops.${process.platform}-${process.arch}.node`);
const call = (op, input) => JSON.parse(ops.call(op, JSON.stringify(input)));

test("call answers in JSON, and a mistake is an error, not a throw", () => {
  const { operations } = call("operations", {});
  assert.ok(operations.some((o) => o.name === "document_read" && o.can === "/workspace/files/read"));
  assert.match(call("nope", {}).error, /isn't a call/);
  assert.match(JSON.parse(ops.call("run", "not json")).error, /isn't JSON/);
});

test("a run says what it needs from the app, then finishes with the answer", () => {
  const run = (have) => call("run", { name: "workspaces_list", input: {}, have });
  const first = run({});
  assert.deepEqual(first, { needs: [{ want: "workspaces", key: "workspaces" }] });
  const workspaces = [
    { id: "ws-1", name: "Work", folder: "/Users/me/Work", open: true, access: "edit" },
    { id: "ws-2", name: "Home", folder: "/Users/me/Home", open: false },
  ];
  const second = run({ [first.needs[0].key]: { workspaces } });
  assert.deepEqual(second, {
    ok: true,
    result: {
      workspaces: [
        { id: "ws-1", name: "Work", open: true, access: "edit" },
        { id: "ws-2", name: "Home", open: false },
      ],
    },
  });
});

test("an operation that refuses says why, in an answer", () => {
  const out = call("run", { name: "nope", input: {}, have: {} });
  assert.deepEqual([out.ok, out.code], [false, "not_found"]);
  assert.match(out.message, /no operation/);
});
