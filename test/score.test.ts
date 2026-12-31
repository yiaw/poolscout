import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parsePools } from "../src/coingecko.ts";
import { analyzePool, rankPools } from "../src/score.ts";

const fixture = JSON.parse(readFileSync(new URL("../fixtures/new-pools-solana.json", import.meta.url), "utf8"));
const now = new Date(fixture._demo_now);
const pools = parsePools(fixture);

test("parser resolves base token and dex from included entities", () => {
  assert.equal(pools.length, 5);
  assert.equal(pools[0].symbol, "HARBOR");
  assert.equal(pools[0].dex, "Raydium");
  assert.equal(pools[0].reserveUsd, 486000);
  assert.equal(pools[0].volume24hUsd, 540000);
  assert.equal(pools[0].buys24h, 1820);
});

test("healthy pool scores lower risk than a fresh thin pump", () => {
  const healthy = analyzePool(pools[0], now);
  const fresh = analyzePool(pools[1], now);
  assert.ok(healthy.riskScore < 35, `healthy=${healthy.riskScore}`);
  assert.ok(fresh.riskScore > 70, `fresh=${fresh.riskScore}`);
  assert.equal(fresh.verdict, "avoid");
  assert.ok(fresh.flags.some((f) => f.code === "thin-liquidity"));
  assert.ok(fresh.flags.some((f) => f.code === "very-new"));
});

test("wash-like churn is flagged from volume far above reserves", () => {
  const wash = analyzePool(pools[2], now);
  assert.ok(wash.flags.some((f) => f.code === "extreme-churn"));
  assert.ok(wash.riskScore >= 55);
});

test("ranking puts lowest risk first and every score is explainable", () => {
  const ranked = rankPools(pools, now);
  assert.equal(ranked[0].pool.symbol, "HARBOR");
  for (const item of ranked) {
    assert.ok(item.riskScore >= 0 && item.riskScore <= 100);
    assert.ok(item.reasons.length + item.flags.length >= 3);
    assert.ok(item.summary.length > 20);
  }
});

test("parser tolerates missing numeric fields", () => {
  const parsed = parsePools({ data: [{ id: "solana_x", attributes: { name: "X / SOL", pool_created_at: "2026-12-06T00:00:00Z" }, relationships: {} }], included: [] });
  assert.equal(parsed[0].reserveUsd, 0);
  assert.equal(parsed[0].symbol, "X");
});

// A calm, established pool; each degenerate-data test breaks one field.
const calmPool = {
  id: "solana_calm", address: "CalmPool", name: "CALM / SOL", symbol: "CALM",
  baseTokenAddress: "", dex: "Raydium", createdAt: "2026-12-05T00:00:00Z",
  priceUsd: 1, reserveUsd: 500_000, fdvUsd: 1_000_000, marketCapUsd: null,
  volume24hUsd: 100_000, volume1hUsd: 0, priceChange24hPct: 5, priceChange1hPct: 0,
  buys24h: 500, sells24h: 480, buyers24h: 300, sellers24h: 280,
};

test("volume against zero reported reserves is extreme churn, not no activity", () => {
  const drained = analyzePool({ ...calmPool, reserveUsd: 0, volume24hUsd: 900_000 }, now);
  assert.ok(drained.flags.some((f) => f.code === "extreme-churn"));
  assert.ok(!drained.flags.some((f) => f.code === "no-activity"));
  assert.notEqual(drained.verdict, "watch");

  const idle = analyzePool({ ...calmPool, reserveUsd: 0, volume24hUsd: 0 }, now);
  assert.ok(idle.flags.some((f) => f.code === "no-activity"));
  assert.ok(!idle.flags.some((f) => f.code === "extreme-churn"));
});

test("NaN or infinite fields never read as calm", () => {
  const broken = analyzePool({ ...calmPool, reserveUsd: Number.NaN, priceChange24hPct: Number.NaN }, now);
  assert.ok(broken.flags.some((f) => f.code === "thin-liquidity"));
  assert.ok(broken.flags.some((f) => f.code === "missing-price-data"));
  assert.notEqual(broken.verdict, "watch");
  for (const line of [...broken.flags.map((f) => f.label), ...broken.reasons]) {
    assert.ok(!line.includes("NaN"), line);
  }

  const infinite = analyzePool({ ...calmPool, priceChange24hPct: Number.POSITIVE_INFINITY }, now);
  assert.ok(infinite.flags.some((f) => f.code === "missing-price-data"));
  assert.ok(!infinite.flags.some((f) => f.label.includes("Infinity")));
});

test("negative amounts count as zero, not as negative dollars", () => {
  const negative = analyzePool({ ...calmPool, reserveUsd: -5_000, volume24hUsd: -100 }, now);
  const thin = negative.flags.find((f) => f.code === "thin-liquidity");
  assert.equal(thin.label, "only $0 in reserves");
  assert.ok(negative.flags.some((f) => f.code === "no-activity"));
});
