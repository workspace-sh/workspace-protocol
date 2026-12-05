// What can be done in a workspace, from Swift, over its C interface
// (`include/workspace_ops.h`). The operations decide everything about what
// they do; an app answers what one asks for (its workspaces, a folder's
// files, a document's text, a save) and runs it again with the answers.
//
// To use it, link the library and expose its header to Swift: the framework
// `build-apple.sh` makes (module `WorkspaceOpsCore`), or the static
// library `libworkspace_ops_ffi.a` with a module map or a bridging header.

import Foundation
#if canImport(WorkspaceOpsCore)
import WorkspaceOpsCore
#endif

public enum WorkspaceOps {
    /// The call itself was wrong: the message says how. An operation that
    /// refuses isn't this; that's an answer, `["ok": false, "code", "message"]`.
    public struct Mistake: Error, CustomStringConvertible {
        public let description: String
    }

    /// Make a call now: `operations` for every operation there is, `run` to
    /// run one. Running is quick and keeps nothing, so this is the whole of
    /// it: `run` gives what the operation needs from the app, its result, or
    /// its refusal.
    public static func call(_ op: String, _ input: [String: Any] = [:]) throws -> [String: Any] {
        let json = try JSONSerialization.data(withJSONObject: input)
        let text = String(decoding: json, as: UTF8.self)
        guard let raw = workspace_ops_call(op, text) else {
            throw Mistake(description: "the operations returned nothing")
        }
        defer { workspace_ops_free(raw) }
        let out = try JSONSerialization.jsonObject(with: Data(bytes: raw, count: strlen(raw)))
        guard let object = out as? [String: Any] else {
            throw Mistake(description: "the answer wasn't an object")
        }
        if let message = object["error"] as? String {
            throw Mistake(description: "ops \(op): \(message)")
        }
        return object
    }
}
