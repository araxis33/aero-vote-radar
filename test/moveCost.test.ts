import { test } from "node:test";
import assert from "node:assert/strict";
import { readMoveCosts, summarizeMoveCosts, ROOT_VOTER, MOVE_COST_HOURS, type MoveCostClient } from "../src/moveCost.js";

const eth = (x: number) => BigInt(Math.round(x * 1e6)) * 10n ** 12n;

test("summarizeMoveCosts: median per network in USD, single-network paid moves only", () => {
  const out = summarizeMoveCosts(
    [
      { chainIds: [10], valueWei: eth(0.0003) },
      { chainIds: [10], valueWei: eth(0.0005) },
      { chainIds: [10], valueWei: eth(0.0004) },
      // $0: a smart wallet or relay paid from inside the call — not free, left out
      { chainIds: [10], valueWei: 0n },
      // two networks in one value — can't split it, left out
      { chainIds: [10, 42161], valueWei: eth(0.01) },
      // Base itself is not a move to another network
      { chainIds: [8453, 10], valueWei: eth(0.0004) },
    ],
    2000,
  );
  assert.deepEqual(Object.keys(out), ["optimism"]);
  assert.equal(out.optimism.samples, 4);
  assert.ok(Math.abs(out.optimism.usd - 0.8) < 1e-9); // median of 0.6, 0.8, 0.8, 1.0
});

test("summarizeMoveCosts: too few paid moves or an unknown network → no figure", () => {
  const out = summarizeMoveCosts(
    [
      { chainIds: [1], valueWei: eth(0.001) },
      { chainIds: [1], valueWei: eth(0.001) },
      { chainIds: [99901], valueWei: eth(0.001) },
      { chainIds: [99901], valueWei: eth(0.001) },
      { chainIds: [99901], valueWei: eth(0.001) },
    ],
    2000,
  );
  assert.deepEqual(out, {});
});

test("readMoveCosts: reads the RootVoter window and the value of each move", async () => {
  const topic = (id: number) => ("0x" + id.toString(16).padStart(64, "0")) as `0x${string}`;
  const logs = [
    { transactionHash: "0xa", blockNumber: "0x10", topics: ["0x0", "0x0", topic(42161)] },
    { transactionHash: "0xb", blockNumber: "0x11", topics: ["0x0", "0x0", topic(42161)] },
    { transactionHash: "0xc", blockNumber: "0x12", topics: ["0x0", "0x0", topic(42161)] },
  ];
  const values: Record<string, bigint> = { "0xa": eth(0.0002), "0xb": eth(0.0003), "0xc": eth(0.0004) };
  let asked: unknown;
  const c = {
    getBlockNumber: async () => 100n,
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ timestamp: 1_000_000n + blockNumber }),
    request: async (a: { params: [{ address: string }] }) => {
      asked = a.params[0].address;
      return logs;
    },
    getTransaction: async ({ hash }: { hash: string }) => ({ value: values[hash] }),
  } as unknown as MoveCostClient;
  const out = await readMoveCosts(c, 2000, new Date(1_000_100 * 1000));
  assert.equal(asked, ROOT_VOTER);
  assert.deepEqual(out, { arbitrum: { usd: 0.6, samples: 3 } });
});

test("readMoveCosts: the whole window counts, $0 moves and failed lookups drop only themselves", async () => {
  const topic = (id: number) => ("0x" + id.toString(16).padStart(64, "0")) as `0x${string}`;
  // 40 paid moves at 0.0005 ETH, then 30 newer $0 moves and one lookup that fails.
  const logs = Array.from({ length: 71 }, (_, i) => ({ transactionHash: "0x" + i.toString(16), blockNumber: "0x" + (i + 1).toString(16), topics: ["0x0", "0x0", topic(10)] }));
  const c = {
    getBlockNumber: async () => 100n,
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ timestamp: 1_000_000n + blockNumber }),
    request: async () => logs,
    getTransaction: async ({ hash }: { hash: string }) => {
      const i = parseInt(hash, 16);
      if (i === 70) throw new Error("rate limited");
      return { value: i < 40 ? eth(0.0005) : 0n };
    },
  } as unknown as MoveCostClient;
  const out = await readMoveCosts(c, 2000, new Date(1_000_100 * 1000));
  assert.deepEqual(out, { optimism: { usd: 1, samples: 40 } });
});

test("readMoveCosts: pages eth_getLogs across multiple block-range chunks rather than only the first, when the window spans more blocks than one call covers", async () => {
  // LOG_STEP is 10,000 blocks (internal to moveCost.ts). With getBlock's timestamp
  // equal to its own block number, firstBlockAtOrAfter resolves `from` to block 3,600
  // (90,000 now minus MOVE_COST_HOURS*3600 seconds) against a 25,000-block head — a
  // window of ~21,400 blocks, which the single-chunk tests above never exercise
  // (their `latest` stays under 10,000). That window needs three eth_getLogs calls
  // ([3600,13599], [13600,23599], [23600,25000]); a move placed in each chunk only
  // all show up in the result if every chunk is actually queried and merged, not just
  // the first.
  const topic = (id: number) => ("0x" + id.toString(16).padStart(64, "0")) as `0x${string}`;
  const latest = 25_000n;
  const moves = [
    { hash: "0xa" as const, block: 5_000n, eth: 0.0003 }, // chunk 1: [3600, 13599]
    { hash: "0xb" as const, block: 15_000n, eth: 0.0005 }, // chunk 2: [13600, 23599]
    { hash: "0xc" as const, block: 24_000n, eth: 0.0007 }, // chunk 3: [23600, 25000]
  ];
  const requestedRanges: [bigint, bigint][] = [];
  const c = {
    getBlockNumber: async () => latest,
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ timestamp: blockNumber }),
    request: async (a: { params: [{ fromBlock: string; toBlock: string }] }) => {
      const from = BigInt(a.params[0].fromBlock);
      const to = BigInt(a.params[0].toBlock);
      requestedRanges.push([from, to]);
      return moves
        .filter((m) => m.block >= from && m.block <= to)
        .map((m) => ({ transactionHash: m.hash, topics: ["0x0", "0x0", topic(10)], blockNumber: "0x" + m.block.toString(16) }));
    },
    getTransaction: async ({ hash }: { hash: string }) => ({ value: eth(moves.find((m) => m.hash === hash)!.eth) }),
  } as unknown as MoveCostClient;

  const now = new Date((90_000 + 0) * 1000); // nowSec 90,000; target = 90,000 - MOVE_COST_HOURS*3600 = 3,600
  assert.equal(MOVE_COST_HOURS, 24, "this test's expected `from` (block 3,600) assumes a 24 h window");
  const out = await readMoveCosts(c, 2000, now);

  assert.equal(requestedRanges.length, 3, "the window should be paged into exactly three eth_getLogs calls");
  // All three moves (one per chunk) must have been found, not just the first chunk's.
  assert.deepEqual(out, { optimism: { usd: 1, samples: 3 } }); // median of $0.6, $1.0, $1.4
});
