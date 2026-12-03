export interface ProfitabilityInput {
  borrowedAmount: bigint;
  quotedReturn: bigint;
  /** Minimum return after slippage tolerance (optional). */
  minQuotedReturn?: bigint;
  /** Explicitly records whether quotedReturn already reflects all DEX pool swap fees. */
  quoteIncludesPoolFees: boolean;
  /** Optional pool fee in bps to deduct ONLY when quoteIncludesPoolFees is false. */
  unincludedPoolFeeBps?: bigint;
  flashLoanPremiumBps: bigint;
  gasUnits: bigint;
  maxFeePerGasWei: bigint;
  /** Quote-asset value of one ETH, scaled by 1e18. */
  ethPriceInQuoteWad: bigint;
  quoteTokenDecimals: number;
  minProfit: bigint;
  maxQuoteAgeMs: number;
  quoteTimestampMs: number;
  nowMs: number;
  /** Optional block-freshness bounds. */
  quoteBlockNumber?: bigint;
  currentBlockNumber?: bigint;
  maxBlockLag?: bigint;
}

export interface ProfitabilityResult {
  isProfitable: boolean;
  poolFeesIncludedInQuote: boolean;
  poolFeeDeductedSeparately: bigint;
  flashLoanPremium: bigint;
  repaymentAmount: bigint;
  grossAfterRepayment: bigint;
  estimatedGasCostInQuote: bigint;
  netProfit: bigint;
  worstCaseNetProfit?: bigint;
  passesWorstCaseSlippage?: boolean;
  rejectionReasons: string[];
}

function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new Error("denominator must be positive");
  if (numerator <= 0n) return 0n;
  return (numerator + denominator - 1n) / denominator;
}

/**
 * Derives quote-asset value of 1 ETH scaled by 1e18 (WAD) using pure bigint math.
 * Example: 1 WETH (1e18) -> 3000 USDC (3000e6) produces 3000e18 WAD.
 */
export function deriveEthPriceInQuoteWad(
  wethAmountIn: bigint,
  quoteAmountOut: bigint,
  quoteTokenDecimals: number
): bigint {
  if (wethAmountIn <= 0n) throw new Error("wethAmountIn must be positive");
  if (quoteAmountOut <= 0n) throw new Error("quoteAmountOut must be positive");
  if (!Number.isInteger(quoteTokenDecimals) || quoteTokenDecimals < 0 || quoteTokenDecimals > 18) {
    throw new Error("quoteTokenDecimals must be an integer between 0 and 18");
  }
  return (quoteAmountOut * 10n ** 36n) / (wethAmountIn * 10n ** BigInt(quoteTokenDecimals));
}

/**
 * Token amounts and profit values are in quote-token smallest units.
 * ethPriceInQuoteWad is denominated in quote tokens and scaled by 1e18.
 * Premium is supplied in basis points and should be read live from Aave.
 */
export function evaluateProfitability(input: ProfitabilityInput): ProfitabilityResult {
  const reasons: string[] = [];
  if (input.borrowedAmount <= 0n) reasons.push("borrow amount must be positive");
  if (input.quotedReturn < 0n) reasons.push("quoted return cannot be negative");
  if (input.minQuotedReturn !== undefined) {
    if (input.minQuotedReturn < 0n) reasons.push("minimum quoted return cannot be negative");
    if (input.minQuotedReturn > input.quotedReturn) {
      reasons.push("minimum quoted return cannot exceed quoted return");
    }
  }
  if (input.flashLoanPremiumBps < 0n || input.flashLoanPremiumBps > 10_000n) {
    reasons.push("premium must be between 0 and 10000 bps");
  }
  if (input.gasUnits < 0n || input.maxFeePerGasWei < 0n) reasons.push("gas inputs cannot be negative");
  if (input.ethPriceInQuoteWad <= 0n) reasons.push("ETH quote price must be positive");
  if (!Number.isInteger(input.quoteTokenDecimals) || input.quoteTokenDecimals < 0 || input.quoteTokenDecimals > 18) {
    reasons.push("quote token decimals must be an integer between 0 and 18");
  }
  if (input.maxQuoteAgeMs < 0) reasons.push("maximum quote age cannot be negative");
  if (input.nowMs - input.quoteTimestampMs > input.maxQuoteAgeMs) reasons.push("quote is stale");
  if (input.quoteTimestampMs > input.nowMs + 5_000) reasons.push("quote timestamp is in the future");

  if (
    input.quoteBlockNumber !== undefined &&
    input.currentBlockNumber !== undefined &&
    input.maxBlockLag !== undefined
  ) {
    if (input.maxBlockLag < 0n) {
      reasons.push("maximum block lag cannot be negative");
    } else if (input.quoteBlockNumber > input.currentBlockNumber) {
      reasons.push("quote block is in the future");
    } else if (input.currentBlockNumber - input.quoteBlockNumber > input.maxBlockLag) {
      reasons.push("quote block is stale");
    }
  }

  if (input.quoteIncludesPoolFees) {
    if (input.unincludedPoolFeeBps !== undefined && input.unincludedPoolFeeBps > 0n) {
      reasons.push("cannot deduct unincludedPoolFeeBps when quote already includes pool fees");
    }
  } else {
    if (input.unincludedPoolFeeBps === undefined) {
      reasons.push("quote excludes pool fees without explicit unincludedPoolFeeBps");
    } else if (input.unincludedPoolFeeBps < 0n || input.unincludedPoolFeeBps > 10_000n) {
      reasons.push("unincludedPoolFeeBps must be between 0 and 10000");
    }
  }

  if (reasons.length) {
    return {
      isProfitable: false,
      poolFeesIncludedInQuote: input.quoteIncludesPoolFees,
      poolFeeDeductedSeparately: 0n,
      flashLoanPremium: 0n,
      repaymentAmount: 0n,
      grossAfterRepayment: 0n,
      estimatedGasCostInQuote: 0n,
      netProfit: 0n,
      rejectionReasons: reasons
    };
  }

  const poolFeeDeductedSeparately =
    !input.quoteIncludesPoolFees && input.unincludedPoolFeeBps !== undefined
      ? ceilDiv(input.quotedReturn * input.unincludedPoolFeeBps, 10_000n)
      : 0n;

  const effectiveReturn = input.quotedReturn - poolFeeDeductedSeparately;
  const flashLoanPremium = ceilDiv(input.borrowedAmount * input.flashLoanPremiumBps, 10_000n);
  const repaymentAmount = input.borrowedAmount + flashLoanPremium;
  const grossAfterRepayment = effectiveReturn - repaymentAmount;

  // Convert wei * quote-token-WAD/ETH into quote-token base units, rounding gas cost UP conservatively.
  const gasWei = input.gasUnits * input.maxFeePerGasWei;
  const gasCostQuote = ceilDiv(
    gasWei * input.ethPriceInQuoteWad * 10n ** BigInt(input.quoteTokenDecimals),
    10n ** 36n
  );
  const netProfit = grossAfterRepayment - gasCostQuote;

  if (netProfit <= input.minProfit) {
    reasons.push("net profit does not exceed configured minimum");
  }

  let worstCaseNetProfit: bigint | undefined;
  let passesWorstCaseSlippage: boolean | undefined;
  if (input.minQuotedReturn !== undefined) {
    const worstCaseFee =
      !input.quoteIncludesPoolFees && input.unincludedPoolFeeBps !== undefined
        ? ceilDiv(input.minQuotedReturn * input.unincludedPoolFeeBps, 10_000n)
        : 0n;
    worstCaseNetProfit = input.minQuotedReturn - worstCaseFee - repaymentAmount - gasCostQuote;
    passesWorstCaseSlippage = worstCaseNetProfit > input.minProfit;
    if (!passesWorstCaseSlippage) {
      reasons.push("worst-case net profit after slippage does not exceed configured minimum");
    }
  }

  const result: ProfitabilityResult = {
    isProfitable: reasons.length === 0,
    poolFeesIncludedInQuote: input.quoteIncludesPoolFees,
    poolFeeDeductedSeparately,
    flashLoanPremium,
    repaymentAmount,
    grossAfterRepayment,
    estimatedGasCostInQuote: gasCostQuote,
    netProfit,
    rejectionReasons: reasons
  };

  if (worstCaseNetProfit !== undefined) {
    result.worstCaseNetProfit = worstCaseNetProfit;
    result.passesWorstCaseSlippage = passesWorstCaseSlippage!;
  }

  return result;
}
