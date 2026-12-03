import { describe, expect, it } from "vitest";
import { evaluateProfitability } from "../src/engine/profitability.js";

const base = {
  borrowedAmount: 100_000_000n,
  quotedReturn: 100_300_000n,
  flashLoanPremiumBps: 5n,
  gasUnits: 200_000n,
  maxFeePerGasWei: 10_000_000_000n,
  ethPriceInQuoteWad: 3_000n * 10n ** 18n,
  quoteTokenDecimals: 6,
  minProfit: 1_000n,
  maxQuoteAgeMs: 5_000,
  quoteTimestampMs: 10_000,
  nowMs: 11_000
};

describe("evaluateProfitability", () => {
  it("accounts for Aave premium and converts gas to USDC base units", () => {
    const result = evaluateProfitability(base);
    expect(result.grossAfterRepayment).toBe(250_000n);
    expect(result.estimatedGasCostInQuote).toBe(6_000_000n);
    expect(result.netProfit).toBe(-5_750_000n);
    expect(result.isProfitable).toBe(false);
  });
  it("rejects stale quotes", () => {
    expect(evaluateProfitability({ ...base, nowMs: 20_000 }).rejectionReasons).toContain("quote is stale");
  });
  it("rejects future-dated quotes", () => {
    expect(evaluateProfitability({ ...base, quoteTimestampMs: 99_000 }).rejectionReasons).toContain("quote timestamp is in the future");
  });
  it("rejects invalid decimal configuration", () => {
    expect(evaluateProfitability({ ...base, quoteTokenDecimals: 19 }).rejectionReasons)
      .toContain("quote token decimals must be an integer between 0 and 18");
  });
});
