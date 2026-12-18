//! The native Node binding (N-API) of `workspace-ops`, for the Linux app
//! and the command line. It is the crate's one function and nothing more: a
//! call's name and JSON text in, JSON text out (`workspace_ops::call`).

use napi_derive::napi;

/// Make a call now, on the calling thread: `operations` for every operation
/// there is, `run` to run one. Running is quick and keeps nothing, so
/// there's no other way to call.
#[napi]
pub fn call(op: String, input: String) -> String {
    workspace_ops::call(&op, &input)
}
