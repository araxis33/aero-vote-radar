import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readHistory, resolveChainNames, scanFailureReason } from "../src/v3-cli.js";

function withTmpDir(fn: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "aero-v3-cli-test-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("readHistory: null when the file doesn't exist", () => {
  withTmpDir((dir) => {
    assert.equal(readHistory(join(dir, "missing.json")), null);
  });
});

test("readHistory: parses a valid history file", () => {
  withTmpDir((dir) => {
    const path = join(dir, "v3-history.json");
    const file = { at: ["2026-11-20T00:00:00.000Z"], pools: { "base:0xa": [1] } };
    writeFileSync(path, JSON.stringify(file));
    assert.deepEqual(readHistory(path), file);
  });
});

test("readHistory: falls back to null, not a throw, on truncated/corrupt JSON", () => {
  withTmpDir((dir) => {
    const path = join(dir, "v3-history.json");
    writeFileSync(path, '{"at": ["2026-11-20T00:00:00.000Z"], "pools": {"base:0xa"');
    assert.equal(readHistory(path), null);
  });
});

test("resolveChainNames: every known network when V3_CHAINS is unset", () => {
  assert.deepEqual(resolveChainNames(undefined, ["base", "arc"]), ["base", "arc"]);
});

test("resolveChainNames: splits on commas", () => {
  assert.deepEqual(resolveChainNames("base,arc", ["base", "arc", "ink"]), ["base", "arc"]);
});

test("resolveChainNames: trims whitespace around each name", () => {
  // A space after the comma is easy to type (`V3_CHAINS=base, arc`) and, without
  // trimming, left " arc" as a name that matches no known network.
  assert.deepEqual(resolveChainNames(" base , arc ", ["base", "arc"]), ["base", "arc"]);
});

test("resolveChainNames: drops empty entries from a trailing/doubled comma", () => {
  assert.deepEqual(resolveChainNames("base,,arc,", ["base", "arc"]), ["base", "arc"]);
});

test("resolveChainNames: an unknown name is kept, not dropped or rejected", () => {
  // Validation happens per-network in main(), not here, so one typo doesn't stop
  // the rest of V3_CHAINS from resolving to scannable names.
  assert.deepEqual(resolveChainNames("base,typo", ["base", "arc"]), ["base", "typo"]);
});

test("resolveChainNames: a name repeated in V3_CHAINS is scanned once, not duplicated", () => {
  // A repeated name (a typo like "base,base", or a trailing comma doubling one
  // written twice by mistake) used to make main() scan that network twice and
  // push its gauges into the published file twice, showing every one of its
  // pools as two identical rows in the ranking.
  assert.deepEqual(resolveChainNames("base,arc,base", ["base", "arc"]), ["base", "arc"]);
});

test("scanFailureReason: a blank V3_CHAINS says so, not 'every network failed'", () => {
  // names=[] (V3_CHAINS="" or ",") makes results=[] too, since nothing was
  // scanned. Array.prototype.every is vacuously true on an empty array, so
  // checking only whether every result errored reported this the same as
  // every network failing — blaming a failure that never happened.
  assert.equal(scanFailureReason([], [], []), "V3_CHAINS resolved to no networks to scan.");
});

test("scanFailureReason: every named network erroring is still reported as that", () => {
  assert.equal(scanFailureReason(["base", "arc"], [], [{ error: "boom" }, { error: "boom" }]), "every network failed");
});

test("scanFailureReason: undefined once at least one network has gauges", () => {
  assert.equal(scanFailureReason(["base", "arc"], [{}], [{}, { error: "boom" }]), undefined);
});
