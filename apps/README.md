# Apps

Per-host harnesses that consume `@workspace.sh/p2p-runtime`. The Workspace
apps themselves live in their own repository; these are the pieces that
prove each host can run the runtime.

| dir | purpose |
|---|---|
| [`node/`](./node/README.md) | the demos: replication, bundles, key delivery, the membership gate and the SDK, as plain Node scripts. An npm workspace (`apps/*` in the root `package.json`) |
| `macos/native/` | the React Native macOS TurboModule (`P2PRuntimeModule`) that spawns the Node child for `runtime.macos.ts` |
| `macos-probe/` | a Swift script that spawns the same Node child with `Process` (NSTask) and checks the protocol: `swift apps/macos-probe/main.swift` from the repository root |

There is no mobile or web harness here. iOS and Android run the runtime in a
Bare worklet (`runtime.ios.ts`, `runtime.android.ts`). In a browser the
runtime is a stub (`runtime.web.ts`); a browser reaches a workspace only as a
live-share guest (`@workspace.sh/workspace/share/guest`).
