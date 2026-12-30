// Public surface of @workspace.sh/p2p-runtime.

export { createRuntime } from './runtime.ts';
export type {
  RelayMeeting,
  P2PRuntime,
  Log,
  Did,
  TopicId,
  LogKey,
  CreateRuntimeOptions,
  ConnectionAuth,
  RecordKeyPair,
  RequestChannel,
  RequestHandling,
  SignedRecord,
  BaseApply,
  BaseHost,
  BaseNode,
  BaseOptions,
  BaseView,
  MultiLog,
  BaseHead,
  ValueRange,
  ValuesLog,
  ValuesOptions,
  ValuesStore,
} from './types.ts';
// Values, not types: a caller that speaks the request protocol needs the same
// limits the runtime enforces rather than a second opinion about them.
export { MAX_REQUEST_BYTES, REQUEST_TIMEOUT_MS } from './types.ts';

// Crypto primitives — exposed because they're independently useful (e.g. to
// @workspace.sh/portable-bootstrap which composes them into the bundle format).
export { didFromSeed, didFromPublicKey, publicKeyFromDid, keyPairFromSeed } from './did.ts';
export { wrap, unwrap, WRAP_OVERHEAD } from './wrap.ts';
export { seal, open, SEAL_OVERHEAD, SEAL_KEY_BYTES } from './seal.ts';
export { sha256, sha256Hex, sha256Stream, type Sha256Stream } from './hash.ts';
export { routeOf } from './route.ts';
export type { PeerRoute } from './route.ts';
export { encryptedLog } from './encrypted-log.ts';
export { flushLogToDir, hydrateLogFromDir } from './transport-form.ts';
export type { FlushResult, HydrateResult } from './transport-form.ts';
export {
  sign,
  verify,
  buildAttestationPayload,
  signWorkspaceAttestation,
  verifyWorkspaceAttestation,
} from './attestation.ts';
export type { AttestationPayload, AttestedLogs, SignedAttestation } from './attestation.ts';
