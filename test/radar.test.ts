import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  dilutedPerDay,
  evenPercents,
  fetchScan,
  FETCH_SCAN_RETRY_COUNT,
  moveInCost,
  normalizeChainKey,
  paybackText,
  poolName,
  poolToJson,
  rankPools,
  scanAgeHours,
  splitAllocation,
  splitAllocationWithMoveCost,
  splitToText,
  steadyPools,
  steadySplitWithMoveCost,
  trendOf,
  MAX_POOLS,
} from "../src/radar.js";
import type { V3ScanFile, V3ScanGauge } from "../src/v3.js";

const SCAN_ATTEMPTS = FETCH_SCAN_RETRY_COUNT + 1;

const originalFetch = global.fetch;
const originalSetTimeout = global.setTimeout;
afterEach(() => {
  global.fetch = originalFetch;
  global.setTimeout = originalSetTimeout;
});

/**
 * Fires a `setTimeout` callback on the next microtask instead of waiting out
 * its real delay, the same helper test/topAllocators.test.ts and
 * test/prices.test.ts use for their own retry delays — so a test that drives
 * fetchScan through every retry doesn't burn real wall-clock time.
 */
function stubSetTimeoutToFireImmediately() {
  global.setTimeout = ((fn: (...args: unknown[]) => void, _delay?: number, ...args: unknown[]) => {
    queueMicrotask(() => fn(...args));
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
}

const g = (sym: string, weight: number, fees: number, extra: Partial<V3ScanGauge> = {}): V3ScanGauge =>
  ({
    chain: "base", gauge: `0x${sym}`, pool: "0x2", weight, feesUsdPerDay: fees, fees24hUsdPerDay: fees,
    incentivesUsdPerDay: 0, usdPerDayPer10k: null, symbol0: sym, symbol1: "USDC", kind: "CL100", ...extra,
  }) as V3ScanGauge;

const scan = (gauges: V3ScanGauge[], windowHours = 66.4): V3ScanFile => ({
  checkedAt: "2026-10-25T16:47:00.000Z", chain: "all", status: "live", windowHours, gauges,
});

test("normalizeChainKey trims and lowercases, and rejects an unknown network", () => {
  assert.equal(normalizeChainKey("Arbitrum"), "arbitrum");
  assert.equal(normalizeChainKey(" base\n"), "base");
  assert.equal(normalizeChainKey("ROBINHOOD"), "robinhood");
  assert.equal(normalizeChainKey("eth"), undefined);
  assert.equal(normalizeChainKey(""), undefined);
});

test("dilutedPerDay counts the user's own stake in the pool", () => {
  assert.equal(dilutedPerDay(100, 90_000, 10_000), 10);
  assert.equal(dilutedPerDay(100, 90_000, 0), 0);
});

test("rankPools leaves out pools under 100k sAERO or paying nothing, and ranks after dilution", () => {
  const ranked = rankPools(scan([g("SMALL", 50_000, 1000), g("ZERO", 500_000, 0), g("LOW", 990_000, 100), g("HIGH", 190_000, 100)]), 10_000);
  assert.deepEqual(ranked.map((r) => r.gauge.symbol0), ["HIGH", "LOW"]);
  assert.equal(ranked[0].mine, 5);
});

test("rankPools filters by network", () => {
  const s = scan([g("A", 200_000, 10), g("B", 200_000, 50, { chain: "optimism" })]);
  assert.deepEqual(rankPools(s, 10_000, "optimism").map((r) => r.gauge.symbol0), ["B"]);
  assert.equal(rankPools(s, 10_000).length, 2);
});

test("incentives count toward what a pool pays", () => {
  const ranked = rankPools(scan([g("FEES", 190_000, 100), g("INC", 190_000, 0, { incentivesUsdPerDay: 300 })]), 10_000);
  assert.equal(ranked[0].gauge.symbol0, "INC");
});

test("splitAllocation keeps a small stake in the best pool", () => {
  const s = scan([g("HIGH", 190_000, 100), g("LOW", 990_000, 100)]);
  const split = splitAllocation(rankPools(s, 1_000).map((r) => r.gauge), 1_000);
  assert.equal(split.length, 1);
  assert.equal(split[0].gauge.symbol0, "HIGH");
  assert.equal(split[0].share, 1);
});

test("splitAllocation spreads a large stake, in 5% steps over at most 3 pools, totalling 100%", () => {
  const pools = [g("A", 100_000, 100), g("B", 100_000, 95), g("C", 100_000, 90), g("D", 100_000, 85)];
  const amount = 1_000_000;
  const split = splitAllocation(rankPools(scan(pools), amount).map((r) => r.gauge), amount);
  assert.ok(split.length > 1 && split.length <= MAX_POOLS);
  for (const s of split) assert.equal(Math.round(s.share * 100) % 5, 0);
  assert.equal(Math.round(split.reduce((a, s) => a + s.share, 0) * 100), 100);
  // Spreading beats putting it all in the top pool.
  const all = dilutedPerDay(100, 100_000, amount);
  assert.ok(split.reduce((a, s) => a + s.perDay, 0) > all);
});

test("splitAllocation returns nothing for no amount or no pools", () => {
  assert.deepEqual(splitAllocation([g("A", 200_000, 10)], 0), []);
  assert.deepEqual(splitAllocation([], 10_000), []);
});

test("splitAllocationWithMoveCost drops a network whose share wouldn't earn back its move-in fee, falling back to Base", () => {
  const base = g("BASE", 190_000, 50);
  const opt = g("OPT", 190_000, 60, { chain: "optimism" });
  const pools = rankPools(scan([base, opt]), 1_000).map((r) => r.gauge);
  const split = splitAllocationWithMoveCost(pools, 1_000, { optimism: { usd: 1, samples: 10 } });
  assert.deepEqual(split.map((s) => s.gauge.symbol0), ["BASE"]);
});

test("splitAllocationWithMoveCost leaves a network out entirely when the scan has no fee for it yet", () => {
  const base = g("BASE", 190_000, 50);
  const opt = g("OPT", 190_000, 60, { chain: "optimism" });
  const pools = rankPools(scan([base, opt]), 1_000).map((r) => r.gauge);
  assert.deepEqual(splitAllocationWithMoveCost(pools, 1_000, undefined).map((s) => s.gauge.symbol0), ["BASE"]);
  assert.deepEqual(splitAllocationWithMoveCost(pools, 1_000, {}).map((s) => s.gauge.symbol0), ["BASE"]);
});

test("splitAllocationWithMoveCost keeps a network whose share does earn back its fee", () => {
  const base = g("BASE", 100_000, 10);
  const opt = g("OPT", 100_000, 10, { chain: "optimism" });
  const pools = rankPools(scan([base, opt]), 200_000).map((r) => r.gauge);
  const split = splitAllocationWithMoveCost(pools, 200_000, { optimism: { usd: 0.01, samples: 10 } });
  assert.ok(split.some((s) => s.gauge.symbol0 === "OPT"));
});

test("splitAllocationWithMoveCost returns nothing once every reachable network is excluded", () => {
  const opt = g("OPT", 190_000, 60, { chain: "optimism" });
  assert.deepEqual(splitAllocationWithMoveCost([opt], 1_000, { optimism: { usd: 1000, samples: 10 } }), []);
});

test("evenPercents gives the first pools any leftover percentage points", () => {
  assert.deepEqual(evenPercents(0), []);
  assert.deepEqual(evenPercents(1), [100]);
  assert.deepEqual(evenPercents(2), [50, 50]);
  assert.deepEqual(evenPercents(3), [34, 33, 33]);
});

test("steadySplitWithMoveCost picks the three highest minimums and splits 34/33/33", () => {
  const st = { held: 18, of: 24, avgPer10k: 5, minPer10k: 1 };
  const pools = [
    g("A", 190_000, 100, { steady: st }),
    g("B", 190_000, 90, { steady: { ...st, minPer10k: 3 } }),
    g("C", 190_000, 80, { steady: { ...st, minPer10k: 2 } }),
    g("D", 190_000, 70, { steady: { ...st, minPer10k: 4 } }),
  ];
  const { split, steady } = steadySplitWithMoveCost(pools, 10_000, undefined);
  assert.equal(steady, true);
  assert.deepEqual(split.map((s) => s.gauge.symbol0), ["D", "B", "C"]);
  assert.deepEqual(split.map((s) => s.share), [0.34, 0.33, 0.33]);
  assert.deepEqual(split.map((s) => s.amount), [3400, 3300, 3300]);
  assert.deepEqual(split.map((s) => s.perDay), [
    dilutedPerDay(70, 190_000, 3400),
    dilutedPerDay(90, 190_000, 3300),
    dilutedPerDay(80, 190_000, 3300),
  ]);
});

test("steadySplitWithMoveCost leaves a hot non-steady pool out of a steady split", () => {
  const calm = g("CALM", 190_000, 50, { steady: { held: 24, of: 24, avgPer10k: 3, minPer10k: 2 } });
  const hot = g("HOT", 190_000, 500, { steady: { held: 17, of: 24, avgPer10k: 10, minPer10k: 4 } });
  const { split, steady } = steadySplitWithMoveCost([hot, calm], 10_000, undefined);
  assert.equal(steady, true);
  assert.deepEqual(split.map((s) => [s.gauge.symbol0, s.share]), [["CALM", 1]]);
});

test("steadySplitWithMoveCost skips a network whose 33% share would not earn its fee in 47 h", () => {
  const st = { held: 24, of: 24, avgPer10k: 5, minPer10k: 3 };
  const opt = g("OPT", 190_000, 100, { chain: "optimism", steady: st });
  const base = g("BASE", 190_000, 90, { steady: { ...st, minPer10k: 2 } });
  const { split, steady } = steadySplitWithMoveCost([opt, base], 10_000, { optimism: { usd: 4, samples: 10 } });
  assert.equal(steady, true);
  assert.deepEqual(split.map((s) => s.gauge.symbol0), ["BASE"]);
});

test("steadySplitWithMoveCost skips a steady pool on a network with an unknown fee", () => {
  const st = { held: 24, of: 24, avgPer10k: 5, minPer10k: 3 };
  const eth = g("ETH", 190_000, 500, { chain: "ethereum", steady: st });
  const base = g("BASE", 190_000, 50, { steady: { ...st, minPer10k: 2 } });
  const { split, steady } = steadySplitWithMoveCost([eth, base], 10_000, {});
  assert.equal(steady, true);
  assert.deepEqual(split.map((s) => s.gauge.symbol0), ["BASE"]);
});

test("steadySplitWithMoveCost falls back to greedy and drops a network that loses on the split", () => {
  const base = g("BASE", 100_000, 10);
  const opt = g("OPT", 100_000, 10, { chain: "optimism" });
  const amount = 200_000;
  // Optimism earns over $11 with the full stake and under $11 with half.
  const result = steadySplitWithMoveCost([base, opt], amount, { optimism: { usd: 11, samples: 10 } });
  assert.deepEqual(result, { split: splitAllocation([base], amount), steady: false });
});

test("steadySplitWithMoveCost keeps a network whose pools only pay back their fee once split between them", () => {
  // Each pool alone, given the full amount, earns less than the fee back over the
  // 47 h hold (dilutedPerDay's diminishing returns): 10 * 100,000 / 110,000 = 9.09/day,
  // *47h = $17.80 < $30 fee. Splitting the amount 50/50 between the two dilutes each
  // pool less, so the combined total clears the fee: 2 * (10 * 50,000 / 60,000) =
  // $16.67/day, *47h = $32.64 > $30. A pre-filter that tests each pool alone at the
  // full amount would exclude both and drop optimism from the split entirely, even
  // though splitting between them is exactly what makes the network worth moving to.
  const a = g("A", 10_000, 10, { chain: "optimism" });
  const b = g("B", 10_000, 10, { chain: "optimism" });
  const amount = 100_000;
  const { split, steady } = steadySplitWithMoveCost([a, b], amount, { optimism: { usd: 30, samples: 10 } });
  assert.equal(steady, false);
  assert.deepEqual(
    split.map((s) => [s.gauge.symbol0, s.amount]).sort(),
    [["A", 50_000], ["B", 50_000]],
  );
});

test("trendOf says new under 36 h of data, then compares the last 24 h with the window", () => {
  assert.equal(trendOf(g("A", 1, 10, { fees24hUsdPerDay: 20 }), 30).label, "new");
  assert.equal(trendOf(g("A", 1, 10, { fees24hUsdPerDay: 20 }), 66).label, "rising");
  assert.equal(trendOf(g("A", 1, 10, { fees24hUsdPerDay: 5 }), 66).label, "cooling");
  assert.equal(trendOf(g("A", 1, 10, { fees24hUsdPerDay: 10.5 }), 66).label, "steady");
});

test("steadyPools keeps pools that held up and ranks them by the last 24 h", () => {
  const calm = g("CALM", 190_000, 100, { steady: { held: 30, of: 30, avgPer10k: 5.2, minPer10k: 4.1 } });
  const jumpy = g("JUMPY", 190_000, 500, { steady: { held: 10, of: 30, avgPer10k: 9, minPer10k: 0.1 } });
  const none = g("NONE", 190_000, 500);
  assert.deepEqual(steadyPools(scan([calm, jumpy, none]), 10_000).map((r) => r.gauge.symbol0), ["CALM"]);
});

test("poolName falls back to a short address without symbols", () => {
  assert.equal(poolName({ pool: "0x1234567890abcdef1234567890abcdef12345678" }), "0x1234…5678");
});

test("splitToText names pool, type, network and percent per line", () => {
  const split = splitAllocation([g("HIGH", 190_000, 100, { chain: "optimism" })], 1_000);
  assert.equal(splitToText(split), "HIGH/USDC (CL100, OP Mainnet) 100%");
});

test("scanAgeHours measures from checkedAt", () => {
  assert.equal(scanAgeHours({ checkedAt: "2026-10-25T16:00:00.000Z" }, Date.parse("2026-10-25T18:00:00.000Z")), 2);
});

test("fetchScan returns the parsed scan on a successful, live response", async () => {
  const file = scan([g("AAA", 200_000, 50)]);
  global.fetch = (async () => ({ ok: true, json: async () => file })) as unknown as typeof fetch;

  assert.deepEqual(await fetchScan("https://example.test/v3.json"), file);
});

test("fetchScan throws a clear error naming the URL when the network request itself fails, after retrying", async () => {
  stubSetTimeoutToFireImmediately();
  let calls = 0;
  global.fetch = (async () => {
    calls++;
    throw new TypeError("fetch failed");
  }) as unknown as typeof fetch;

  await assert.rejects(
    () => fetchScan("https://example.test/v3.json"),
    /Could not reach the Aero scan at https:\/\/example\.test\/v3\.json \(fetch failed\)/,
  );
  assert.equal(calls, SCAN_ATTEMPTS, "an unrecoverable network failure should be retried before giving up");
});

test("fetchScan throws a clear error on a non-ok HTTP response, after retrying", async () => {
  stubSetTimeoutToFireImmediately();
  let calls = 0;
  global.fetch = (async () => {
    calls++;
    return { ok: false, status: 503 };
  }) as unknown as typeof fetch;

  await assert.rejects(
    () => fetchScan("https://example.test/v3.json"),
    /Could not load the Aero scan from https:\/\/example\.test\/v3\.json \(HTTP 503\)/,
  );
  assert.equal(calls, SCAN_ATTEMPTS, "a non-ok response should be retried before giving up");
});

test("fetchScan throws a clear error when the response isn't valid JSON, after retrying", async () => {
  stubSetTimeoutToFireImmediately();
  let calls = 0;
  global.fetch = (async () => {
    calls++;
    return {
      ok: true,
      json: async () => {
        throw new SyntaxError("Unexpected token '<', \"<!doctype \"... is not valid JSON");
      },
    };
  }) as unknown as typeof fetch;

  await assert.rejects(
    () => fetchScan("https://example.test/v3.json"),
    /The Aero scan at https:\/\/example\.test\/v3\.json did not return valid JSON \(Unexpected token/,
  );
  assert.equal(calls, SCAN_ATTEMPTS, "a response that fails to parse as JSON should be retried before giving up");
});

test("fetchScan recovers if the fetch fails once and then succeeds", async () => {
  stubSetTimeoutToFireImmediately();
  const file = scan([g("AAA", 200_000, 50)]);
  let calls = 0;
  global.fetch = (async () => {
    calls++;
    if (calls === 1) throw new Error("transient network blip");
    return { ok: true, json: async () => file };
  }) as unknown as typeof fetch;

  assert.deepEqual(await fetchScan("https://example.test/v3.json"), file);
  assert.equal(calls, 2, "should have retried once and succeeded, not given up after the first failure");
});

test("fetchScan throws when the scan isn't live, so a bad publish doesn't rank stale/empty data — and does not retry a scan it successfully read", async () => {
  const notLive = { ...scan([g("AAA", 200_000, 50)]), status: "stale" };
  let calls = 0;
  global.fetch = (async () => {
    calls++;
    return { ok: true, json: async () => notLive };
  }) as unknown as typeof fetch;

  await assert.rejects(() => fetchScan("https://example.test/v3.json"), /has no live pools \(status: stale\)/);
  assert.equal(calls, 1, "a scan that was read fine but isn't live is a publish problem, not a fetch one — retrying it wouldn't help");
});

test("fetchScan throws when the scan has no gauges", async () => {
  const empty = { ...scan([]), status: "live" };
  global.fetch = (async () => ({ ok: true, json: async () => empty })) as unknown as typeof fetch;

  await assert.rejects(() => fetchScan("https://example.test/v3.json"), /has no live pools/);
});

test("poolToJson: shapes the pool for the CLI's --json and the MCP tools, trend and steady included", () => {
  const steady = g("CALM", 190_000, 40, { incentivesUsdPerDay: 10, fees24hUsdPerDay: 55, steady: { held: 25, of: 30, avgPer10k: 5, minPer10k: 3 } });
  assert.deepEqual(poolToJson(steady, 66, 10_000), {
    pool: "CALM/USDC",
    kind: "CL100",
    chain: "base",
    poolAddress: "0x2",
    gauge: "0xCALM",
    yourUsdPerDay: dilutedPerDay(50, 190_000, 10_000),
    poolFeesUsdPerDay: 40,
    poolFees24hUsdPerDay: 55,
    poolIncentivesUsdPerDay: 10,
    allocatedSAero: 190_000,
    trend: "rising",
    trendChange: 55 / 40 - 1,
    steady: { held: 25, of: 30, avgPer10k: 5, minPer10k: 3 },
    partial: false,
  });
});

test("poolToJson: a missing kind is null rather than undefined; a pool without a week of history has no steady", () => {
  const bare = g("BARE", 190_000, 10, { kind: undefined });
  const json = poolToJson(bare, 66, 10_000);
  assert.equal(json.kind, null);
  assert.equal(json.steady, null);
});

// v3.ts's v3GaugeYield sets this when some of a gauge's fees/incentives came in
// a token DefiLlama has no price for yet, so its figures understate what it
// actually pays — poolToJson must pass that through rather than drop it, and
// as a real `false`/`true` rather than `undefined` so JSON.stringify doesn't
// silently omit the key for the common (non-partial) case.
test("poolToJson: passes partial through as a real boolean, true when set and false when unset", () => {
  const partial = g("THIN", 190_000, 10, { partial: true });
  assert.equal(poolToJson(partial, 66, 10_000).partial, true);
  const whole = g("WHOLE", 190_000, 10);
  assert.equal(poolToJson(whole, 66, 10_000).partial, false);
});

test("moveInCost: free on Base, one fee per network outside it however many of its pools are in the split", () => {
  const onBase = [{ gauge: g("A", 200_000, 10) }];
  assert.deepEqual(moveInCost(onBase, { moveCostUsd: {} }), { usd: 0, chains: [] });

  const twoOnOptimism = [{ gauge: g("A", 200_000, 10, { chain: "optimism" }) }, { gauge: g("B", 200_000, 10, { chain: "optimism" }) }];
  assert.deepEqual(moveInCost(twoOnOptimism, { moveCostUsd: { optimism: { usd: 0.7, samples: 10 } } }), { usd: 0.7, chains: ["optimism"] });

  const twoNetworks = [{ gauge: g("A", 200_000, 10, { chain: "optimism" }) }, { gauge: g("B", 200_000, 10, { chain: "arbitrum" }) }];
  assert.deepEqual(
    moveInCost(twoNetworks, { moveCostUsd: { optimism: { usd: 0.7, samples: 10 }, arbitrum: { usd: 0.55, samples: 10 } } }),
    { usd: 1.25, chains: ["optimism", "arbitrum"] },
  );
});

test("moveInCost: null when the scan has no fee yet for a network the split reaches", () => {
  const onArbitrum = [{ gauge: g("A", 200_000, 10, { chain: "arbitrum" }) }];
  assert.equal(moveInCost(onArbitrum, { moveCostUsd: {} }), null);
  assert.equal(moveInCost(onArbitrum, {}), null);
});

test("paybackText: under an hour, whole hours under two days, otherwise days; empty when nothing is earned", () => {
  assert.equal(paybackText(1, 30), "under 1 h");
  assert.equal(paybackText(10, 30), "8 h");
  assert.equal(paybackText(100, 30), "3.3 days");
  assert.equal(paybackText(10, 0), "");
});

test("steadyPools: same pay and order as rankPools and the page (window fees, not the last 24 h)", () => {
  const st = { held: 30, of: 30, avgPer10k: 5, minPer10k: 4 };
  const hot24 = g("HOT", 190_000, 40, { fees24hUsdPerDay: 400, steady: st });
  const even = g("EVEN", 190_000, 100, { fees24hUsdPerDay: 10, steady: st });
  const dry = g("DRY", 190_000, 0, { fees24hUsdPerDay: 50, steady: st });
  const s = steadyPools(scan([hot24, even, dry]), 10_000);
  assert.deepEqual(s.map((r) => r.gauge.symbol0), ["EVEN", "HOT"]);
  assert.equal(s[0].mine, dilutedPerDay(100, 190_000, 10_000));
  assert.deepEqual(s.map((r) => r.mine), rankPools(scan([hot24, even]), 10_000).map((r) => r.mine));
});
