#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  ALLOCATE_URL,
  ALLOCATION_HOLD_HOURS,
  CHAIN_NAMES,
  STALE_HOURS,
  chainName,
  chainOf,
  fetchScan,
  moveInCost,
  normalizeChainKey,
  paybackText,
  poolName,
  poolToJson,
  rankPools,
  scanAgeHours,
  steadyPools,
  steadySplitWithMoveCost,
  trendOf,
} from "./radar.js";
import { currentSplitPays, readWalletStakes, timersByChain, untilText, withoutOwnSAero, walletTruncated, MAX_STAKES, type WalletStakes } from "./stakes.js";
import type { V3ScanFile } from "./v3.js";
import { formatError, parseAddress, padCol } from "./util.js";

export const DEFAULT_AMOUNT = 10_000;
export const DEFAULT_TOP = 15;

/**
 * Negative here is real, not a bad input: `left` in cmdRecommend goes
 * negative whenever a split's one-time move-in fee outweighs what it earns
 * over the 47 h hold, which a small stake moving into a pricier network can
 * easily hit. Un-signed, `n >= 1000`/`n >= 1` are both false for a negative
 * `n`, so it fell through to the 4-decimal branch and printed the sign
 * *inside* the figure (`$-1234.5000` instead of `-$1,235`) - formatting a
 * four-figure loss with the same precision as a fraction of a cent.
 */
export function fmtUsd(n: number): string {
  if (n === 0) return "$0";
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  if (abs >= 1000) return `${sign}$${Math.round(abs).toLocaleString("en-US")}`;
  if (abs >= 1) return `${sign}$${abs.toFixed(2)}`;
  return `${sign}$${abs.toFixed(4)}`;
}

/**
 * Formats a count of sAERO. Pool weights and splits of any realistic stake are
 * comfortably above 1, so rounding to a whole number there is harmless, but
 * `--amount`/a wallet's own stake can be a fraction of one sAERO (dust left
 * over from a stake, or someone trying a small amount) — rounding that to the
 * nearest whole number the same way turned a real, nonzero amount into "0"
 * sAERO (0.3) or doubled it to "1" (0.5), the same misrepresentation fmtUsd
 * already avoids for sub-$1 amounts by keeping decimal places below 1.
 */
export function fmtNum(n: number): string {
  if (n !== 0 && Math.abs(n) < 1) return n.toLocaleString("en-US", { maximumFractionDigits: 4 });
  return n.toLocaleString("en-US", { maximumFractionDigits: 0 });
}

function getFlag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? undefined : args[i + 1];
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(`--${name}`);
}

/**
 * Parses a `--name` flag as a positive integer, falling back to `fallback` if
 * the flag is absent. Returns undefined (rather than NaN or a silently-clamped
 * value) if the flag was given but isn't a positive integer, so callers can
 * print a clear usage error. A dangling flag with no value hits the same error
 * path rather than the fallback.
 */
export function parsePositiveIntFlag(args: string[], name: string, fallback: number): number | undefined {
  const raw = getFlag(args, name);
  if (raw === undefined) return hasFlag(args, name) ? undefined : fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** `--amount`: sAERO, any positive number ("25,000" accepted). Same "undefined means print usage" contract. */
export function parseAmountFlag(args: string[], fallback: number | undefined): number | undefined {
  const raw = getFlag(args, "amount");
  if (raw === undefined) return hasFlag(args, "amount") ? undefined : fallback;
  const n = Number(raw.replace(/[,_]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** `--chain`: one of CHAIN_NAMES' keys; absent means every network, `null` a bad value. */
export function parseChainFlag(args: string[]): string | undefined | null {
  const raw = getFlag(args, "chain");
  if (raw === undefined) return hasFlag(args, "chain") ? null : undefined;
  return normalizeChainKey(raw) ?? null;
}

function usageError(message: string) {
  console.error(`${message}\n\n${USAGE}`);
  process.exitCode = 1;
}

/** One line under every table: how fresh the figures are and what they rest on. */
export function scanLine(scan: V3ScanFile, nowMs: number = Date.now()): string {
  const age = scanAgeHours(scan, nowMs);
  const nets = new Set(scan.gauges.map(chainOf)).size;
  const when = age < 1 ? "under an hour ago" : `${Math.round(age)} h ago`;
  const stale = age > STALE_HOURS ? " — older than usual, the hourly scan may be late" : "";
  return `Scanned from Aero's contracts on ${nets} networks ${when}${stale}; fees from the last ${Math.round(scan.windowHours)} h.`;
}

function poolRow(rank: string, name: string, kind: string, chain: string, cols: string[]) {
  return `${padCol(rank, 4)}${padCol(name, 22)}${padCol(kind, 6)}${padCol(chain, 16)}${cols.map((c) => c.padStart(12)).join("")}`;
}

/** `poolName`, marked with `*` when some of its fees/incentives are in a token with no live price (understating its figures). */
export function displayName(g: Parameters<typeof poolName>[0] & { partial?: boolean }): string {
  return `${poolName(g)}${g.partial ? "*" : ""}`;
}

async function cmdPools(args: string[]) {
  const amount = parseAmountFlag(args, DEFAULT_AMOUNT);
  const top = parsePositiveIntFlag(args, "top", DEFAULT_TOP);
  const chain = parseChainFlag(args);
  if (amount === undefined) return usageError("--amount must be a positive number of sAERO.");
  if (top === undefined) return usageError("--top must be a positive whole number.");
  if (chain === null) return usageError(`--chain must be one of: ${Object.keys(CHAIN_NAMES).join(", ")}.`);
  const steadyOnly = hasFlag(args, "steady");

  const scan = await fetchScan();
  const ranked = (steadyOnly ? steadyPools(scan, amount, chain) : rankPools(scan, amount, chain)).slice(0, top);

  if (hasFlag(args, "json")) {
    const pools = ranked.map((r) => ({ ...poolToJson(r.gauge, scan.windowHours, amount), yourUsdPerDay: r.mine }));
    console.log(JSON.stringify({ checkedAt: scan.checkedAt, windowHours: scan.windowHours, amountSAero: amount, steadyOnly, pools }, null, 2));
    return;
  }

  const title = steadyOnly ? "Steadiest pools" : "Pools";
  console.log(`\n${title} for ${fmtNum(amount)} sAERO${chain ? ` on ${chainName(chain)}` : ""}, per day after your stake dilutes the pool:\n`);
  let anyPartial = false;
  if (ranked.length === 0) {
    console.log(steadyOnly ? "  No pool has paid steadily for 24 hourly samples yet." : "  No pool with at least 100,000 sAERO allocated is paying right now.");
  } else if (steadyOnly) {
    console.log(poolRow("#", "Pool", "Type", "Network", ["You/day", "Avg/10K", "Low/10K", "Held"]));
    ranked.forEach((r, i) => {
      const s = r.gauge.steady!;
      anyPartial ||= !!r.gauge.partial;
      console.log(poolRow(String(i + 1), displayName(r.gauge), r.gauge.kind ?? "?", chainName(chainOf(r.gauge)), [fmtUsd(r.mine), fmtUsd(s.avgPer10k), fmtUsd(s.minPer10k), `${s.held}/${s.of} h`]));
    });
  } else {
    console.log(poolRow("#", "Pool", "Type", "Network", ["You/day", "Fees/day", "Incent/day", "sAERO", "Trend"]));
    ranked.forEach((r, i) => {
      const g = r.gauge;
      anyPartial ||= !!g.partial;
      const t = trendOf(g, scan.windowHours);
      const trend = t.change === undefined || t.label === "steady" ? t.label : `${t.label === "rising" ? "+" : ""}${Math.round(t.change * 100)}%`;
      console.log(poolRow(String(i + 1), displayName(g), g.kind ?? "?", chainName(chainOf(g)), [fmtUsd(r.mine), fmtUsd(g.feesUsdPerDay), fmtUsd(g.incentivesUsdPerDay), fmtNum(g.weight), trend]));
    });
  }
  if (anyPartial) console.log("\n* some of a starred pool's fees or incentives came in a token with no live price yet, so its figures understate what it actually pays.");
  console.log(`\n${scanLine(scan)}\n`);
}

function printTimers(w: WalletStakes, nowSec: number = Date.now() / 1000) {
  const timers = timersByChain(w);
  const keys = Object.keys(CHAIN_NAMES).filter((k) => k in timers);
  if (keys.length) console.log(`Your 47 h timers: ${keys.map((k) => `${chainName(k)} ${untilText(timers[k], nowSec)}`).join(" · ")}`);
  else if (!w.failed.length) console.log("Not allocated yet: the first allocation has no wait.");
  if (w.failed.length) console.log(`Not read (network did not answer): ${w.failed.map(chainName).join(", ")}`);
}

async function cmdRecommend(args: string[]) {
  const rawAddress = getFlag(args, "address");
  const address = rawAddress !== undefined ? parseAddress(rawAddress) : undefined;
  const amountFlag = parseAmountFlag(args, undefined);
  const chain = parseChainFlag(args);
  if (hasFlag(args, "amount") && amountFlag === undefined) return usageError("--amount must be a positive number of sAERO.");
  if (hasFlag(args, "address") && address === undefined) return usageError("--address must be a 0x… wallet address.");
  if (amountFlag !== undefined && address !== undefined) return usageError("Pass either --amount or --address, not both.");
  if (amountFlag === undefined && address === undefined) return usageError("recommend needs --amount <sAERO> or --address <0x…>.");
  if (chain === null) return usageError(`--chain must be one of: ${Object.keys(CHAIN_NAMES).join(", ")}.`);

  const [scan, wallet] = await Promise.all([fetchScan(), address ? readWalletStakes(address) : Promise.resolve(undefined)]);
  const amount = amountFlag ?? wallet!.totalSAero;
  if (!(amount > 0)) {
    console.log(`\nNo sAERO stake in ${address} on Base — nothing to allocate. Stake AERO on app.aero.xyz first.\n`);
    return;
  }
  const others = wallet ? withoutOwnSAero(scan, wallet) : scan;
  const pools = rankPools(others, amount, chain).map((r) => r.gauge);
  const { split, steady } = steadySplitWithMoveCost(pools, amount, scan.moveCostUsd);
  const pays = split.reduce((a, s) => a + s.perDay, 0);
  const current = wallet ? currentSplitPays(wallet, scan) : undefined;
  const moveIn = moveInCost(split, scan);

  if (hasFlag(args, "json")) {
    const rows = split.map((s) => ({ ...poolToJson(s.gauge, scan.windowHours, s.amount), percent: Math.round(s.share * 100), sAero: s.amount }));
    console.log(
      JSON.stringify(
        {
          checkedAt: scan.checkedAt,
          amountSAero: amount,
          amountTruncated: wallet ? walletTruncated(wallet) : false,
          steady,
          split: rows,
          splitUsdPerDay: pays,
          current: current ?? null,
          timers: wallet ? timersByChain(wallet) : null,
          notRead: wallet ? wallet.failed : null,
          moveInUsd: moveIn,
          allocateUrl: ALLOCATE_URL,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`\n${steady ? "Steady pick: " : ""}Suggested split for ${fmtNum(amount)} sAERO${chain ? ` on ${chainName(chain)}` : ""}:\n`);
  if (wallet && walletTruncated(wallet)) {
    console.log(`Note: this wallet has ${wallet.count} sAERO stakes; only the first ${MAX_STAKES} were read, so the amount above is a floor, not the full total.\n`);
  }
  if (split.length === 0) {
    const reason = !pools.length
      ? "No paying pools meet the 100,000 sAERO minimum for this selection."
      : pools.every((g) => chainOf(g) !== "base" && scan.moveCostUsd?.[chainOf(g)]?.usd === undefined)
        ? "Pools are paying, but the move fee is unavailable."
        : "At this amount, estimated earnings over 47 h don’t cover the move fee.";
    console.log(`  ${reason}\n`);
    return;
  }
  console.log(poolRow("%", "Pool", "Type", "Network", ["sAERO", "You/day"]));
  for (const s of split) {
    console.log(poolRow(`${Math.round(s.share * 100)}`, displayName(s.gauge), s.gauge.kind ?? "?", chainName(chainOf(s.gauge)), [fmtNum(s.amount), fmtUsd(s.perDay)]));
  }
  if (split.some((s) => s.gauge.partial)) console.log("\n* some of a starred pool's fees or incentives came in a token with no live price yet, so its figures understate what it actually pays.");
  console.log(`\nAbout ${fmtUsd(pays)} a day in total, at today's rates.`);
  if (moveIn && moveIn.usd > 0 && pays > 0) {
    const left = pays * (ALLOCATION_HOLD_HOURS / 24) - moveIn.usd;
    console.log(
      `Moving into ${moveIn.chains.map(chainName).join(", ")} costs about ${fmtUsd(moveIn.usd)} once, ${paybackText(moveIn.usd, pays)} of this; about ${fmtUsd(left)} left over the ${ALLOCATION_HOLD_HOURS} h hold.`,
    );
  }
  if (wallet && current) {
    if (current.placedSAero > 0) console.log(`Your current split pays about ${fmtUsd(current.usdPerDay)} a day.`);
    printTimers(wallet);
  }
  console.log(`\nEnter it on ${ALLOCATE_URL} (Aero has no link that pre-fills a split).`);
  console.log(`\n${scanLine(scan)}\n`);
}

/** Shapes a wallet for --json, matching the MCP `get_my_stakes` tool's response. */
export function walletToJson(w: WalletStakes) {
  return {
    address: w.address,
    stakeCount: w.count,
    totalSAero: w.totalSAero,
    truncated: walletTruncated(w),
    stakes: w.stakes.map((s) => ({ id: s.id.toString(), sAero: s.sAero, chains: s.chains })),
    timers: timersByChain(w),
    notRead: w.failed,
  };
}

async function cmdMyStakes(args: string[]) {
  const rawAddress = args.find((a) => !a.startsWith("--"));
  const address = rawAddress !== undefined ? parseAddress(rawAddress) : undefined;
  if (address === undefined) return usageError("my-stakes needs a 0x… wallet address.");
  const [wallet, scan] = await Promise.all([readWalletStakes(address), fetchScan()]);
  const current = currentSplitPays(wallet, scan);

  if (hasFlag(args, "json")) {
    console.log(JSON.stringify({ ...walletToJson(wallet), currentUsdPerDay: current.usdPerDay }, null, 2));
    return;
  }
  if (wallet.count === 0) {
    console.log(`\nNo sAERO stake in ${address} on Base.\n`);
    return;
  }
  const byGauge = new Map(scan.gauges.map((g) => [`${chainOf(g)}:${g.gauge.toLowerCase()}`, g]));
  console.log(`\n${wallet.count} ${wallet.count === 1 ? "stake" : "stakes"}, ${fmtNum(wallet.totalSAero)} sAERO${wallet.count > MAX_STAKES ? ` (first ${MAX_STAKES} read)` : ""}:\n`);
  for (const st of wallet.stakes) {
    console.log(`  Stake #${st.id}: ${fmtNum(st.sAero)} sAERO`);
    for (const [chain, c] of Object.entries(st.chains)) {
      if (!c.lastAllocated && c.allocations.length === 0) continue;
      const placed = c.allocations.map((a) => {
        const g = byGauge.get(`${chain}:${a.gauge.toLowerCase()}`);
        return `${g ? poolName(g) : a.gauge} ${fmtNum(a.amount)}`;
      });
      console.log(`    ${chainName(chain)}: moves ${untilText(c.readyAt)}${placed.length ? ` — ${placed.join(", ")}` : ""}`);
    }
  }
  console.log(`\nCurrent split pays about ${fmtUsd(current.usdPerDay)} a day at today's rates.`);
  printTimers(wallet);
  console.log(`\nRun \`aero-vote-radar recommend --address ${address}\` for a better split, if there is one.\n`);
}

/**
 * Whether `command` is a request for help rather than a mistake — no arguments
 * at all, or an explicit help flag. Both print the same text; only the exit code
 * differs, because a script that runs `aero-vote-radar poolz` and reads $? needs
 * to be told it typed something wrong.
 */
function isHelpRequest(command: string | undefined): boolean {
  return command === undefined || command === "help" || command === "--help" || command === "-h";
}

const USAGE = `aero-vote-radar — where sAERO earns the most on Aero, across its networks

Commands:
  pools [--amount N] [--chain NAME] [--top N] [--steady] [--json]
      Rank pools by what N sAERO (default ${fmtNum(DEFAULT_AMOUNT)}) earns a day after your
      stake dilutes the pool. --steady shows only pools that kept paying hour
      after hour. --chain: ${Object.keys(CHAIN_NAMES).join(", ")}.

  recommend (--amount N | --address 0x...) [--chain NAME] [--json]
      Split evenly across up to 3 steady pools. If none qualifies, suggest the
      best split after dilution in 5% steps. --address reads your sAERO on-chain
      and adds your current split and your 47 h timers on each network.

  my-stakes <address> [--json]
      Your stakes, what each has allocated where, the 47 h timer on each
      network and what your current split pays a day.

Figures come from the hourly scan behind aero.deftools.xyz (set
AERO_RADAR_DATA_URL to read another copy). Read-only: no keys, no signing.
Pass --json to any command for machine-readable output.
`;

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case "pools":
      return cmdPools(rest);
    case "recommend":
      return cmdRecommend(rest);
    case "my-stakes":
      return cmdMyStakes(rest);
    default: {
      // An unrecognised command exits non-zero: printing usage and reporting
      // success meant a typo in a script looked exactly like a completed run.
      if (isHelpRequest(command)) {
        console.log(USAGE);
        return;
      }
      usageError(`Unknown command: ${command}`);
    }
  }
}

// Only run when executed directly, not when tests import the parsers. realpath,
// because npx runs the bin through a symlink while import.meta.url is the real file.
const isMainModule = process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMainModule) {
  main().catch((err) => {
    console.error(`Error: ${formatError(err)}`);
    process.exitCode = 1;
  });
}
