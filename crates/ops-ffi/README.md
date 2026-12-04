# workspace-ops-ffi

What can be done in a workspace (`crates/ops`) behind a C interface, for
every app that isn't written in Rust or JavaScript: Swift on iOS and macOS,
C and GTK, Kotlin through JNI, Windows.

```c
char *out = workspace_ops_call("run", "{\"name\":\"document_read\",…}");
/* out is JSON */
workspace_ops_free(out);
```

There are two functions, in [`include/workspace_ops.h`](./include/workspace_ops.h):
one that takes a call's name (`operations` or `run`) and JSON text and
returns JSON text, and the one that frees what it returned. The operations
are the crate's own (`crates/ops/src/lib.rs`), so a new platform gets every
one of them by binding these two.

[`swift/WorkspaceOps.swift`](./swift/WorkspaceOps.swift) wraps them for
Swift as `call`. Running an operation is quick and keeps nothing, so there
is no timeout and nothing to run off the calling thread: the app answers
what a run asks for and calls again.

```sh
cargo build --release   # target/release/libworkspace_ops_ffi.{a,so,dylib}
cargo test              # builds c-test/main.c against the library and runs it
```

For the iOS and Mac apps, `build-apple.sh` builds the library into
`apple/WorkspaceOpsCore.xcframework`, a dynamic framework for the iPhone,
the Simulator and the Mac (Apple silicon). Swift imports it as the module
`WorkspaceOpsCore`. It's dynamic because each Rust static library carries
its own copy of Rust's runtime, and an app linking two fails on duplicate
symbols.

```sh
sh build-apple.sh       # apple/WorkspaceOpsCore.xcframework
```

The Rust and C sides are tested on Linux.

This crate is also a Rust library, so a build that puts an app's native
code into one library can include it.
