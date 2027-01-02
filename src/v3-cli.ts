#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createPublicClient, http, type Chain } from "viem";
import { arbitrum, base, mainnet, optimism } from "viem/chains";
import { client } from "./chain.js";
import { V3_LOGS_RPC_URL } from "./constants.js";
import { countUnpricedTokens, getTokenPrices, priceOrFallback } from "./prices.js";
import { formatError } from "./util.js";
import { registryFromDeployment, scanV3, type V3ScanFile, type V3ScanGauge, type V3Client } from "./v3.js";
import { appendV3Sample, poolKey, steadiness, windowStart, type V3HistoryFile } from "./v3History.js";
import { renderV3LlmsTxt } from "./v3Llms.js";
import { scanTopAllocators } from "./topAllocators.js";
import { movePace } from "./pace.js";
import { readMoveCosts, type MoveCostClient } from "./moveCost.js";

/**
 * Entrypoint for the scheduled Aero (v3) scan across Aero's seven networks,
 * written to one file (docs/data/v3.json) with a `chain` on every gauge. Each
 * network's FactoryRegistry comes from Aero's own deployment file
 * (dromos-labs/metadex-public, deployment-addresses/leaf-<chain>.json), with
 * the address Aero published at app.aero.xyz/docs/security as the fallback.
 * A network that fails is reported in `chains` and the rest still publish.
 * `V3_CHAINS=base,arc` limits a manual run.
 */
const RAW = "https://raw.githubusercontent.com/dromos-labs/metadex-public/main/deployment-addresses/";

// Public endpoints measured 2026-10-22: `rpc` answers batched eth_call (the
// Optimism and Ink endpoints used for logs refuse batches), `logs` serves
// eth_getLogs back to launch (publicnode refuses history on Base, Optimism,
// Arbitrum and Robinhood). `step` is the block span tried first; refused calls
// are split further in readFeesCollected.
const CHAINS: Record<string, { registry: string; rpc: string; logs: string; step: bigint; logsByEvent?: boolean }> = {
  base: { registry: "0x7b2A2c12dC5Ea2a31455952a05031C3E4BB28F3E", rpc: "", logs: V3_LOGS_RPC_URL, step: 1_000n, logsByEvent: true },
  ethereum: { registry: "0xdd1705e23762F4D6e44D8C31BD8Ea80c54612239", rpc: "https://ethereum-rpc.publicnode.com", logs: "https://mainnet.gateway.tenderly.co", step: 1_000n },
  optimism: { registry: "0xb6F9705A631CC1C0E8570FFde48882C95E2Df408", rpc: "https://optimism-rpc.publicnode.com", logs: "https://mainnet.optimism.io", step: 10_000n },
  arbitrum: { registry: "0x9E635b2c689fC52201DF7eF1C9FA607c2F58f666", rpc: "https://arb1.arbitrum.io/rpc", logs: "https://arb1.arbitrum.io/rpc", step: 100_000n },
  ink: { registry: "0xdd1705e23762F4D6e44D8C31BD8Ea80c54612239", rpc: "https://rpc-gel.inkonchain.com", logs: "https://rpc-qnd.inkonchain.com", step: 10_000n },
  robinhood: { registry: "0xdd1705e23762F4D6e44D8C31BD8Ea80c54612239", rpc: "https://rpc.mainnet.chain.robinhood.com", logs: "https://rpc.mainnet.chain.robinhood.com", step: 100_000n },
  arc: { registry: "0xCe44907DC45D3BFa3f5f6035B0e6E8B22D780A42", rpc: "https://rpc.mainnet.arc.io", logs: "https://rpc.mainnet.arc.io", step: 5_000n },
};
const VIEM_CHAINS: Record<string, Chain> = { base, ethereum: mainnet, optimism, arbitrum };

// The new AERO (app.aero.xyz/docs/security) had no DefiLlama price on launch day
// and upgrades 1:1 from the old AERO, so it was priced as the old one on Base —
// but only until DefiLlama prices it directly (priceOrFallback, src/prices.ts),
// since the two tokens are free to trade apart once that happens.
const NEW_AERO = "0x3f5bf3edac59d650d8fdf9657a71f2f904a3a4ee";
const OLD_AERO = "0x940181a94a35a4569e4529a3cdfb74e38fd98631";

/**
 * Reads the history file, or starts fresh if it's missing, unreadable or not
 * valid JSON. Every other external read this scan depends on (DefiLlama,
 * dromos.kitchen, each chain's RPC) already falls back rather than taking the
 * whole run down — this file is the one exception, and the scan writes it
 * itself with a plain `writeFileSync` (no atomic rename), so a run killed
 * mid-write (a cancelled dispatch, an OOM, a runner timeout) can leave it
 * truncated. Losing history on the next run is a one-hour gap in the steady-pool
 * rule; crashing `main()` over it would also lose that run's pool rankings,
 * which is the part everything else here (chains, llms.txt, top allocators)
 * depends on.
 */
export function readHistory(path: string): V3HistoryFile | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as V3HistoryFile;
  } catch (err) {
    console.error(`v3: history at ${path} unreadable, starting fresh: ${formatError(err)}`);
    return null;
  }
}

/**
 * Parses `V3_CHAINS` into the network names to scan: every known network when
 * unset, or a trimmed, non-empty, de-duplicated split of the env var otherwise.
 * Without the trim, `V3_CHAINS=base, arc` (a space after the comma, easy to
 * type) produced a `name` of `" arc"` — not a key of `CHAINS`, so `scanChain`
 * read `cfg.rpc` off `undefined` and failed with a bare "Cannot read
 * properties of undefined" instead of a usage error naming the actual
 * problem. Unknown names (a typo in a network's own spelling) are left in the
 * result rather than rejected here, so each still goes through `main`'s
 * per-network try/catch and reports its own clear "unknown network" error
 * there, the same way a network that fails to answer does — a typo in one
 * name shouldn't stop the others from scanning.
 *
 * Without the dedup, a repeated name (`V3_CHAINS=base,base`, or a trailing
 * comma that doubles one written twice by mistake) made `main` scan that
 * network twice and push its gauges into the published `gauges` array twice
 * — not a crash, but a silently corrupted scan: every one of that network's
 * pools would show up as two identical rows in `pools`/`recommend`'s ranking
 * and in the history/steady-pool bookkeeping keyed by the same `poolKey`.
 */
export function resolveChainNames(raw: string | undefined, known: readonly string[]): string[] {
  if (raw === undefined) return [...known];
  return [
    ...new Set(
      raw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    ),
  ];
}

/**
 * Why `main()` should throw instead of publishing, or undefined if the run
 * produced something worth publishing.
 *
 * `names` can resolve to an empty list — `V3_CHAINS=""` or `V3_CHAINS=","`
 * (a blank manual `workflow_dispatch` input, or an env var set but left
 * empty) — in which case `results` is also empty, since nothing was scanned.
 * `Array.prototype.every` is vacuously true on an empty array, so checking
 * only `results.every((x) => x.error)` reported this case the same as "every
 * network failed": a misleading message blaming a failure that never
 * happened on every network, for a run that never attempted any.
 */
export function scanFailureReason(names: readonly string[], gauges: readonly unknown[], results: readonly { error?: string }[]): string | undefined {
  if (names.length === 0) return "V3_CHAINS resolved to no networks to scan.";
  if (gauges.length === 0 && results.every((x) => x.error)) return "every network failed";
  return undefined;
}

async function registryAddress(chain: string): Promise<string> {
  try {
    const res = await fetch(`${RAW}leaf-${chain}.json`, { signal: AbortSignal.timeout(10_000) });
    if (res.ok) return registryFromDeployment((await res.json()) as Record<string, unknown>) ?? CHAINS[chain].registry;
  } catch {
    // fall back to the published address below
  }
  return CHAINS[chain].registry;
}

const transport = (url: string) => http(url, { retryCount: 6, retryDelay: 1500, batch: true, fetchOptions: { headers: { "user-agent": "aero-vote-radar" } } });

/** A chain's scan plus how many of its earned tokens (fees + incentives) came back with no usable price. */
async function scanChain(name: string, now: Date): Promise<{ scan: V3ScanFile; unpriced: number }> {
  const cfg = CHAINS[name];
  const reads = (cfg.rpc ? createPublicClient({ chain: VIEM_CHAINS[name], transport: transport(cfg.rpc) }) : client) as unknown as V3Client & {
    getBlockNumber(): Promise<bigint>;
    getBlock(a: { blockNumber: bigint }): Promise<{ timestamp: bigint }>;
  };
  const logs = createPublicClient({ chain: VIEM_CHAINS[name], transport: http(cfg.logs, { retryCount: 3, retryDelay: 1000 }) });
  const latest = await reads.getBlockNumber();
  let unpriced = 0;
  const scan = await scanV3(
    { readContract: reads.readContract, getBlockNumber: async () => latest, getBlock: reads.getBlock, getLogs: logs.getLogs as unknown as V3Client["getLogs"] },
    (await registryAddress(name)) as `0x${string}`,
    {
      chain: name,
      now,
      logStep: cfg.step,
      logsByEvent: cfg.logsByEvent,
      priceOf: async (tokens) => {
        const extra = name === "base" ? [OLD_AERO] : [];
        const prices = await getTokenPrices([...tokens, ...extra], name);
        // Counted over the tokens this chain's gauges actually earned, not `extra`
        // (AERO's own old-contract alias, looked up on Base regardless of whether
        // any gauge happens to earn it this scan).
        unpriced = countUnpricedTokens(new Map(tokens.map((t) => [t.toLowerCase(), prices.get(t.toLowerCase())!])));
        return (t) => {
          const k = t.toLowerCase();
          const p = name === "base" && k === NEW_AERO ? priceOrFallback(prices, k, OLD_AERO) : prices.get(k);
          return p && p.price > 0 ? { decimals: p.decimals, priceUsd: p.price } : undefined;
        };
      },
    },
  );
  return { scan, unpriced };
}

async function main() {
  const outPath = process.argv[2] ?? "docs/data/v3.json";
  const now = new Date();
  const names = resolveChainNames(process.env.V3_CHAINS, Object.keys(CHAINS));
  const results = await Promise.all(
    names.map(async (name) => {
      const t0 = Date.now();
      try {
        if (!(name in CHAINS)) throw new Error(`unknown network "${name}" (known: ${Object.keys(CHAINS).join(", ")})`);
        const { scan: r, unpriced } = await scanChain(name, now);
        const unpricedNote = unpriced > 0 ? `, ${unpriced} token${unpriced === 1 ? "" : "s"} unpriced` : "";
        console.error(`v3 ${name}: ${r.status}, ${r.gauges.length} gauges, ${r.windowHours.toFixed(1)} h, ${((Date.now() - t0) / 1000).toFixed(0)} s${unpricedNote}`);
        return { name, r };
      } catch (err) {
        console.error(`v3 ${name}: error ${formatError(err)}`);
        return { name, error: formatError(err) };
      }
    }),
  );
  const gauges: V3ScanGauge[] = results.flatMap((x) => x.r?.gauges ?? []);
  const failureReason = scanFailureReason(names, gauges, results);
  if (failureReason) throw new Error(failureReason);
  gauges.sort((a, b) => (b.usdPerDayPer10k ?? -1) - (a.usdPerDayPer10k ?? -1));
  // Hourly history next to the scan; each gauge gets its steadiness from it.
  const historyPath = outPath.replace(/v3\.json$/, "v3-history.json");
  const history = appendV3Sample(readHistory(historyPath), gauges, now);
  writeFileSync(historyPath, JSON.stringify(history) + "\n");
  const week = windowStart(history, now);
  for (const g of gauges) {
    const s = steadiness((history.pools[poolKey(g)] ?? []).slice(week));
    if (s) g.steady = s;
  }
  const out: V3ScanFile = {
    checkedAt: now.toISOString(),
    chain: "all",
    status: results.some((x) => x.r?.status === "live") ? "live" : "not-live",
    windowHours: Math.max(0, ...results.map((x) => x.r?.windowHours ?? 0)),
    gauges,
    chains: Object.fromEntries(
      results.map((x) => [
        x.name,
        x.r
          ? { status: x.r.status, windowHours: x.r.windowHours, gauges: x.r.gauges.length }
          : { status: "error" as const, windowHours: 0, gauges: 0, error: x.error },
      ]),
    ),
  };
  // What a move to each other network costs right now. Optional: without it the page shows "—".
  if (out.status === "live") {
    try {
      const weth = "0x4200000000000000000000000000000000000006";
      const eth = (await getTokenPrices([weth], "base")).get(weth)?.price ?? 0;
      if (!(eth > 0)) throw new Error("no ETH price");
      out.moveCostUsd = await readMoveCosts(client as unknown as MoveCostClient, eth, now);
      console.error(`v3: move costs ${Object.entries(out.moveCostUsd).map(([k, v]) => `${k} $${v.usd.toFixed(2)} (${v.samples})`).join(", ")}`);
    } catch (err) {
      console.error(`v3: move costs skipped: ${formatError(err)}`);
    }
  }
  out.pace = movePace(history, out.moveCostUsd) ?? undefined;
  writeFileSync(outPath, JSON.stringify(out, null, 1) + "\n");
  console.error(`v3: ${out.status}, ${gauges.length} gauges -> ${outPath}`);
  // The same scan as plain text for AI assistants, next to the page (docs/llms.txt).
  if (/data[\\/]v3\.json$/.test(outPath) && out.status === "live") {
    const llmsPath = outPath.replace(/data[\\/]v3\.json$/, "llms.txt");
    writeFileSync(llmsPath, renderV3LlmsTxt(out));
    console.error(`v3: llms.txt -> ${llmsPath}`);
  }
  // Where the best allocators are pointed now. Optional: if dromos.kitchen or a
  // network doesn't answer, the last file stays and the page hides it once stale.
  if (out.status === "live") {
    const topPath = outPath.replace(/v3\.json$/, "top-allocators.json");
    try {
      const top = await scanTopAllocators(now);
      writeFileSync(topPath, JSON.stringify(top, null, 1) + "\n");
      console.error(`v3: top allocators, ${top.positions.length} positions -> ${topPath}`);
    } catch (err) {
      console.error(`v3: top allocators skipped: ${formatError(err)}`);
    }
  }
}

// Only run the scan when this file is executed directly, not when it's
// imported (e.g. by tests importing `readHistory`), the same guard src/cli.ts
// and src/mcp-server.ts use. realpath, because npx/tsx can run this through a
// symlink while import.meta.url is the real file.
const isMainModule = process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMainModule) {
  main().catch((err) => {
    console.error(`Error: ${formatError(err)}`);
    process.exitCode = 1;
  });
}
