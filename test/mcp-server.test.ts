import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { chainSchema, nullable, resolveSAero } from "../src/mcp-server.js";

// A valid `address` reads the wallet over RPC, so that branch is exercised live
// via the MCP server and the CLI; these cover every branch that doesn't.

test("resolveSAero rejects passing both amount and address", async () => {
  await assert.rejects(() => resolveSAero(25000, "0x1234567890123456789012345678901234567890"), /Pass either amount or address, not both/);
});

test("resolveSAero rejects passing neither", async () => {
  await assert.rejects(() => resolveSAero(undefined, undefined), /Provide either amount .* or address/);
});

test("resolveSAero rejects something that is not an address", async () => {
  await assert.rejects(() => resolveSAero(undefined, "0x123"), /Not a wallet address/);
});

test("resolveSAero returns the given amount unchanged when no address is given", async () => {
  assert.deepEqual(await resolveSAero(25000, undefined), { amount: 25000, wallet: undefined });
});

test("chainSchema accepts any case and incidental whitespace, like the CLI's --chain", () => {
  assert.equal(chainSchema.parse("Arbitrum"), "arbitrum");
  assert.equal(chainSchema.parse(" base\n"), "base");
  assert.equal(chainSchema.parse(undefined), undefined);
});

test("chainSchema rejects an unknown network", () => {
  assert.throws(() => chainSchema.parse("eth"));
});

// A client that builds a fixed-shape arguments object (rather than omitting
// unset keys) has no way to encode "absent" except `null` — undefined isn't
// representable in JSON at all. Every optional/defaulted field here is
// documented as "omit this for <default>", so an explicit `null` must mean
// the same as omitting it, not a type-mismatch error that never says why.
test("chainSchema treats an explicit null the same as omitting the field", () => {
  assert.equal(chainSchema.parse(null), undefined);
});

test("nullable: null is treated as absent for both optional() and default() schemas", () => {
  assert.equal(nullable(z.string().optional()).parse(null), undefined);
  assert.equal(nullable(z.string().optional()).parse(undefined), undefined);
  assert.equal(nullable(z.string().optional()).parse("0xabc"), "0xabc");
  assert.equal(nullable(z.number().positive().default(15)).parse(null), 15);
  assert.equal(nullable(z.number().positive().default(15)).parse(undefined), 15);
  assert.equal(nullable(z.number().positive().default(15)).parse(5), 5);
  // Not a blanket bypass: a genuinely wrong type is still rejected.
  assert.throws(() => nullable(z.number().positive()).parse("not a number"));
});
