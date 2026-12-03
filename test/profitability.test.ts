import { describe, expect, it } from "vitest";
import { deriveEthPriceInQuoteWad, evaluateProfitability } from "../src/engine/profitability.js";

const base = {
  borrowedAmount: 100_000_000n,
  quotedReturn: 100_300_000n,
  quoteIncludesPoolFees: true,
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
    expect(result.poolFeesIncludedInQuote).toBe(true);
    expect(result.poolFeeDeductedSeparately).toBe(0n);
    expect(result.flashLoanPremium).toBe(50_000n);
    expect(result.repaymentAmount).toBe(100_050_000n);
    expect(result.grossAfterRepayment).toBe(250_000n);
    expect(result.estimatedGasCostInQuote).toBe(6_000_000n);
    expect(result.netProfit).toBe(-5_750_000n);
    expect(result.isProfitable).toBe(false);
  });

  it("prevents double-counting pool fees when quoteIncludesPoolFees is true", () => {
    const result = evaluateProfitability({
      ...base,
      quoteIncludesPoolFees: true,
      unincludedPoolFeeBps: 30n
    });
    expect(result.isProfitable).toBe(false);
    expect(result.rejectionReasons).toContain(
      "cannot deduct unincludedPoolFeeBps when quote already includes pool fees"
    );
  });

  it("fails closed when quote excludes pool fees without explicit fee bps", () => {
    const result = evaluateProfitability({
      ...base,
      quoteIncludesPoolFees: false
    });
    expect(result.isProfitable).toBe(false);
    expect(result.rejectionReasons).toContain(
      "quote excludes pool fees without explicit unincludedPoolFeeBps"
    );
  });

  it("deducts pool fee exactly once when quoteIncludesPoolFees is false and fee bps is supplied", () => {
    const result = evaluateProfitability({
      ...base,
      quotedReturn: 110_000_000n,
      quoteIncludesPoolFees: false,
      unincludedPoolFeeBps: 30n
    });
    // 0.30% of 110_000_000 = 330_000
    expect(result.poolFeeDeductedSeparately).toBe(330_000n);
    expect(result.grossAfterRepayment).toBe(110_000_000n - 330_000n - 100_050_000n);
    expect(result.isProfitable).toBe(true);
  });

  it("evaluates worst-case slippage return and block freshness", () => {
    const result = evaluateProfitability({
      ...base,
      quotedReturn: 110_000_000n,
      minQuotedReturn: 105_000_000n,
      quoteBlockNumber: 21_000_000n,
      currentBlockNumber: 21_000_005n,
      maxBlockLag: 2n
    });
    expect(result.isProfitable).toBe(false);
    expect(result.rejectionReasons).toContain("quote block is stale");

    const fresh = evaluateProfitability({
      ...base,
      quotedReturn: 110_000_000n,
      minQuotedReturn: 105_000_000n,
      quoteBlockNumber: 21_000_000n,
      currentBlockNumber: 21_000_001n,
      maxBlockLag: 2n
    });
    expect(fresh.isProfitable).toBe(true);
    expect(fresh.passesWorstCaseSlippage).toBe(false);
    expect(fresh.worstCaseNetProfit).toBe(105_000_000n - 100_050_000n - 6_000_000n);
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

  it("derives unit-safe ETH price in WAD from WETH quote", () => {
    const usdcWad = deriveEthPriceInQuoteWad(10n ** 18n, 3_250_000_000n, 6);
    expect(usdcWad).toBe(3_250n * 10n ** 18n);

    const daiWad = deriveEthPriceInQuoteWad(10n ** 18n, 3_250n * 10n ** 18n, 18);
    expect(daiWad).toBe(3_250n * 10n ** 18n);
  });
});
