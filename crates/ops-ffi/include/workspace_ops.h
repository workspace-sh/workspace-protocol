/* What can be done in a workspace (workspace-protocol, crates/ops) from C.
 *
 * One function: a call's name and JSON text in, JSON text out. The calls
 * are operations, which lists every operation, and run, which runs one;
 * crates/ops/src/lib.rs says what each takes and gives.
 */
#ifndef WORKSPACE_OPS_H
#define WORKSPACE_OPS_H

#ifdef __cplusplus
extern "C" {
#endif

/* Make a call. `op` and `input` are NUL-terminated UTF-8, and `input` is
 * JSON.
 *
 * Returns NUL-terminated JSON, freed with workspace_ops_free. Never NULL: a
 * mistake in the call is {"error": "..."}. Keeps nothing between calls, and
 * may be called from any thread. */
char *workspace_ops_call(const char *op, const char *input);

/* Free what workspace_ops_call returned. NULL is ignored. */
void workspace_ops_free(char *text);

#ifdef __cplusplus
}
#endif

#endif
