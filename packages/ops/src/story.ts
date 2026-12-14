// What the relay did, in sentences a reader who didn't build it can follow,
// from the relay's daily totals (how meetings ended, summed time and bytes).

export interface DayTotals {
  outcomes: Partial<Record<string, number>>;
  met: number;
  /** Visitors who met a device. Absent from days kept before the relay counted them. */
  visits?: number;
  waitedMs: number;
  connectedMs: number;
  bytes: number;
}

export function sumTotals(days: DayTotals[]): DayTotals {
  const t: DayTotals = { outcomes: {}, met: 0, waitedMs: 0, connectedMs: 0, bytes: 0 };
  for (const d of days) {
    for (const [k, n] of Object.entries(d.outcomes)) t.outcomes[k] = (t.outcomes[k] ?? 0) + (n ?? 0);
    t.met += d.met;
    if (d.visits !== undefined) t.visits = (t.visits ?? 0) + d.visits;
    t.waitedMs += d.waitedMs;
    t.connectedMs += d.connectedMs;
    t.bytes += d.bytes;
  }
  return t;
}

export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min`;
  const h = Math.floor(m / 60);
  return `${h} h ${m % 60} min`;
}

export function bytesText(n: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000;
    i++;
  }
  return `${i === 0 ? n : n.toFixed(1)} ${units[i]}`;
}

const times = (n: number, one: string, many: string) => `${n.toLocaleString('en-GB')} ${n === 1 ? one : many}`;

/** The period's story, one sentence per thing that happened, most important first. */
export function story(t: DayTotals): string[] {
  const n = (k: string) => t.outcomes[k] ?? 0;
  const meetings = Math.floor(t.met / 2);
  const out: string[] = [];
  if (meetings === 0 && t.met === 0 && Object.keys(t.outcomes).length === 0) {
    return ['Nothing used the relay in this period.'];
  }
  out.push(
    meetings > 0
      ? `Two devices met through the relay ${times(meetings, 'time', 'times')}. Together they stayed connected for ${duration(t.connectedMs / 2)} and passed ${bytesText(t.bytes)} of encrypted data the relay can't read.`
      : 'No two devices met through the relay.',
  );
  if (n('no_peer') > 0)
    out.push(
      `${times(n('no_peer'), 'time', 'times')} a device waited and the other never came, usually because the other device was offline or reached it directly instead. This is normal, and costs almost nothing.`,
    );
  if (n('gave_up') > 0) out.push(`${times(n('gave_up'), 'device', 'devices')} stopped waiting before the other arrived.`);
  if (n('silent') > 0)
    out.push(`${times(n('silent'), 'connection', 'connections')} ended because a device went quiet: it lost its network, or the app was put in the background.`);
  if (n('limit') > 0) out.push(`${times(n('limit'), 'connection', 'connections')} reached a size or time limit and were ended.`);
  if (n('protocol') > 0) out.push(`${times(n('protocol'), 'device', 'devices')} sent something the relay doesn't accept and were disconnected.`);
  if (n('dropped') > 0) out.push(`${times(n('dropped'), 'connection', 'connections')} dropped without saying goodbye.`);
  return out;
}

export type State = 'good' | 'normal' | 'watch' | 'idle';

export interface Block {
  label: string;
  value: string;
  state: State;
  /** The state in one or two words. */
  word: string;
  /** What the number means, for the "What these mean" list. */
  meaning: string;
}

/** The relay's period at a glance: one block per thing worth knowing. */
export function glance(t: DayTotals): Block[] {
  const n = (k: string) => t.outcomes[k] ?? 0;
  const meetings = Math.floor(t.met / 2);
  const problems = n('limit') + n('protocol') + n('dropped');
  const quiet = n('silent');
  return [
    {
      label: 'Devices connected',
      value: meetings.toLocaleString('en-GB'),
      state: meetings > 0 ? 'good' : 'idle',
      word: meetings > 0 ? 'Working' : 'Idle',
      meaning: 'Times two devices that could not reach each other directly were connected through the relay.',
    },
    ...(t.visits === undefined
      ? []
      : [{
          label: 'Share link visits',
          value: t.visits.toLocaleString('en-GB'),
          state: (t.visits > 0 ? 'good' : 'idle') as State,
          word: t.visits > 0 ? 'Opened' : 'None',
          meaning: 'Times a share link was opened in a browser and a device answered. These are part of the devices connected.',
        }]),
    {
      label: 'Time connected',
      value: duration(t.connectedMs / 2),
      state: meetings > 0 ? 'normal' : 'idle',
      word: meetings > 0 ? 'Total' : 'None',
      meaning: 'How long those connections stayed open, added together.',
    },
    {
      label: 'Data relayed',
      value: bytesText(t.bytes),
      state: t.bytes > 0 ? 'normal' : 'idle',
      word: 'Encrypted',
      meaning: 'Data passed between devices. It is encrypted end to end; the relay cannot read it.',
    },
    {
      label: 'Waits unanswered',
      value: n('no_peer').toLocaleString('en-GB'),
      state: 'normal',
      word: 'Normal',
      meaning: 'A device waited for another that never came, usually because it was offline or reached the first directly. Costs almost nothing.',
    },
    {
      label: 'Went quiet',
      value: quiet.toLocaleString('en-GB'),
      state: quiet > Math.max(2, meetings) ? 'watch' : 'normal',
      word: quiet > Math.max(2, meetings) ? 'Check' : 'Normal',
      meaning: 'A device stopped answering mid-connection: it lost its network or the app went into the background. Let go after 45 seconds.',
    },
    {
      label: 'Problems',
      value: problems.toLocaleString('en-GB'),
      state: problems > 0 ? 'watch' : 'good',
      word: problems > 0 ? 'Check' : 'None',
      meaning: 'Connections ended by a size or time limit, by a device breaking the protocol, or dropped without closing.',
    },
  ];
}

/** Connections open at the relay at one moment, by what they are for (the relay's own counts). */
export interface Active {
  devices: number;
  devicesWaiting: number;
  visitors: number;
  visitorsWaiting: number;
  linksReady: number;
}

export interface AllTime {
  /** The first day counted, YYYY-MM-DD. */
  since: string;
  totals: DayTotals;
}

const count = (n: number) => n.toLocaleString('en-GB');

export function nowBlocks(a: Active): Block[] {
  const pairs = Math.ceil(a.devices / 2);
  return [
    {
      label: 'Between devices',
      value: count(pairs),
      state: pairs > 0 ? 'good' : 'idle',
      word: pairs > 0 ? 'Connected' : 'None',
      meaning: "Pairs of your workspaces' devices talking through the relay. Devices that reach each other directly don't use it, so they aren't counted here.",
    },
    {
      label: 'On share links',
      value: count(a.visitors),
      state: a.visitors > 0 ? 'good' : 'idle',
      word: a.visitors > 0 ? 'Visiting' : 'Nobody',
      meaning: 'Share links open in a browser. Someone with two tabs open counts twice.',
    },
    {
      label: 'Links ready',
      value: count(a.linksReady),
      state: a.linksReady > 0 ? 'good' : 'idle',
      word: a.linksReady > 0 ? 'Answering' : 'None',
      meaning: 'Devices standing by to answer a share link, counted once for each link. Two devices ready for the same link count as two.',
    },
    {
      label: 'Looking for someone',
      value: count(a.devicesWaiting + a.visitorsWaiting),
      state: a.visitorsWaiting > 0 ? 'watch' : 'normal',
      word: a.visitorsWaiting > 0 ? `${count(a.visitorsWaiting)} on a link` : 'Waiting',
      meaning: 'Devices trying one that is offline, and visitors whose link nobody is answering.',
    },
  ];
}

export function allTimeBlocks(t: DayTotals): Block[] {
  const ended = Object.values(t.outcomes).reduce<number>((n, k) => n + (k ?? 0), 0);
  return [
    { label: 'Connections', value: count(ended), state: 'normal', word: 'Total', meaning: 'Every connection made to the relay and since closed. Most are a device waiting, then asking again.' },
    { label: 'Two sides met', value: count(Math.floor(t.met / 2)), state: 'normal', word: 'Times', meaning: 'How often two devices, or a visitor and a device, were connected through the relay.' },
    { label: 'Time connected', value: duration(t.connectedMs / 2), state: 'normal', word: 'Total', meaning: 'How long those stayed open, added together.' },
    { label: 'Data relayed', value: bytesText(t.bytes), state: 'normal', word: 'Encrypted', meaning: 'Everything passed between them. The relay cannot read it.' },
  ];
}
