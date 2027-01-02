//! The C interface of `workspace-ops`: the crate's one function
//! (`workspace_ops::call`), a call's name and JSON text in, JSON text out.
//! Swift, C, Kotlin through JNI and anything else that can call C reach the
//! operations through these two functions.

use std::ffi::{c_char, CStr, CString};

/// Make a call. `op` and `input` are NUL-terminated UTF-8; `op` is
/// `operations` or `run`, and `input` is JSON.
///
/// Returns NUL-terminated JSON that the caller frees with
/// `workspace_ops_free`. It never returns NULL and never unwinds: a mistake
/// in the call is `{"error": "…"}`. It keeps nothing between calls and may
/// be called from any thread.
///
/// # Safety
/// `op` and `input` are valid NUL-terminated strings, or NULL.
#[no_mangle]
pub unsafe extern "C" fn workspace_ops_call(
    op: *const c_char,
    input: *const c_char,
) -> *mut c_char {
    let text = |p: *const c_char| {
        if p.is_null() {
            return String::new();
        }
        // SAFETY: the caller's contract.
        unsafe { CStr::from_ptr(p) }.to_string_lossy().into_owned()
    };
    let (op, input) = (text(op), text(input));
    let out = workspace_ops::call(&op, &input);
    // JSON text never holds a NUL; if it somehow did, say so rather than cut it short.
    CString::new(out)
        .unwrap_or_else(|_| CString::new(r#"{"error":"the result held a NUL"}"#).unwrap())
        .into_raw()
}

/// Free what `workspace_ops_call` returned. NULL is ignored.
///
/// # Safety
/// `text` came from `workspace_ops_call` and hasn't been freed.
#[no_mangle]
pub unsafe extern "C" fn workspace_ops_free(text: *mut c_char) {
    if !text.is_null() {
        // SAFETY: the caller's contract.
        drop(unsafe { CString::from_raw(text) });
    }
}
