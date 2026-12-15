// The page's view: everything it shows, built from one answer of the worker's
// (`/api/usage`). It runs in the reader's browser, so switching the period or
// the plan redraws from numbers already fetched and asks the worker nothing.

import { FREE_DAILY, freeShare, messagesAsRequests, paidCost, projectMonth, sumByFunction, totals, type DayUsage, type FunctionUsage } from './usage.ts';
import { allTimeBlocks, glance, nowBlocks, sumTotals, type Active, type AllTime, type Block, type DayTotals } from './story.ts';

/** What the worker answers: the month so far and the last seven days, in one go. */
export interface Data {
  email: string;
  /** When the worker read the numbers, ISO 8601. */
  now: string;
  days: DayUsage[];
  /** The relay's kept daily totals of how meetings ended. */
  relay: { day: string; totals: DayTotals }[];
  /** Devices connected to the relay when the worker read the numbers. Absent from a relay that doesn't count them. */
  active?: Active;
  /** The relay's totals since it began. Absent from a relay that doesn't keep them: the kept days are added up instead. */
  allTime?: AllTime;
}

export type Period = 'today' | '7d' | 'month';

const day = (d: Date) => d.toISOString().slice(0, 10);

/** The first and last day (UTC) of `period`, ending `now`. */
export function rangeFor(period: Period, now: Date): { start: string; end: string } {
  const end = day(now);
  if (period === 'today') return { start: end, end };
  if (period === '7d') return { start: day(new Date(now.getTime() - 6 * 86_400_000)), end };
  return { start: `${end.slice(0, 8)}01`, end };
}

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const num = (n: number) => Math.round(n).toLocaleString('en-GB');
const money = (n: number) => `<span data-usd="${n}">$${n.toFixed(n > 0 && n < 0.01 ? 4 : 2)}</span>`;
function bytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000;
    i++;
  }
  return `${i === 0 ? n : n.toFixed(1)} ${units[i]}`;
}
const pct = (s: number) => `${(s * 100).toFixed(s < 0.01 ? 2 : 1)}%`;

/** What each service is, in words, for a reader who didn't build it. */
const SERVICES: Record<string, { label: string; role: string }> = {
  relay: {
    label: 'Relay',
    role: "Pairs two devices that can't reach each other directly and passes their encrypted traffic, unread.",
  },
  operations: { label: 'This dashboard', role: 'This page.' },
  __unknown__: {
    label: 'Not tied to a service',
    role: "Requests Cloudflare couldn't attribute to a worker, such as calls to an address while a worker was being replaced.",
  },
};
const serviceOf = (name: string) => SERVICES[name] ?? { label: name, role: '' };

const minutes = (gbSeconds: number) => {
  const s = gbSeconds / 0.125;
  return s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`;
};


function tiles(fns: FunctionUsage[]): string {
  const workers = fns.filter((f) => f.kind === 'worker');
  const objects = fns.filter((f) => f.kind === 'durable-object');
  const opened = workers.reduce((n, f) => n + f.requests, 0);
  const awake = objects.reduce((n, f) => n + f.gbSeconds, 0);
  const sent = fns.reduce((n, f) => n + f.bytesOut, 0);
  return `<div class="tiles">
<div class="tile"><b>${num(opened)}</b><span>Connections opened</span></div>
<div class="tile"><b>${minutes(awake)}</b><span>Relay awake, billed</span></div>
<div class="tile"><b>${bytes(sent)}</b><span>Data sent</span></div>
</div>`;
}

function serviceCards(fns: FunctionUsage[]): string {
  if (fns.length === 0) return '<p class="note">Nothing ran in this period.</p>';
  // Known services first, in the order they're listed; anything else after.
  const order = Object.keys(SERVICES);
  const rank = (f: FunctionUsage) => (order.includes(f.name) ? order.indexOf(f.name) : order.length - 0.5);
  return [...fns]
    .sort((a, b) => rank(a) - rank(b))
    .map((f) => {
      const s = serviceOf(f.name);
      const rows =
        f.kind === 'worker'
          ? [
              ['Connections opened', num(f.requests)],
              ['Failed', f.errors ? num(f.errors) : 'none'],
              ['Processing time', `${num(f.cpuMs)} ms`],
              ['Data sent', bytes(f.bytesOut)],
            ]
          : [
              ['Meetings handled', num(f.requests)],
              ['Ended with an error', f.errors ? num(f.errors) : 'none'],
              ['Awake, billed', `${minutes(f.gbSeconds)} · ${num(f.gbSeconds)} GB-s`],
              ['Messages to devices', num(f.wsOut)],
              ['Messages from devices', num(f.wsIn)],
              ['Data sent', bytes(f.bytesOut)],
            ];
      const what = f.kind === 'worker' ? 'Front door' : 'Meeting rooms';
      return `<div class="card"><h3>${esc(s.label)} · ${what}</h3><p>${esc(
        f.kind === 'worker' ? s.role : 'Where two devices meet: one room per pair, asleep and free while nothing passes.',
      )}</p><dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl></div>`;
    })
    .join('');
}

export type Plan = 'free' | 'paid';

function blockHtml(b: { label: string; value: string; state: string; word: string }, extra = ''): string {
  return `<div class="block"><div class="top"><span class="label">${esc(b.label)}</span><span class="chip ${b.state}">${esc(b.word)}</span></div><div class="value">${b.value}</div>${extra}</div>`;
}

function meanings(items: { label: string; meaning: string }[]): string {
  return `<details><summary>What these mean</summary><dl>${items.map((i) => `<dt>${esc(i.label)}</dt><dd>${esc(i.meaning)}</dd>`).join('')}</dl></details>`;
}

/** A folded part of the page. `id` lets the page keep it open when it redraws. */
const folded = (id: string, title: string, body: string) => `<details id="${id}" class="fold"><summary>${title}</summary>${body}</details>`;

function costSection(month: DayUsage[], today: DayUsage | undefined, plan: Plan, now: Date): string {
  const sofar = totals(month.flatMap((d) => d.functions));
  const projected = projectMonth(sofar, now);
  const toggle = `<span class="seg">${(['free', 'paid'] as const)
    .map((p) => `<button type="button" data-plan="${p}" aria-pressed="${p === plan}">${p === 'free' ? 'Free plan' : 'If on the $5 plan'}</button>`)
    .join('')}</span>`;
  const currency = `<select id="currency" aria-label="Currency">${['USD', 'GBP', 'EUR', 'CAD', 'AUD', 'JPY', 'CHF', 'SEK', 'NOK', 'DKK', 'PLN', 'INR', 'ZAR']
    .map((c) => `<option>${c}</option>`)
    .join('')}</select>`;
  const head = `<h2>Cost</h2><div class="bar">${toggle}${plan === 'paid' ? currency : ''}</div>`;
  const monthName = now.toLocaleDateString('en-GB', { month: 'long', timeZone: 'UTC' });
  const meter = (share: number) =>
    `<div class="meter"><i class="${share >= 0.8 ? 'watch' : ''}" style="width:${Math.min(100, share * 100).toFixed(1)}%"></i></div>`;

  const allowance = freeShare(totals(today?.functions ?? []));
  const busiest = allowance.reduce((a, b) => (b.share > a.share ? b : a));
  if (plan === 'free') {
    const over = busiest.share >= 1;
    const near = busiest.share >= 0.8;
    // The limits reset at midnight UTC, said in the reader's own time.
    const reset = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
    const left = Math.max(0, reset.getTime() - now.getTime());
    const at = reset.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    const inTime = `${Math.floor(left / 3_600_000)} h ${Math.floor((left % 3_600_000) / 60_000)} min`;
    const fns = today?.functions ?? [];
    const each = messagesAsRequests(fns) / FREE_DAILY.doRequests;
    const errors = fns.reduce((n, f) => n + f.errors, 0);
    const say = over
      ? `Today is past a free limit, so the relay may refuse connections until ${at}, in ${inTime}.`
      : near
        ? `Today is close to a free limit. If it runs out, the relay may refuse connections until ${at}.`
        : `The free plan can't charge you. Today's limits reset at ${at}, in ${inTime}.`;
    const unsure =
      each >= 0.8 && busiest.share < 1
        ? `<p class="note">Counted one per message, as Cloudflare's dashboard counts them, Durable Object requests are at ${pct(each)}. Cloudflare doesn't say which way the free limit counts.</p>`
        : '';
    return `${head}<div class="blocks">${[
      blockHtml({ label: 'To pay', value: 'Nothing', state: 'good', word: 'Free plan' }),
      blockHtml({ label: 'Free limit used today', value: pct(busiest.share), state: near ? 'watch' : 'good', word: over ? 'Used up' : near ? 'Nearly used' : 'Plenty left' }, meter(busiest.share)),
    ].join('')}</div><p class="say">${say}</p>${unsure}${folded(
      'cost-detail',
      'What today used',
      `<div class="blocks">${allowance.map((r) => blockHtml({ label: r.label, value: pct(r.share), state: r.share >= 0.8 ? 'watch' : 'normal', word: `of ${num(r.limit)}` }, meter(r.share))).join('')}${blockHtml(
        { label: 'Durable Object requests, one per message', value: pct(each), state: each >= 0.8 ? 'watch' : 'normal', word: `of ${num(FREE_DAILY.doRequests)}` },
        meter(each),
      )}${blockHtml({ label: 'Failed today', value: num(errors), state: errors > 0 ? 'watch' : 'normal', word: errors > 0 ? 'Look' : 'None' })}</div><p class="note">Twenty messages from devices count as one request when Cloudflare bills them. Its dashboard counts every message. Cloudflare doesn't say which way the free limit counts, so both are shown; failures climbing past 100% would tell.</p>${costNote}`,
    )}`;
  }
  const now$ = paidCost(sofar);
  const end$ = paidCost(projected);
  const extra = (usage: number) => usage >= 0.005;
  const fullest = end$.lines.reduce((a, b) => (b.used / b.included > a.used / a.included ? b : a));
  const say = extra(now$.usage)
    ? `That's the ${money(5)} plan and ${money(now$.usage)} of use beyond it.`
    : extra(end$.usage)
      ? `So far that's only the ${money(5)} plan. At this rate, ${monthName} adds ${money(end$.usage)} of use beyond it.`
      : `That's only the ${money(5)} plan. At this rate, ${monthName} stays inside it, using at most ${pct(fullest.used / fullest.included)} of any allowance.`;
  return `${head}<div class="blocks">${[
    blockHtml({ label: 'So far this month', value: money(now$.withFee), state: extra(now$.usage) ? 'watch' : 'good', word: extra(now$.usage) ? 'Plan and use' : 'Plan only' }),
    blockHtml({ label: `Expected for ${monthName}`, value: money(end$.withFee), state: extra(end$.usage) ? 'watch' : 'good', word: extra(end$.usage) ? 'Past the plan' : 'Within the plan' }),
  ].join('')}</div><p class="say">${say}</p>${folded(
    'cost-detail',
    'How much of the plan is used',
    `<p class="note">How much of what the plan includes ${monthName} is heading for. Only use past 100% costs extra.</p><div class="blocks">${end$.lines
      .map((l) => blockHtml({ label: l.label, value: pct(l.used / l.included), state: l.used / l.included >= 0.8 ? 'watch' : 'normal', word: `of ${num(l.included)}` }, meter(l.used / l.included)))
      .join('')}</div><p class="note">Twenty messages from devices count as one Durable Object request, as Cloudflare bills them. Today would have used ${pct(busiest.share)} of the free plan's fullest daily allowance.</p>${costNote}`,
  )}`;
}

const costNote = `<p class="note">Worked out from Cloudflare's published prices, not read from the invoice. Days are UTC. Other currencies use the European Central Bank's daily rates.</p>`;

function byDay(days: DayUsage[]): string {
  if (days.length <= 1) return '';
  const rows = [...days]
    .reverse()
    .map((d) => {
      const t = totals(d.functions);
      const opened = d.functions.filter((f) => f.kind === 'worker').reduce((n, f) => n + f.requests, 0);
      return `<div class="row"><div>${new Date(`${d.date}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })}<small>${num(opened)} connections · ${bytes(t.bytesOut)} sent</small></div><div class="v">${minutes(t.doGbSeconds)} awake</div></div>`;
    })
    .join('');
  return `<h2>By day</h2><div class="list">${rows}</div>`;
}


export const PERIODS: { id: Period; label: string }[] = [
  { id: 'today', label: 'Today' },
  { id: '7d', label: 'Last 7 days' },
  { id: 'month', label: 'This month' },
];

function periods(period: Period): string {
  return `<nav>${PERIODS.map((p) => `<button type="button" data-period="${p.id}"${p.id === period ? ' aria-pressed="true"' : ' aria-pressed="false"'}>${p.label}</button>`).join('')}</nav>`;
}

export function header(email: string | undefined): string {
  return `<h1>Workspace Operations</h1><div class="who">${email ? `Signed in as ${esc(email)}` : '&nbsp;'}</div>`;
}

/** The whole page for `period` and `plan`, from `data`. */
export function view(data: Data, period: Period, plan: Plan): string {
  const now = new Date(data.now);
  const month = rangeFor('month', now);
  const range = rangeFor(period, now);
  const inPeriod = data.days.filter((d) => d.date >= range.start && d.date <= range.end);
  const inMonth = data.days.filter((d) => d.date >= month.start);
  const today = data.days.find((d) => d.date === month.end);
  const fns = sumByFunction(inPeriod);
  const kept = data.relay.filter((d) => d.day >= range.start && d.day <= range.end);
  const blocks = glance(sumTotals(kept.map((d) => d.totals)));
  const since = kept.length > 0 ? '' : '<p class="note">The relay started keeping these counts on 20 Nov 2026, so earlier days have none.</p>';
  const dated = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const time = now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const ever = data.allTime ?? (data.relay[0] ? { since: data.relay[0].day, totals: sumTotals(data.relay.map((d) => d.totals)) } : undefined);
  const section = (title: string, b: Block[], note: string) =>
    `<h2>${title}</h2><div class="blocks">${b.map((x) => blockHtml(x)).join('')}</div>${meanings(b)}<p class="note">${note}</p>`;
  const nowHtml = data.active ? section('Connected now', nowBlocks(data.active), `At ${time}. Reload for the latest.`) : '';
  const everHtml = ever ? section('All time', allTimeBlocks(ever.totals), data.allTime ? `Since ${dated(ever.since)}, when the relay started counting.` : `Since ${dated(ever.since)}, the oldest day the relay has kept.`) : '';
  return `${header(data.email)}${costSection(inMonth, today, plan, now)}${nowHtml}${everHtml}<h2>Relay</h2>${periods(period)}<div class="blocks">${blocks.map((b: Block) => blockHtml(b)).join('')}</div>${meanings(blocks)}${since}
${folded('behind', 'The numbers behind it', `${tiles(fns)}<h2>By service</h2>${serviceCards(fns)}${byDay(inPeriod)}`)}`;
}

export function problem(email: string | undefined, message: string): string {
  return `${header(email)}<p class="err">${message}</p>`;
}
