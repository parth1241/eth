import { describe, expect, it } from "vitest";
import { evaluateProfitability } from "../src/engine/profitability.js";

const base = {
  borrowedAmount: 100_000_000n,
  quotedReturn: 100_300_000n,
  flashLoanPremiumBps: 5n,
  gasUnits: 200_000n,
  maxFeePerGasWei: 10_000_000_000n,
  ethPriceInQuoteWad: 3_000n * 10n ** 18n,
  minProfit: 1_000n,
  maxQuoteAgeMs: 5_000,
  quoteTimestampMs: 10_000,
  nowMs: 11_000
};

describe("evaluateProfitability", () => {
  it("accounts for premium and gas", () => {
    const result = evaluateProfitability(base);
    expect(result.grossAfterRepayment).toBe(299_950n);
    expect(result.estimatedGasCostInQuote).toBe(6_000_000n);
    expect(result.netProfit).toBe(-5_700_050n);
    expect(result.isProfitable).toBe(false);
  });
  it("rejects stale quotes", () => {
    expect(evaluateProfitability({ ...base, nowMs: 20_000 }).rejectionReasons).toContain("quote is stale");
  });
  it("rejects future-dated quotes", () => {
    expect(evaluateProfitability({ ...base, quoteTimestampMs: 99_000 }).rejectionReasons).toContain("quote timestamp is in the future");
  });
});
