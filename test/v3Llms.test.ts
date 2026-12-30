import { test } from "node:test";
import assert from "node:assert/strict";
import { renderV3LlmsTxt } from "../src/v3Llms.js";
import type { V3ScanFile, V3ScanGauge } from "../src/v3.js";

const g = (sym: string, weight: number, fees: number, extra: Partial<V3ScanGauge> = {}): V3ScanGauge =>
  ({
    chain: "base", gauge: "0x1", pool: "0x2", weight, feesUsdPerDay: fees, fees24hUsdPerDay: fees,
    incentivesUsdPerDay: 0, usdPerDayPer10k: null, symbol0: sym, symbol1: "USDC", kind: "CL100", ...extra,
  }) as V3ScanGauge;

const scan = (gauges: V3ScanGauge[]): V3ScanFile => ({
  checkedAt: "2026-10-24T18:47:00.000Z", chain: "all", status: "live", windowHours: 66.4, gauges,
  chains: { base: { status: "live", windowHours: 66.4, gauges: gauges.length }, arc: { status: "live", windowHours: 66.4, gauges: 0 } },
});

test("llms.txt ranks pools of 100k+ sAERO by what 10,000 sAERO earns after dilution", () => {
  const txt = renderV3LlmsTxt(scan([g("SMALL", 50_000, 1000), g("LOW", 990_000, 100), g("HIGH", 190_000, 100)]));
  assert.doesNotMatch(txt, /SMALL\/USDC/);
  assert.ok(txt.indexOf("HIGH/USDC") < txt.indexOf("LOW/USDC"));
  assert.match(txt, /- HIGH\/USDC \(CL, Base\): about \$5\.00 a day for 10,000 sAERO/);
  assert.match(txt, /on 2 networks: 2026-10-24T18:47:00\.000Z/);
  assert.match(txt, /over the last 66 h/);
});

test("llms.txt lists steady pools only once there is history, and says so before", () => {
  assert.match(renderV3LlmsTxt(scan([g("HIGH", 190_000, 100)])), /Not enough hourly history yet/);
  const steady = g("CALM", 190_000, 100, { steady: { held: 30, of: 30, avgPer10k: 5.2, minPer10k: 4.1 } });
  const spiky = g("JUMPY", 190_000, 100, { steady: { held: 10, of: 30, avgPer10k: 9, minPer10k: 0.1 } });
  const txt = renderV3LlmsTxt(scan([steady, spiky]));
  assert.match(txt, /- CALM\/USDC \(CL, Base\): \$5\.00 a day now, average \$5\.20, lowest hour \$4\.10, held up 30 of 30 hours/);
  assert.doesNotMatch(txt.split("## Steadiest pools")[1], /JUMPY/);
});

test("llms.txt steadiest pools use the same pay as the page: window fees, not the last 24 h", () => {
  const st = { held: 30, of: 30, avgPer10k: 5, minPer10k: 4 };
  const hot24 = g("HOT", 190_000, 40, { fees24hUsdPerDay: 400, steady: st });
  const even = g("EVEN", 190_000, 100, { fees24hUsdPerDay: 10, steady: st });
  const part = renderV3LlmsTxt(scan([hot24, even])).split("## Steadiest pools")[1];
  assert.ok(part.indexOf("EVEN/USDC") < part.indexOf("HOT/USDC"));
  assert.match(part, /- EVEN\/USDC \(CL, Base\): \$5\.00 a day now/);
  assert.match(part, /- HOT\/USDC \(CL, Base\): \$2\.00 a day now/);
});

test("llms.txt says plainly when no pool qualifies for the best-pools list", () => {
  const txt = renderV3LlmsTxt(scan([g("SMALL", 50_000, 1000)])); // under 100,000 sAERO: filtered out
  const part = txt.split("## Best pools")[1].split("##")[0];
  assert.match(part, /No pool with at least 100,000 sAERO paid anything in this scan\. Open the page for the live view\./);
});

test("llms.txt counts one live network with singular grammar, and formats a $1,000+ pool without decimals", () => {
  const big = g("BIG", 100_000, 20_000); // per10k ≈ $1,818, well past usd()'s $1,000 cutoff
  const txt = renderV3LlmsTxt({ ...scan([big]), chains: { base: { status: "live", windowHours: 66.4, gauges: 1 } } });
  assert.match(txt, /on 1 network:/);
  assert.doesNotMatch(txt, /on 1 networks:/);
  assert.match(txt, /- BIG\/USDC \(CL, Base\): about \$1,818 a day for 10,000 sAERO — fees \$20,000\/day/);
});

test("llms.txt falls back to the pool address and a bare \"?\" when a pool has no symbols or kind", () => {
  const bare = g("IGNORED", 190_000, 100, { symbol0: undefined, symbol1: undefined, kind: undefined, pool: "0xabc123" as `0x${string}` });
  const txt = renderV3LlmsTxt(scan([bare]));
  assert.match(txt, /- 0xabc123 \(\?, Base\): about \$5\.00 a day/);
});

test("llms.txt writes an exactly-zero fee or incentive as \"$0\", not \"$0.00\", matching the CLI and the page", () => {
  // No fee sweep yet (feesUsdPerDay 0) behind a live incentive program — the common
  // case right after an incentive starts — and the reverse: fees with no incentive.
  const incentiveOnly = g("NEWPOOL", 190_000, 0, { incentivesUsdPerDay: 50 });
  const txt = renderV3LlmsTxt(scan([incentiveOnly]));
  assert.match(txt, /fees \$0\/day, incentives \$50\.00\/day/);
  assert.doesNotMatch(txt, /\$0\.00/);
});
