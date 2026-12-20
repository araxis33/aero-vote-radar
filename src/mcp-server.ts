#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createRequire } from "node:module";
import { ALLOCATE_URL, CHAIN_NAMES, fetchScan, moveInCost, normalizeChainKey, poolToJson, rankPools, scanAgeHours, splitToText, steadyPools, steadySplitWithMoveCost } from "./radar.js";
import { currentSplitPays, readWalletStakes, timersByChain, withoutOwnSAero, walletTruncated, MAX_STAKES } from "./stakes.js";
import { formatError, parseAddress } from "./util.js";

/**
 * Resolves an sAERO amount from either an explicit amount or a wallet address,
 * and returns the wallet when one was read so the caller can report its split.
 */
export async function resolveSAero(amount?: number, address?: string) {
  if (amount !== undefined && address !== undefined) throw new Error("Pass either amount or address, not both.");
  if (address !== undefined) {
    // Trimmed first: an MCP client can hand a value with incidental whitespace
    // (a trailing newline is an easy one to pick up constructing a tool call),
    // and the address itself may still be perfectly valid once that's gone.
    const addr = parseAddress(address);
    if (!addr) throw new Error(`Not a wallet address: ${address}`);
    const wallet = await readWalletStakes(addr);
    if (!(wallet.totalSAero > 0)) throw new Error(`No sAERO stake found for ${addr} on Base — nothing to allocate.`);
    return { amount: wallet.totalSAero, wallet };
  }
  if (amount === undefined) throw new Error("Provide either amount (sAERO) or address (a wallet to read it from).");
  return { amount, wallet: undefined };
}

/**
 * Wraps a tool handler so a thrown error (a failed fetch or RPC call, since
 * this server holds one process open across many calls) comes back as a clean
 * one-line `formatError` message instead of the SDK's raw dump.
 */
function withErrorHandling<Args extends unknown[]>(
  handler: (...args: Args) => Promise<{ content: { type: "text"; text: string }[] }>,
) {
  return async (...args: Args) => {
    try {
      return await handler(...args);
    } catch (err) {
      return { content: [{ type: "text" as const, text: formatError(err) }], isError: true };
    }
  };
}

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });

/**
 * Read from package.json rather than repeated here, so the manifest and the
 * handshake can't drift. `../package.json` resolves from both `src/` under tsx
 * and `dist/` when installed.
 */
const { version } = createRequire(import.meta.url)("../package.json") as { version: string };

const server = new McpServer({
  name: "aero-vote-radar",
  version,
});

/**
 * Wraps `schema` so an explicit JSON `null` is treated the same as the field
 * being absent, instead of a value of the wrong type.
 *
 * Every parameter below is documented as "omit this for <default>", and
 * that's what most clients do — but some build a fixed-shape arguments
 * object and send `null` for a field they chose not to set, since a JSON
 * object literal has no other way to say "this key has no value". `.optional()`
 * only special-cases `undefined`, and `.default()` only substitutes for
 * `undefined`, so `null` fell through to the wrapped schema as-is and was
 * rejected as a type mismatch — for `chainSchema` specifically, with a
 * message that lists the valid networks and never mentions `null`, leaving a
 * client no way to tell that omitting the field (or passing `undefined`,
 * which most JSON encoders can't even produce) was all that was needed.
 */
export const nullable = <S extends z.ZodTypeAny>(schema: S) => z.preprocess((v) => (v === null ? undefined : v), schema);

/**
 * `chain`'s raw value, normalized the same way src/cli.ts's `--chain` is
 * (normalizeChainKey, src/radar.ts): trimmed and lowercased before the enum
 * check. An MCP client can send "Base" or a value with incidental whitespace
 * just as easily as a shell script can — without this, `z.enum` rejected both
 * outright as an unknown network, even though every key in CHAIN_NAMES is
 * already a valid chain, just not in that exact case. A value that still
 * doesn't match any key (normalizeChainKey returns undefined) is passed
 * through unchanged so the enum reports it as invalid, rather than `undefined`
 * being mistaken for "no chain given, every network".
 */
export const chainSchema = nullable(
  z.preprocess((v) => (typeof v === "string" ? normalizeChainKey(v) ?? v : v), z.enum(Object.keys(CHAIN_NAMES) as [string, ...string[]]).optional()),
).describe("Only pools on this network. Omit for all networks.");

const SCAN_NOTE =
  "Figures are per day at the rates of the latest hourly scan: fees swept to allocators over the scan window plus incentives streaming now, split by the pool's allocated sAERO after the user's own stake joins it. They move hour to hour; they are not a promise. A pool with partial: true earns some of its fees or incentives in a token with no live price yet, so its figures understate what it actually pays.";

server.registerTool(
  "list_pools",
  {
    title: "List Aero pools by what sAERO earns there",
    description:
      "Ranks Aero (formerly Aerodrome) pools on all 7 of its networks by what a given amount of sAERO would earn a day after its own stake dilutes the pool. Reads the hourly scan of Aero's contracts behind aero.deftools.xyz. Pools with under 100,000 sAERO allocated are left out: one stake would move their rate. `steadyOnly` keeps only pools that kept paying hour after hour (at least 75% of 24+ hourly samples at half their own average or more).",
    inputSchema: {
      amount: nullable(z.number().positive().default(10_000)).describe("sAERO to rank for. Default 10,000."),
      chain: chainSchema,
      top: nullable(z.number().int().positive().max(100).default(15)).describe("How many pools to return."),
      steadyOnly: nullable(z.boolean().default(false)).describe("Only pools that paid steadily over the hourly history."),
    },
  },
  withErrorHandling(async ({ amount, chain, top, steadyOnly }) => {
    const scan = await fetchScan();
    const ranked = (steadyOnly ? steadyPools(scan, amount, chain) : rankPools(scan, amount, chain)).slice(0, top);
    return json({
      checkedAt: scan.checkedAt,
      scanAgeHours: Math.round(scanAgeHours(scan) * 10) / 10,
      windowHours: scan.windowHours,
      amountSAero: amount,
      pools: ranked.map((r) => ({ ...poolToJson(r.gauge, scan.windowHours, amount), yourUsdPerDay: r.mine })),
      note: SCAN_NOTE,
    });
  }),
);

server.registerTool(
  "recommend_allocation",
  {
    title: "Recommend how to split sAERO across Aero pools",
    description:
      "Picks up to 3 Aero pools that kept paying hour after hour and splits sAERO evenly among them. If none qualifies, it suggests the best split after dilution. Pass `amount`, or `address` to read the wallet's sAERO on-chain — then the answer also has what its current split pays and its 47 h timer on each network (a stake can move only 47 h after its last allocation there). Output only: this tool holds no keys and sends nothing. The user enters the split themselves on Aero's Allocate page; Aero has no link that pre-fills it.",
    inputSchema: {
      amount: nullable(z.number().positive().optional()).describe("sAERO to allocate. Pass this or address."),
      address: nullable(z.string().optional()).describe("A Base wallet whose sAERO stakes to read. Pass this or amount."),
      chain: chainSchema,
    },
  },
  withErrorHandling(async ({ amount, address, chain }) => {
    const resolved = await resolveSAero(amount, address);
    const scan = await fetchScan();
    const others = resolved.wallet ? withoutOwnSAero(scan, resolved.wallet) : scan;
    const { split, steady } = steadySplitWithMoveCost(rankPools(others, resolved.amount, chain).map((r) => r.gauge), resolved.amount, scan.moveCostUsd);
    const truncated = resolved.wallet ? walletTruncated(resolved.wallet) : false;
    return json({
      checkedAt: scan.checkedAt,
      amountSAero: resolved.amount,
      amountTruncated: truncated,
      steady,
      split: split.map((s) => ({ ...poolToJson(s.gauge, scan.windowHours, s.amount), percent: Math.round(s.share * 100), sAero: s.amount })),
      splitUsdPerDay: split.reduce((a, s) => a + s.perDay, 0),
      splitText: splitToText(split),
      current: resolved.wallet ? currentSplitPays(resolved.wallet, scan) : null,
      timers: resolved.wallet ? timersByChain(resolved.wallet) : null,
      notRead: resolved.wallet ? resolved.wallet.failed : null,
      moveInUsd: moveInCost(split, scan),
      allocateUrl: ALLOCATE_URL,
      note: `${SCAN_NOTE} Timers are Unix seconds when a stake may move again on that network. With an address, the wallet's own sAERO is left out of each pool's allocatedSAero, since the split moves it. moveInUsd is the one-time cross-chain fee to reach each network outside Base the split uses (null if the scan has no fee for one yet) — a stake holds a network 47 h before it can move again, so the split already leaves out a network whose fee this amount wouldn't earn back in that time.${truncated ? ` This wallet has more than ${MAX_STAKES} sAERO stakes; only the first ${MAX_STAKES} were read, so amountSAero (and the split sized to it) is a floor on the wallet's real holdings, not the full total.` : ""} Do not describe the allocation as done: the user saves it on ${ALLOCATE_URL}.`,
    });
  }),
);

server.registerTool(
  "get_my_stakes",
  {
    title: "Get a wallet's sAERO stakes, timers and current split",
    description:
      "Reads a Base wallet's sAERO stakes from Aero's VotingEscrow, and on each of Aero's 7 networks the stake's 47 h timer and which pools it has allocated to, from that network's LeafVoter. Also what that split pays a day at the latest scan's rates. A network that does not answer is listed in `notRead` rather than failing the call.",
    inputSchema: {
      address: z.string().describe("The Base wallet address (0x…)."),
    },
  },
  withErrorHandling(async ({ address: raw }) => {
    const address = parseAddress(raw);
    if (!address) throw new Error(`Not a wallet address: ${raw}`);
    const [wallet, scan] = await Promise.all([readWalletStakes(address), fetchScan()]);
    const truncated = walletTruncated(wallet);
    return json({
      address,
      stakeCount: wallet.count,
      totalSAero: wallet.totalSAero,
      truncated,
      stakes: wallet.stakes.map((s) => ({ id: s.id.toString(), sAero: s.sAero, chains: s.chains })),
      timers: timersByChain(wallet),
      notRead: wallet.failed,
      current: currentSplitPays(wallet, scan),
      note: `readyAt and timers are Unix seconds; 0 means the stake has never allocated on that network and can do so right away.${truncated ? ` This wallet has more than ${MAX_STAKES} sAERO stakes; only the first ${MAX_STAKES} (by stakeCount order) were read, so stakes/totalSAero are a floor, not the full total.` : ""}`,
    });
  }),
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// Only run the server when this file is executed directly, not when it's
// imported (e.g. by tests importing `resolveSAero`): `server.connect` never
// resolves for the life of the stdio connection. realpath, because npx runs the
// bin through a symlink while import.meta.url is the real file.
const isMainModule = process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMainModule) {
  main().catch((err) => {
    console.error("aero-vote-radar MCP server failed to start:", err);
    process.exit(1);
  });
}
