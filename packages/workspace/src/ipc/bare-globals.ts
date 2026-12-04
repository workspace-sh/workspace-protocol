// Web globals our code and its dependencies expect, which Bare leaves to
// modules: TextEncoder/TextDecoder (cborg, under the UCAN layer, uses them as
// it loads) and AbortController/AbortSignal (join and ask-to-join).
//
// Installed here rather than through each package's `/global` entry, which
// also replaces the global TypeScript types for every file in the package.
// Imported first by each Bare entry (worklet-bin.ts, child-bare-bin.ts), so it
// runs before anything that reads them.

import { TextDecoder, TextEncoder } from 'bare-encoding';
import AbortController from 'bare-abort-controller';

const g = globalThis as Record<string, unknown>;
g.TextEncoder ??= TextEncoder;
g.TextDecoder ??= TextDecoder;
g.AbortController ??= AbortController;
g.AbortSignal ??= AbortController.AbortSignal;
