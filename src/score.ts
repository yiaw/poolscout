import type { Pool } from "./coingecko.ts";

export interface Flag { code: string; label: string; points: number }
export interface Analysis {
  pool: Pool;
  ageHours: number;
  riskScore: number; // 0 = calmest, 100 = riskiest
  verdict: "watch" | "caution" | "avoid";
  flags: Flag[];
  reasons: string[];
  summary: string;
}

const clamp = (n: number) => Math.max(0, Math.min(100, Math.round(n)));
export const usd = (n: number): string =>
  n >= 1_000_000 ? `$${(n / 1_000_000).toFixed(2)}M`
  : n >= 1_000 ? `$${(n / 1_000).toFixed(1)}k`
  : `$${n.toFixed(0)}`;

/**
 * Explainable risk score for a brand-new Solana pool.
 * Every point comes from a named flag, so the report can show its work.
 * This is a triage heuristic, not financial advice and not a safety guarantee.
 */
export function analyzePool(pool: Pool, now: Date = new Date()): Analysis {
  const flags: Flag[] = [];
  const reasons: string[] = [];
  const created = Date.parse(pool.createdAt);
  const ageHours = Number.isFinite(created) ? Math.max(0, (now.getTime() - created) / 3_600_000) : 0;

  // Degenerate feed data must never read as calm. Every NaN comparison is
  // false, so a NaN reserve used to fall through to "reserves give some
  // exit depth" and a NaN price move to "contained". Missing, negative, or
  // non-finite amounts count as zero; an unknown price move is flagged.
  const nonNeg = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);
  const reserveUsd = nonNeg(pool.reserveUsd);
  const volume24hUsd = nonNeg(pool.volume24hUsd);
  const fdvUsd = nonNeg(pool.fdvUsd);
  const buys24h = nonNeg(pool.buys24h);
  const sells24h = nonNeg(pool.sells24h);
  const priceChange24hPct = Number.isFinite(pool.priceChange24hPct) ? pool.priceChange24hPct : null;

  // Liquidity depth: can you exit without moving the price yourself?
  if (reserveUsd < 2_500) flags.push({ code: "thin-liquidity", label: `only ${usd(reserveUsd)} in reserves`, points: 30 });
  else if (reserveUsd < 15_000) flags.push({ code: "thin-liquidity", label: `thin reserves (${usd(reserveUsd)})`, points: 20 });
  else if (reserveUsd < 60_000) flags.push({ code: "modest-liquidity", label: `modest reserves (${usd(reserveUsd)})`, points: 10 });
  else reasons.push(`reserves of ${usd(reserveUsd)} give some exit depth`);

  // Age: most new pools die in their first hours.
  if (ageHours < 1) flags.push({ code: "very-new", label: `pool is ${Math.round(ageHours * 60)} minute${Math.round(ageHours * 60) === 1 ? "" : "s"} old`, points: 26 });
  else if (ageHours < 6) flags.push({ code: "very-new", label: `pool is only ${ageHours.toFixed(1)}h old`, points: 14 });
  else if (ageHours < 24) flags.push({ code: "new", label: `pool is ${ageHours.toFixed(0)}h old`, points: 7 });
  else reasons.push(`pool has survived ${ageHours.toFixed(0)}h`);

  // Churn: 24h volume many times the reserves smells like wash activity or a frenzy.
  // Real volume against zero reported reserves is the extreme end of that,
  // not "no activity": there is trading, but no reported exit depth under it.
  const churn = reserveUsd > 0 ? volume24hUsd / reserveUsd : 0;
  if (reserveUsd === 0 && volume24hUsd > 0) flags.push({ code: "extreme-churn", label: `24h volume is ${usd(volume24hUsd)} against zero reported reserves`, points: 22 });
  else if (churn > 40) flags.push({ code: "extreme-churn", label: `24h volume is ${churn.toFixed(0)}x reserves (wash-like churn)`, points: 22 });
  else if (churn > 12) flags.push({ code: "high-churn", label: `24h volume is ${churn.toFixed(1)}x reserves`, points: 13 });
  else if (churn > 0.05) reasons.push(`volume/reserves ratio ${churn.toFixed(1)}x looks like real trading, not churn`);
  else flags.push({ code: "no-activity", label: "almost no trading volume yet", points: 10 });

  // Price violence in either direction. Unknown is not contained.
  if (priceChange24hPct === null) {
    flags.push({ code: "missing-price-data", label: "24h price change data is missing, the move cannot be checked", points: 6 });
  } else {
    const move = Math.abs(priceChange24hPct);
    if (move > 300) flags.push({ code: "violent-move", label: `price moved ${priceChange24hPct.toFixed(0)}% in 24h`, points: 16 });
    else if (move > 100) flags.push({ code: "violent-move", label: `price moved ${priceChange24hPct.toFixed(0)}% in 24h`, points: 11 });
    else if (move > 45) flags.push({ code: "sharp-move", label: `price moved ${priceChange24hPct.toFixed(0)}% in 24h`, points: 6 });
    else reasons.push(`24h price move is contained (${priceChange24hPct.toFixed(1)}%)`);
  }

  // One-sided flow: everyone buying (exit liquidity) or everyone selling (dump).
  const txTotal = buys24h + sells24h;
  if (txTotal >= 20) {
    const buyShare = buys24h / txTotal;
    if (buyShare > 0.85) flags.push({ code: "one-sided-buys", label: `${Math.round(buyShare * 100)}% of trades are buys, late buyers may be exit liquidity`, points: 10 });
    else if (buyShare < 0.3) flags.push({ code: "sell-pressure", label: `only ${Math.round(buyShare * 100)}% of trades are buys, sellers are leaving`, points: 10 });
    else reasons.push(`buy/sell flow is two-sided (${Math.round(buyShare * 100)}% buys)`);
  } else {
    flags.push({ code: "few-trades", label: `only ${txTotal} trades in 24h`, points: 8 });
  }

  // Valuation vs depth: huge FDV on tiny reserves is a trap door.
  if (fdvUsd > 0 && reserveUsd > 0) {
    const ratio = fdvUsd / reserveUsd;
    if (ratio > 120) flags.push({ code: "fdv-trap", label: `FDV is ${ratio.toFixed(0)}x the reserves`, points: 12 });
    else if (ratio > 50) flags.push({ code: "fdv-trap", label: `FDV is ${ratio.toFixed(0)}x the reserves`, points: 7 });
    else reasons.push(`FDV/reserves ratio ${ratio.toFixed(1)}x is not extreme`);
  }

  // Unique traders: few wallets doing everything = concentration.
  const traders = nonNeg(pool.buyers24h) + nonNeg(pool.sellers24h);
  if (traders > 0 && traders < 40) flags.push({ code: "few-traders", label: `only ${traders} unique traders in 24h`, points: 8 });
  else if (traders >= 300) reasons.push(`${traders} unique traders in 24h`);

  const riskScore = clamp(flags.reduce((sum, f) => sum + f.points, 0));
  const verdict = riskScore >= 60 ? "avoid" : riskScore >= 35 ? "caution" : "watch";
  const topFlags = [...flags].sort((a, b) => b.points - a.points).slice(0, 2).map((f) => f.label);
  const summary =
    verdict === "avoid"
      ? `Skip for now: ${topFlags.join("; ")}.`
      : verdict === "caution"
        ? `Only with eyes open: ${topFlags.join("; ") || "several soft warnings"}.`
        : `Calmest of this batch: ${reasons[0] ?? "no major flags"}, still a new pool, size accordingly.`;

  return { pool, ageHours, riskScore, verdict, flags, reasons, summary };
}

export function rankPools(pools: Pool[], now: Date = new Date()): Analysis[] {
  return pools.map((p) => analyzePool(p, now)).sort((a, b) => a.riskScore - b.riskScore);
}
