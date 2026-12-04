// Relays: which ones a device may meet its peers through, and how each is
// described to the person choosing. A relay passes encrypted bytes it cannot
// read; see @workspace.sh/p2p-runtime's relay.ts for what it can and cannot see.
//
// Pure, with no imports at all, so an app's UI bundle and typecheck can take it
// (`@workspace.sh/workspace/relays`). Signing and checking are in
// relay-signature.ts.

/** How a relay runs. */
export type RelayKind = 'serverless' | 'server';

/** A relay as a person choosing it needs to know it. */
export interface RelayDescription {
  /** Base URL, wss:// (ws:// only for development). */
  url: string;
  kind: RelayKind;
  /** Who hosts it: "Cloudflare", "DigitalOcean", "AWS", "Fly.io", or the person's own machine. Stated, not inferred. */
  host: string;
  /** Who runs it. */
  operator: string;
}

/** A description signed by the key that vouches for Workspace's own relays. */
export interface SignedRelay extends RelayDescription {
  /** Ed25519 over `relayMessage(description)`, hex; null until signed. */
  signature: string | null;
}

/** Workspace's own relays, tried in order. */
export const WORKSPACE_RELAY_DIRECTORY: readonly SignedRelay[] = [
  {
    url: 'wss://relay.workspace-sh.workers.dev',
    kind: 'serverless',
    host: 'Cloudflare',
    operator: 'Workspace',
    signature: null,
  },
];

/** Workspace's own relays' URLs, in order. */
export const WORKSPACE_RELAYS: readonly string[] = WORKSPACE_RELAY_DIRECTORY.map((r) => r.url);

/** "Serverless · Cloudflare": the kind first, then the host. */
export function relayLabel(r: RelayDescription): string {
  return `${r.kind === 'serverless' ? 'Serverless' : 'Server'} · ${r.host}`;
}

/** What a device has chosen about relays. Kept by each app; the default allows Workspace's. */
export interface RelayPreferences {
  /** False turns every relay off on this device. */
  enabled: boolean;
  /** URLs of listed relays turned off one by one. */
  off: string[];
  /** Relays the person added, tried after Workspace's. */
  custom: RelayDescription[];
}

export const DEFAULT_RELAY_PREFERENCES: RelayPreferences = { enabled: true, off: [], custom: [] };

/** The relays this device may use, in the order to try them. */
export function relaysFor(
  prefs: RelayPreferences = DEFAULT_RELAY_PREFERENCES,
  directory: readonly RelayDescription[] = WORKSPACE_RELAY_DIRECTORY,
): string[] {
  if (!prefs.enabled) return [];
  const off = new Set(prefs.off);
  const urls: string[] = [];
  for (const r of [...directory, ...prefs.custom]) {
    if (off.has(r.url) || urls.includes(r.url)) continue;
    urls.push(r.url);
  }
  return urls;
}

/**
 * What is wrong with a relay a person is adding, in words to show them, or
 * null when it can be used: a wss:// address (ws:// only on this machine),
 * how it runs, and who hosts and runs it, stated rather than guessed.
 */
export function relayProblem(r: RelayDescription): string | null {
  // Read by hand: React Native's URL has no `hostname`, and this runs in its UI bundles.
  const parts = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]+)[^?#]*(\?[^#]*)?(#.*)?$/i.exec(r.url.trim());
  if (parts === null) return 'That isn’t a web address. A relay’s address starts with wss://.';
  const [, scheme, authority, search, hash] = parts;
  const hostname = authority!.replace(/^.*@/, '').replace(/:\d+$/, '').toLowerCase();
  const local = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  const protocol = scheme!.toLowerCase();
  if (protocol !== 'wss' && !(protocol === 'ws' && local)) {
    return 'A relay’s address starts with wss://, so the connection to it is encrypted.';
  }
  if (authority!.includes('@') || search || hash) return 'A relay’s address has no name, password, ? or # in it.';
  if (r.kind !== 'server' && r.kind !== 'serverless') return 'Say how the relay runs: on a server, or serverless.';
  if (r.host.trim() === '') return 'Say who hosts the relay, such as Cloudflare or your own machine.';
  if (r.operator.trim() === '') return 'Say who runs the relay.';
  return null;
}

/**
 * The value of `WORKSPACE_RELAYS` for a device's choice, or undefined for the
 * default, which leaves the child to its own (Workspace's, or none on a private DHT).
 */
export function relaysEnvFor(prefs: RelayPreferences): string | undefined {
  if (prefs.enabled && prefs.off.length === 0 && prefs.custom.length === 0) return undefined;
  const urls = relaysFor(prefs);
  return urls.length === 0 ? 'none' : urls.join(',');
}

/** A kept relay choice, or the default where it can't be read; an added relay that no longer passes the checks is dropped. */
export function parseRelayPreferences(text: string | null | undefined): RelayPreferences {
  if (text === undefined || text === null) return DEFAULT_RELAY_PREFERENCES;
  try {
    const v = JSON.parse(text) as Partial<RelayPreferences>;
    const off = Array.isArray(v.off) ? v.off.filter((u): u is string => typeof u === 'string') : [];
    const custom = Array.isArray(v.custom)
      ? v.custom.filter(
          (r) =>
            typeof r === 'object' && r !== null &&
            typeof r.url === 'string' && typeof r.host === 'string' && typeof r.operator === 'string' &&
            relayProblem(r) === null,
        )
      : [];
    return { enabled: v.enabled !== false, off, custom };
  } catch {
    return DEFAULT_RELAY_PREFERENCES;
  }
}

let deviceRelays: string[] | undefined;

/**
 * This device's choice, for the apps whose one child or worklet holds every
 * workspace: each workspace opened from now on is told it. The default names
 * none, which leaves the child to its own list.
 */
export function setDeviceRelays(prefs: RelayPreferences): void {
  deviceRelays = relaysEnvFor(prefs) === undefined ? undefined : relaysFor(prefs);
}

/** What to add to a request that opens a workspace. */
export function deviceRelaysParam(): { relays?: string[] } {
  return deviceRelays === undefined ? {} : { relays: [...deviceRelays] };
}

/** Overrides the relays a spawned workspace child uses: unset for Workspace's, `none` for no relay, or a comma-separated list. */
export const RELAYS_ENV = 'WORKSPACE_RELAYS';

/**
 * The relays named by `WORKSPACE_RELAYS`. Unset, Workspace's own, except on a
 * private DHT (tests, development), where devices would otherwise reach the
 * public relay from a network of their own: there, none.
 */
export function parseRelays(value: string | undefined, opts: { privateDht?: boolean } = {}): string[] {
  if (value === undefined) return opts.privateDht ? [] : [...WORKSPACE_RELAYS];
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === 'none') return [];
  return trimmed.split(',').map((url) => {
    const u = url.trim();
    if (!/^wss?:\/\/[^\s/]+/.test(u)) throw new Error(`${RELAYS_ENV}: "${u}" is not a ws:// or wss:// URL`);
    return u;
  });
}
