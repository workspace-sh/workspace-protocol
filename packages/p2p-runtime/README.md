# @workspace.sh/p2p-runtime

P2P runtime interface + per-platform implementations. The TypeScript shape every Workspace surface (web, mobile via Expo, macOS via react-native-macos, eventually Windows) talks to.

**Status:** Node, iOS, Android and macOS are implemented. `runtime.node.ts` runs Corestore, Hyperswarm and Autobase directly, and is verified end-to-end via [`apps/node`](../../apps/node). iOS and Android (`runtime.ios.ts`, `runtime.android.ts`) run the same stack in a Bare worklet through `react-native-bare-kit`. macOS (`runtime.macos.ts`) spawns a Node child through a TurboModule. Both speak one JSON-RPC protocol (`ipc/`). Web and Windows are stubs that throw.

## Shape

```ts
import { createRuntime, type P2PRuntime } from '@workspace.sh/p2p-runtime';

const runtime = await createRuntime({ storage: '/path/to/data' });
await runtime.ready();
console.log(runtime.did());

const log = await runtime.createLog();
await log.append(new TextEncoder().encode('hello'));

await runtime.joinTopic('…32-byte-hex…');
```

## Platform Resolution

The bundler picks the matching `runtime.<platform>.ts`:

| target              | extension                            | bundler signal                                            |
|---------------------|--------------------------------------|-----------------------------------------------------------|
| iOS                 | `runtime.ios.ts`                     | Metro platform extension                                  |
| Android             | `runtime.android.ts`                 | Metro platform extension                                  |
| macOS (RN-macOS)    | `runtime.macos.ts`                   | Metro platform extension (`react-native-macos` registers) |
| Windows (RN-Win)    | `runtime.windows.ts` (placeholder)   | Metro platform extension                                  |
| Web (browser)       | `runtime.web.ts`                     | Vite alias / `resolve.conditions`                         |
| Plain Node          | `runtime.node.ts`                    | `package.json` `exports["./node"]`, import explicitly     |

For plain Node consumers (the Phase 1 smoke test, the spawned-Node child on macOS), import directly:

```ts
import { createRuntime } from '@workspace.sh/p2p-runtime/node';
```

## Why This Shape

The interface is deliberately small so the same TypeScript surface compiles unchanged across hosts that route to wildly different runtimes underneath — a Bare worklet on mobile, a spawned Node child on macOS, a stub on web. It covers single-writer logs (`createLog` / `openLog`), multi-writer bases (`createBase` / `openBase`), topics (`joinTopic` / `leaveTopic`) and who is connected (`peerCount`, `peerKeys`, `peerRoutes`, `peerRelays`). `src/types.ts` is the full interface.
