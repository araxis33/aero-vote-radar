import { test } from "node:test";
import assert from "node:assert/strict";
import { movePace } from "../src/pace.js";
import type { V3HistoryFile } from "../src/v3History.js";

const T0 = Date.parse("2026-11-26T00:00:00.000Z");
const hist = (hours: number, pools: Record<string, (i: number) => number | null>, pick: (i: number) => string): V3HistoryFile => {
  const ix = Array.from({ length: hours }, (_, i) => i);
  return {
    at: ix.map((i) => new Date(T0 + i * 3_600_000).toISOString()),
    pools: Object.fromEntries(Object.entries(pools).map(([k, f]) => [k, ix.map(f)])),
    picks: ix.map((i) => ({ pool: pick(i), per10k: pools[pick(i)](i) ?? 0 })),
  };
};

test("a pool that pays the same every hour makes every pace equal", () => {
  const p = movePace(hist(720, { "base:a": () => 3 }, () => "base:a"))!;
  assert.deepEqual(p.vsWeekly, { 47: 1, 96: 1, 168: 1, 336: 1 });
  assert.equal(p.nextDay, 1);
  assert.equal(p.days, 30);
});

test("moving often wins when the best pool changes every five days", () => {
  const hot = (k: number) => (i: number) => (Math.floor(i / 120) % 2 === k ? 5 : 1);
  const p = movePace(hist(720, { "base:a": hot(0), "base:b": hot(1) }, (i) => (Math.floor(i / 120) % 2 === 0 ? "base:a" : "base:b")))!;
  assert.ok(p.vsWeekly[47] > 1.2, String(p.vsWeekly[47]));
});

test("move-in fees count against moving", () => {
  const flat = { "ink:a": () => 1, "ethereum:b": () => 1 };
  const h = hist(720, flat, (i) => (Math.floor(i / 47) % 2 ? "ink:a" : "ethereum:b"));
  assert.equal(movePace(h)!.vsWeekly[47], 1);
  assert.ok(movePace(h, { ink: { usd: 1 }, ethereum: { usd: 1 } })!.vsWeekly[47] < 0.8);
});

test("a pool missing from some scans keeps its last figure", () => {
  const p = movePace(hist(720, { "base:a": (i) => (i % 5 === 3 ? null : 2) }, () => "base:a"))!;
  assert.equal(p.vsWeekly[47], 1);
});

test("too little history says nothing", () => {
  assert.equal(movePace(hist(336, { "base:a": () => 3 }, () => "base:a")), null);
  assert.equal(movePace({ at: [], pools: {} }), null);
});
