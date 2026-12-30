// References to values one after another in a log, as a header, a record or an
// entry names them: an import's hundreds take little room. Apart from values.ts,
// as the records that name values are read without the store.

import type { ValueRef } from './values-types.ts';

export type { ValueReaders, ValueRef, ValuesChange, ValueState } from './values-types.ts';

export interface ValueRun {
  log: string;
  first: number;
  counts: number[];
}

export function runsOf(refs: readonly ValueRef[]): ValueRun[] {
  const out: ValueRun[] = [];
  let next = -1;
  for (const r of refs) {
    const last = out[out.length - 1];
    if (last !== undefined && last.log === r.log && next === r.first) last.counts.push(r.count);
    else out.push({ log: r.log, first: r.first, counts: [r.count] });
    next = r.first + r.count;
  }
  return out;
}

/** The references in what someone wrote as runs, in order; none for nothing, null when it isn't runs. */
export function readRuns(v: unknown): ValueRef[] | null {
  if (v === undefined) return [];
  if (!Array.isArray(v)) return null;
  const out: ValueRef[] = [];
  for (const run of v as unknown[]) {
    if (typeof run !== 'object' || run === null) return null;
    const { log, first, counts } = run as Record<string, unknown>;
    if (typeof log !== 'string' || !/^[0-9a-f]{64}$/.test(log) || !Number.isSafeInteger(first) || (first as number) < 0 || !Array.isArray(counts)) return null;
    let at = first as number;
    for (const count of counts as unknown[]) {
      if (!Number.isSafeInteger(count) || (count as number) < 1 || (count as number) > 1024) return null;
      out.push({ log, first: at, count: count as number });
      at += count as number;
    }
  }
  return out;
}
