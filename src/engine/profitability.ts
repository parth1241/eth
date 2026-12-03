export interface ProfitabilityInput {
  borrowedAmount: bigint;
  quotedReturn: bigint;
  flashLoanPremiumBps: bigint;
  gasUnits: bigint;
  maxFeePerGasWei: bigint;
  ethPriceInQuoteWad: bigint;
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

/** All token amounts are in quote-token smallest units. ETH quote price is scaled by 1e18. */
export function evaluateProfitability(input: ProfitabilityInput): ProfitabilityResult {
  const reasons: string[] = [];
  if (input.borrowedAmount <= 0n) reasons.push("borrow amount must be positive");
  if (input.quotedReturn < 0n) reasons.push("quoted return cannot be negative");
  if (input.flashLoanPremiumBps < 0n) reasons.push("premium cannot be negative");
  if (input.gasUnits < 0n || input.maxFeePerGasWei < 0n) reasons.push("gas inputs cannot be negative");
  if (input.ethPriceInQuoteWad <= 0n) reasons.push("ETH quote price must be positive");
  if (input.nowMs - input.quoteTimestampMs > input.maxQuoteAgeMs) reasons.push("quote is stale");
  if (input.quoteTimestampMs > input.nowMs + 5_000) reasons.push("quote timestamp is in the future");
  if (reasons.length) {
    return { isProfitable: false, grossAfterRepayment: 0n, estimatedGasCostInQuote: 0n, netProfit: 0n, rejectionReasons: reasons };
  }

  const premium = (input.borrowedAmount * input.flashLoanPremiumBps + 9_999n) / 10_000n;
  const repayment = input.borrowedAmount + premium;
  const gross = input.quotedReturn - repayment;
  const gasWei = input.gasUnits * input.maxFeePerGasWei;
  const gasCostQuote = gasWei * input.ethPriceInQuoteWad / 10n ** 18n;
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
