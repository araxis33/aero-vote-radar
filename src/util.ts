/** Runs `fn` over `items` with at most `concurrency` in flight at once, preserving input order in the result. */
export async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;

  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

/**
 * Validates that a string looks like an EVM address: `0x` followed by exactly
 * 40 hex characters, excluding the all-zero address.
 *
 * The zero address is well-formed but can never hold a stake: VotingEscrow's
 * `balanceOf` is a standard ERC-721 `balanceOf`, which OpenZeppelin's
 * implementation (and every other compliant one) reverts for `address(0)`
 * rather than returning 0. Accepting it here would mean this one
 * wallet-shaped bad input to --address/my-stakes silently hits the chain and
 * surfaces as a raw "execution reverted" instead of the same clear usage
 * error every other malformed address already gets.
 */
export function isValidAddress(address: string): boolean {
  return /^0x[a-fA-F0-9]{40}$/.test(address) && !/^0x0{40}$/i.test(address);
}

/**
 * Trims `raw` and returns it if the result is a valid address, undefined
 * otherwise.
 *
 * `isValidAddress` anchors on `^`/`$`, so an otherwise-good address wrapped in
 * incidental whitespace (a trailing newline from a shell variable or a
 * pasted/MCP-tool-call value, a leading space from a copy-paste) fails it
 * outright and surfaces as the same "not a wallet address" error a genuinely
 * malformed one gets — even though the address itself is fine. Every caller
 * needs the trimmed string anyway (it's what actually goes on-chain), so this
 * trims once and hands back the value to use, rather than leaving each call
 * site to trim separately or forget to.
 */
export function parseAddress(raw: string): string | undefined {
  const trimmed = raw.trim();
  return isValidAddress(trimmed) ? trimmed : undefined;
}

/**
 * Reduces a thrown value to a single-line message, for both CLI error output
 * and MCP tool error results. viem errors (the common case here — a failed
 * RPC call) carry a concise `.shortMessage` but their `.message` is a
 * multi-paragraph dump of docs links, metaMessages, and version info;
 * surfacing that (or the raw Error, stack trace and all) buries the actual
 * problem in noise.
 */
export function formatError(err: unknown): string {
  if (err instanceof Error) {
    const shortMessage = (err as { shortMessage?: unknown }).shortMessage;
    return typeof shortMessage === "string" ? shortMessage : err.message;
  }
  return String(err);
}

/**
 * Strips ASCII control characters (0x00–0x1F, 0x7F) and Unicode bidirectional/
 * invisible formatting characters from a token's on-chain `symbol()` return value.
 *
 * `symbol()` is a free-form string on a permissionless ERC-20 contract — anyone
 * can deploy a token whose symbol is itself raw control bytes, an ANSI/terminal
 * escape sequence included. That string flows straight into `poolName`
 * (src/radar.ts) and from there into the CLI's plain `console.log` table
 * (src/cli.ts), where a terminal interprets escape sequences rather than
 * displaying them as text — clearing the screen, moving the cursor, or
 * overwriting earlier output with spoofed text. `--json` and the MCP server
 * already escape control characters via `JSON.stringify`, but sanitizing once
 * where the symbol is first read (src/v3.ts's `readPoolMeta`) covers every
 * consumer, the plain-text tables included.
 *
 * The bidi overrides/embeddings (U+202A–U+202E) and isolates (U+2066–U+2069)
 * are not ASCII control bytes, so the check above misses them — but a terminal
 * (and a browser rendering the same symbol on the web page) still honours them
 * as display-order controls, the same "Trojan Source"-style trick
 * (CVE-2021-42574) applied to a token symbol instead of source code: a
 * malicious token can make its own ticker read as a trusted one in the table
 * without changing a single visible character, which `JSON.stringify`
 * escaping `--json`/the MCP server already relies on for the control bytes
 * above does nothing to stop either, since they're valid, printable Unicode.
 *
 * The zero-width characters in U+200B–U+200F (zero-width space, ZWNJ, ZWJ,
 * plus the LRM/RLM marks already covered for the bidi reason above), U+2060
 * (word joiner), U+FEFF (zero-width no-break space / BOM) and U+00AD (soft
 * hyphen) are the same kind of risk from the other direction: instead of
 * reordering a symbol's visible characters, they hide inside it, invisibly. A
 * token symbol of "USD\u200bC" prints and displays identically to "USDC" in a
 * terminal, the web page and `--json`'s escaped output alike (none of those
 * three render a zero-width character as anything), so a pool paying out in a
 * fake token can impersonate a real one's ticker in every list this radar
 * produces with nothing to tell the two apart by eye.
 */
export function sanitizeSymbol(raw: string): string {
  return raw.replace(/[\x00-\x1f\x7f\u00ad\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, "");
}

/**
 * Pads `value` to `width` for a fixed-width table column, truncating with an
 * ellipsis first if it's already at or past `width`.
 *
 * Pool symbols come straight from on-chain token metadata with no length
 * limit, and `String.prototype.padEnd` is a no-op once the input reaches the
 * target width — so an 18-character-or-longer symbol (several already exist
 * in live data, e.g. `vAMM-VIRTUAL/cbBTC`) printed with a bare `.padEnd(18)`
 * runs straight into the next column with no separator, merging the two in
 * the CLI's human-readable table output. Truncating first guarantees at least
 * one space of separation regardless of how long the value is.
 */
export function padCol(value: string, width: number): string {
  if (value.length < width) return value.padEnd(width);
  if (width <= 2) return value.slice(0, width);
  return `${value.slice(0, width - 2)}…`.padEnd(width);
}

