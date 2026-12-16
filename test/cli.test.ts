import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { displayName, fmtNum, fmtUsd, parseAmountFlag, parseChainFlag, parsePositiveIntFlag, scanLine, walletToJson } from "../src/cli.js";
import type { V3ScanFile } from "../src/v3.js";

test("parsePositiveIntFlag: fallback when absent, undefined for garbage or a dangling flag", () => {
  assert.equal(parsePositiveIntFlag([], "top", 15), 15);
  assert.equal(parsePositiveIntFlag(["--top", "5"], "top", 15), 5);
  assert.equal(parsePositiveIntFlag(["--top", "abc"], "top", 15), undefined);
  assert.equal(parsePositiveIntFlag(["--top", "-2"], "top", 15), undefined);
  assert.equal(parsePositiveIntFlag(["--top"], "top", 15), undefined);
});

test("parseAmountFlag accepts thousands separators and rejects zero", () => {
  assert.equal(parseAmountFlag([], 10_000), 10_000);
  assert.equal(parseAmountFlag(["--amount", "25,000"], undefined), 25_000);
  assert.equal(parseAmountFlag(["--amount", "0"], 10_000), undefined);
  assert.equal(parseAmountFlag(["--amount"], 10_000), undefined);
});

test("parseChainFlag: known network, any case; null for an unknown or missing value", () => {
  assert.equal(parseChainFlag([]), undefined);
  assert.equal(parseChainFlag(["--chain", "Optimism"]), "optimism");
  assert.equal(parseChainFlag(["--chain", "solana"]), null);
  assert.equal(parseChainFlag(["--chain"]), null);
});

test("parseChainFlag: trims incidental whitespace, e.g. a trailing newline from a shell variable", () => {
  assert.equal(parseChainFlag(["--chain", "base\n"]), "base");
  assert.equal(parseChainFlag(["--chain", " Arbitrum "]), "arbitrum");
});

test("fmtUsd keeps cents under $1,000 and four places under $1", () => {
  assert.equal(fmtUsd(1234.6), "$1,235");
  assert.equal(fmtUsd(3.456), "$3.46");
  assert.equal(fmtUsd(0.01234), "$0.0123");
  assert.equal(fmtUsd(0), "$0");
});

// cmdRecommend's "left over the 47 h hold" figure goes negative whenever a
// split's move-in fee outweighs what it earns over the hold, so fmtUsd must
// put the sign before the $ rather than fall through to the 4-decimal branch.
test("fmtUsd puts the sign before the $ for a negative amount, at the same precision a positive one would get", () => {
  assert.equal(fmtUsd(-1234.6), "-$1,235");
  assert.equal(fmtUsd(-3.456), "-$3.46");
  assert.equal(fmtUsd(-0.01234), "-$0.0123");
});

// --amount and a wallet's own stake can be a fraction of one sAERO, unlike a
// pool's weight or a split's share; rounding those to a whole number the same
// way would turn 0.3 into "0" sAERO and 0.5 into "1" — a real amount reported
// as none, or doubled.
test("fmtNum keeps whole numbers for 1 and above, and up to 4 decimal places below 1", () => {
  assert.equal(fmtNum(25_000), "25,000");
  assert.equal(fmtNum(1), "1");
  assert.equal(fmtNum(0.5), "0.5");
  assert.equal(fmtNum(0.3), "0.3");
  assert.equal(fmtNum(0.01234), "0.0123");
  assert.equal(fmtNum(0), "0");
});

// A pool whose figures understate what it actually pays (some fee/incentive
// token has no live price yet, v3.ts's v3GaugeYield) must look different in
// the table from one that doesn't, or the two read as the same number.
test("displayName marks a partial pool with *, and leaves a whole one alone", () => {
  const pool = { symbol0: "AERO", symbol1: "USDC", pool: "0xabc" as const };
  assert.equal(displayName({ ...pool, partial: true }), "AERO/USDC*");
  assert.equal(displayName({ ...pool, partial: false }), "AERO/USDC");
  assert.equal(displayName(pool), "AERO/USDC");
});

test("scanLine flags a scan older than 3 h", () => {
  const scan = { checkedAt: "2026-10-25T10:00:00.000Z", windowHours: 66.4, gauges: [{ chain: "base" }, { chain: "arc" }] } as unknown as V3ScanFile;
  assert.match(scanLine(scan, Date.parse("2026-10-25T10:30:00.000Z")), /on 2 networks under an hour ago; fees from the last 66 h/);
  assert.match(scanLine(scan, Date.parse("2026-10-25T15:00:00.000Z")), /5 h ago — older than usual/);
});

test("walletToJson turns stake ids into strings so JSON.stringify works", () => {
  const out = walletToJson({ address: "0x1", count: 1, totalSAero: 5, failed: [], stakes: [{ id: 619n, sAero: 5, chains: {} }] });
  assert.equal(JSON.parse(JSON.stringify(out)).stakes[0].id, "619");
});

/** Runs the CLI with tsx and returns its exit code and output. No network: these paths stop before any fetch. */
function runCli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", cli, ...args]);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("no command prints usage and exits 0", async () => {
  const r = await runCli([]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /my-stakes <address>/);
});

test("an unknown or old veAERO command exits 1 with usage", async () => {
  for (const cmd of ["poolz", "backtest", "my-veaero"]) {
    const r = await runCli([cmd]);
    assert.equal(r.code, 1, cmd);
    assert.match(r.stderr, /Unknown command/);
  }
});

test("recommend without --amount or --address exits 1", async () => {
  const r = await runCli(["recommend"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /needs --amount <sAERO> or --address/);
});

test("pools with an unknown network exits 1", async () => {
  const r = await runCli(["pools", "--chain", "solana"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--chain must be one of: base, ethereum/);
});

test("my-stakes without an address exits 1", async () => {
  const r = await runCli(["my-stakes"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /my-stakes needs a 0x… wallet address/);
});

test("my-stakes with a malformed address exits 1", async () => {
  const r = await runCli(["my-stakes", "notanaddress"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /my-stakes needs a 0x… wallet address/);
});

test("recommend with both --amount and --address exits 1", async () => {
  const r = await runCli(["recommend", "--amount", "100", "--address", "0x1234567890123456789012345678901234567890"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Pass either --amount or --address, not both/);
});

test("recommend with a malformed --address exits 1", async () => {
  const r = await runCli(["recommend", "--address", "bad"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--address must be a 0x… wallet address/);
});

// Whitespace alone (no address at all once trimmed) must still fail the same
// way a malformed address does, not slip through as "no --address given".
test("recommend with a whitespace-only --address exits 1", async () => {
  const r = await runCli(["recommend", "--address", "   "]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--address must be a 0x… wallet address/);
});
