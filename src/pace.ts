import type { V3HistoryFile } from "./v3History.js";

/**
 * How often moving pays, recounted at every scan from the hourly history.
 *
 * The page used to carry fixed figures from a backtest made before Aero launched
 * ("every 47 h earns 1.7x moving weekly"). They stayed on the page after Aero's
 * own data stopped agreeing, so nothing here is typed in by hand any more.
 *
 * For every hour a 14-day stretch can start at, 10,000 sAERO follows the radar's
 * saved pick and looks again every 47 h, 4 days, 7 days or 14 days. A sample is
 * the last 24 h of fees, so it is read 12 h later to centre it on its hour. A
 * pool missing from a scan (under 100,000 sAERO, or its network didn't answer)
 * keeps its last known figure. Move-in fees are today's.
 */
export const PACE_STRETCH_HOURS = 14 * 24;
export const PACE_STEPS = [47, 96, 168, 336] as const;
const CENTRE_HOURS = 12;
/** Fewer starts than this (two days of them) say too little. */
const MIN_STARTS = 48;
const HOUR = 3_600_000;

export interface MovePace {
  /** Days of history behind the figures. */
  days: number;
  /** 14-day stretches counted. */
  starts: number;
  /** Earnings against moving weekly, keyed by hours between moves. */
  vsWeekly: Record<string, number>;
  /** Median share of the shown daily figure that the radar's pick pays a day later. */
  nextDay: number | null;
}

export function movePace(h: V3HistoryFile, moveCostUsd: Record<string, { usd: number }> = {}): MovePace | null {
  const at = h.at.map((t) => Date.parse(t));
  if (at.length < 2 || !h.picks) return null;
  const t0 = at[0];
  const n = Math.floor((at[at.length - 1] - t0) / HOUR);
  // Latest sample at or before each hour, so a late scan never reads the future.
  const idx: number[] = [];
  for (let i = 0, j = 0; i <= n; i++) {
    while (j + 1 < at.length && at[j + 1] <= t0 + i * HOUR) j++;
    idx.push(j);
  }
  const starts = n - CENTRE_HOURS - PACE_STRETCH_HOURS + 1;
  if (starts < MIN_STARTS) return null;

  // Running totals per pool: what it paid from hour 0 to hour i.
  const totals = new Map<string, number[]>();
  const total = (pool: string): number[] => {
    let c = totals.get(pool);
    if (!c) {
      c = [0];
      let last = 0;
      for (let i = 0; i <= n; i++) {
        last = h.pools[pool]?.[idx[i]] ?? last;
        c.push(c[i] + last / 24);
      }
      totals.set(pool, c);
    }
    return c;
  };

  const sums = PACE_STEPS.map((step) => {
    let sum = 0;
    for (let s = 0; s < starts; s++) {
      let held: string | null = null;
      for (let t = s; t < s + PACE_STRETCH_HOURS; t += step) {
        const pool: string | null = h.picks![idx[t]]?.pool ?? held;
        if (!pool) continue;
        if (pool !== held) sum -= moveCostUsd[pool.split(":")[0]]?.usd ?? 0;
        held = pool;
        const c = total(pool);
        sum += c[Math.min(s + PACE_STRETCH_HOURS, t + step) + CENTRE_HOURS] - c[t + CENTRE_HOURS];
      }
    }
    return sum;
  });
  const weekly = sums[PACE_STEPS.indexOf(168)];
  if (!(weekly > 0)) return null;

  const kept: number[] = [];
  for (let i = 0; i + 24 <= n; i++) {
    const pick = h.picks[idx[i]];
    const later = pick && h.pools[pick.pool]?.[idx[i + 24]];
    if (pick && pick.per10k > 0 && later != null) kept.push(later / pick.per10k);
  }
  kept.sort((a, b) => a - b);
  const round = (x: number) => Math.round(x * 100) / 100;
  return {
    days: Math.round(n / 24),
    starts,
    vsWeekly: Object.fromEntries(PACE_STEPS.map((step, i) => [String(step), round(sums[i] / weekly)])),
    nextDay: kept.length ? round(kept[Math.floor(kept.length / 2)]) : null,
  };
}
