/* The operations from C, as an app that isn't written in Rust uses them. */
#include <stdio.h>
#include <string.h>
#include "workspace_ops.h"

static int expect(const char *what, const char *op, const char *input, const char *wanted) {
    char *out = workspace_ops_call(op, input);
    int ok = strstr(out, wanted) != NULL;
    if (!ok) fprintf(stderr, "%s: wanted %s in %s\n", what, wanted, out);
    workspace_ops_free(out);
    return ok ? 0 : 1;
}

int main(void) {
    int failed = 0;
    failed += expect("operations", "operations", "{}", "\"name\":\"document_read\"");
    failed += expect("a run that asks", "run",
        "{\"name\":\"workspaces_list\",\"input\":{},\"have\":{}}",
        "\"want\":\"workspaces\"");
    failed += expect("a run with its answer", "run",
        "{\"name\":\"workspaces_list\",\"input\":{},\"have\":{\"workspaces\":{\"workspaces\":"
        "[{\"id\":\"ws-1\",\"name\":\"Work\",\"folder\":\"/Users/me/Work\",\"open\":true}]}}}",
        "\"ok\":true");
    failed += expect("a refusal", "run", "{\"name\":\"nope\"}", "\"code\":\"not_found\"");
    failed += expect("a mistake", "nope", "{}", "\"error\"");
    failed += expect("NULL input", "run", NULL, "\"error\"");
    failed += expect("NULL for both", NULL, NULL, "\"error\"");
    workspace_ops_free(NULL);
    if (failed == 0) puts("ok");
    return failed;
}
