export interface ProfitabilityInput {
  borrowedAmount: bigint;
  quotedReturn: bigint;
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
}

export interface ProfitabilityResult {
  isProfitable: boolean;
  grossAfterRepayment: bigint;
  estimatedGasCostInQuote: bigint;
  netProfit: bigint;
  rejectionReasons: string[];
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
  if (input.flashLoanPremiumBps < 0n) reasons.push("premium cannot be negative");
  if (input.gasUnits < 0n || input.maxFeePerGasWei < 0n) reasons.push("gas inputs cannot be negative");
  if (input.ethPriceInQuoteWad <= 0n) reasons.push("ETH quote price must be positive");
  if (!Number.isInteger(input.quoteTokenDecimals) || input.quoteTokenDecimals < 0 || input.quoteTokenDecimals > 18) {
    reasons.push("quote token decimals must be an integer between 0 and 18");
  }
  if (input.maxQuoteAgeMs < 0) reasons.push("maximum quote age cannot be negative");
  if (input.nowMs - input.quoteTimestampMs > input.maxQuoteAgeMs) reasons.push("quote is stale");
  if (input.quoteTimestampMs > input.nowMs + 5_000) reasons.push("quote timestamp is in the future");
  if (reasons.length) {
    return { isProfitable: false, grossAfterRepayment: 0n, estimatedGasCostInQuote: 0n, netProfit: 0n, rejectionReasons: reasons };
  }

  const premium = (input.borrowedAmount * input.flashLoanPremiumBps + 9_999n) / 10_000n;
  const repayment = input.borrowedAmount + premium;
  const gross = input.quotedReturn - repayment;

  // Convert wei * quote-token-WAD/ETH into quote-token base units.
  const gasWei = input.gasUnits * input.maxFeePerGasWei;
  const gasCostQuote = (
    gasWei * input.ethPriceInQuoteWad * 10n ** BigInt(input.quoteTokenDecimals)
  ) / 10n ** 36n;
  const net = gross - gasCostQuote;

  if (net <= input.minProfit) reasons.push("net profit does not exceed configured minimum");
  return {
    isProfitable: reasons.length === 0,
    grossAfterRepayment: gross,
    estimatedGasCostInQuote: gasCostQuote,
    netProfit: net,
    rejectionReasons: reasons
  };
}
