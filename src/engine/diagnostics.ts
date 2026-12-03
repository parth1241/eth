import type { Address } from "viem";
import type { TokenConfig } from "../config/tokens.js";
import type { GasEstimationSource } from "../execution/gasEstimator.js";
import type { DexId, LegQuoteRecord, RouteQuoteRecord } from "../providers/types.js";
import { normalizeTokenAmountWad } from "../scanner/poolRanking.js";
import type { ProfitabilityResult } from "./profitability.js";

const WAD = 10n ** 18n;

export type QuoteFailureKind = "insufficient-liquidity" | "rpc-provider-error";

export type RouteOutcomeKind = "accepted" | "market-rejection" | "technical-failure";

export type DiagnosticCause =
  | "rpc-provider-error"
  | "aave-reserve-not-ready"
  | "insufficient-liquidity"
  | "bad-market-spread"
  | "dex-trading-fees"
  | "size-deterioration"
  | "aave-premium"
  | "gas-cost"
  | "slippage-failure"
  | "stale-quote"
  | "stale-block";

export interface LegDiagnostic {
  legIndex: number;
  dex: DexId;
  poolAddress: Address;
  tokenIn: Address;
  tokenInSymbol: string;
  tokenInDecimals: number;
  tokenOut: Address;
  tokenOutSymbol: string;
  tokenOutDecimals: number;
  amountInRaw: bigint;
  amountOutRaw: bigint;
  amountInNormalizedWad: bigint;
  amountOutNormalizedWad: bigint;
  feeTierLabel: string;
  feeBps: number;
  /** Decimal-normalized output/input effective exchange rate scaled by 1e18. */
  effectiveRateWad: bigint;
  /** Small-probe reference effective rate on the same pool scaled by 1e18. */
  probeReferenceRateWad?: bigint;
  /**
   * Marginal size-induced price deterioration comparing full-size effective rate against
   * small-probe effective rate on the same pool (in bps). Excludes fees/impact present at probe size.
   */
  sizeDeteriorationBps: bigint;
  /** Number of initialized ticks crossed by QuoterV2 (Uniswap V3 only). */
  v3InitializedTicksCrossed?: number;
}

export interface TradeSizeEvaluation {
  sizeLabel: string;
  tradeSizeAmount: bigint;
  quotedReturn?: bigint;
  minQuotedReturn?: bigint;
  flashLoanPremium?: bigint;
  estimatedGasCostInQuote?: bigint;
  netProfit?: bigint;
  worstCaseNetProfit?: bigint;
  /** Marginal size deterioration vs smallest positive probe quote rate (in bps). */
  sizeDeteriorationBps?: bigint;
  gasEstimationSource?: GasEstimationSource;
  legDiagnostics?: readonly LegDiagnostic[];
  isProfitable: boolean;
  rejectionReasons: readonly string[];
  quoteFailureKind?: QuoteFailureKind;
  quoteFailedReason?: string;
}

export interface RouteCostAttribution {
  borrowedAmount: bigint;
  outcomeKind: RouteOutcomeKind;
  probeQuotedReturn?: bigint;
  probeAmountIn?: bigint;
  /** Small-probe output extrapolated linearly to borrowedAmount (includes DEX fees + baseline spread). */
  probeExtrapolatedReturn?: bigint;
  /** Estimated compounded DEX trading fees across legs in borrow-asset base units. */
  dexFeesEstimate: bigint;
  /** Estimated raw market spread before DEX fees (`probeExtrapolatedReturn + dexFeesEstimate - borrowedAmount`). */
  rawSpreadEstimate?: bigint;
  /** Baseline probe delta after DEX fees (`probeExtrapolatedReturn - borrowedAmount`). */
  spreadAndFeesDelta?: bigint;
  /** Size-induced output deterioration (`probeExtrapolatedReturn - targetQuote.amountOut`). */
  sizeDeteriorationLoss?: bigint;
  /** Marginal size deterioration comparing 1% probe return rate vs 100% target return rate (in bps). */
  sizeDeteriorationBps?: bigint;
  aavePremium: bigint;
  gasCostInQuote: bigint;
  slippageBufferLoss: bigint;
  methodologyNote: string;
  diagnosticSummary: string;
  diagnosticCauses: readonly DiagnosticCause[];
}

/**
 * Classifies a quote failure as either contract-level liquidity exhaustion / revert
 * or an RPC / transport / provider error so RPC errors are never mislabelled as insufficient liquidity.
 */
export function classifyQuoteError(error: unknown): QuoteFailureKind {
  const parts: string[] = [];
  const visited = new Set<unknown>();
  let cur: unknown = error;
  while (cur && typeof cur === "object" && !visited.has(cur)) {
    visited.add(cur);
    const obj = cur as Record<string, unknown>;
    if (typeof obj.name === "string") parts.push(obj.name);
    if (typeof obj.shortMessage === "string") parts.push(obj.shortMessage);
    if (typeof obj.details === "string") parts.push(obj.details);
    if (typeof obj.message === "string") parts.push(obj.message);
    cur = obj.cause;
  }
  const combined = parts.join(" ");

  if (
    /HttpRequestError|TimeoutError|LimitExceeded|Too Many Requests|429|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|Wrong chain|references unverified|no bytecode|factory mismatch|WETH9? mismatch/i.test(
      combined
    )
  ) {
    return "rpc-provider-error";
  }

  if (
    /ExecutionRevertedError|ContractFunctionRevertedError|reverted|SPL|INSUFFICIENT_OUTPUT_AMOUNT|INSUFFICIENT_LIQUIDITY|non-positive amountOut|invalid amounts|zero liquidity/i.test(
      combined
    )
  ) {
    return "insufficient-liquidity";
  }

  return "rpc-provider-error";
}

export function computeEffectiveRateWad(
  amountIn: bigint,
  tokenInDecimals: number,
  amountOut: bigint,
  tokenOutDecimals: number
): bigint {
  if (amountIn <= 0n || amountOut <= 0n) return 0n;
  const normIn = normalizeTokenAmountWad(amountIn, tokenInDecimals);
  const normOut = normalizeTokenAmountWad(amountOut, tokenOutDecimals);
  if (normIn <= 0n) return 0n;
  return (normOut * WAD) / normIn;
}

export function computeSizeDeteriorationBps(referenceRateWad: bigint, effectiveRateWad: bigint): bigint {
  if (referenceRateWad <= 0n || effectiveRateWad <= 0n) return 10_000n;
  if (effectiveRateWad >= referenceRateWad) return 0n;
  return ((referenceRateWad - effectiveRateWad) * 10_000n) / referenceRateWad;
}

/** Estimates compounded DEX trading fees across legs in borrow-asset base units. */
export function estimateCompoundedDexFees(
  borrowedAmount: bigint,
  legs: readonly LegQuoteRecord[]
): bigint {
  if (borrowedAmount <= 0n || legs.length === 0) return 0n;
  let remaining = borrowedAmount;
  for (const leg of legs) {
    const feeBps = BigInt(Math.max(0, Math.min(10_000, Math.trunc(leg.feeBps))));
    remaining = (remaining * (10_000n - feeBps)) / 10_000n;
  }
  return borrowedAmount > remaining ? borrowedAmount - remaining : 0n;
}

export function buildLegDiagnostics(
  legs: readonly LegQuoteRecord[],
  tokensByAddress: ReadonlyMap<string, TokenConfig>,
  probeLegs?: readonly LegQuoteRecord[]
): LegDiagnostic[] {
  return legs.map((leg, idx) => {
    const tokenInCfg = tokensByAddress.get(leg.tokenIn.toLowerCase());
    const tokenOutCfg = tokensByAddress.get(leg.tokenOut.toLowerCase());
    const inDec = tokenInCfg?.decimals ?? 18;
    const outDec = tokenOutCfg?.decimals ?? 18;
    const inSym = tokenInCfg?.symbol ?? leg.tokenIn.slice(0, 8);
    const outSym = tokenOutCfg?.symbol ?? leg.tokenOut.slice(0, 8);

    const amountInNormalizedWad = normalizeTokenAmountWad(leg.amountIn, inDec);
    const amountOutNormalizedWad = normalizeTokenAmountWad(leg.amountOut, outDec);
    const effectiveRateWad = computeEffectiveRateWad(leg.amountIn, inDec, leg.amountOut, outDec);

    const probeLeg = probeLegs?.[idx];
    const probeReferenceRateWad = probeLeg
      ? computeEffectiveRateWad(probeLeg.amountIn, inDec, probeLeg.amountOut, outDec)
      : undefined;

    const sizeDeteriorationBps =
      probeReferenceRateWad !== undefined
        ? computeSizeDeteriorationBps(probeReferenceRateWad, effectiveRateWad)
        : 0n;

    const feeTierLabel =
      leg.feeTierPpm !== undefined ? `${leg.feeTierPpm} ppm (${leg.feeBps} bps)` : `${leg.feeBps} bps`;

    return {
      legIndex: leg.legIndex,
      dex: leg.dex,
      poolAddress: leg.poolAddress,
      tokenIn: leg.tokenIn,
      tokenInSymbol: inSym,
      tokenInDecimals: inDec,
      tokenOut: leg.tokenOut,
      tokenOutSymbol: outSym,
      tokenOutDecimals: outDec,
      amountInRaw: leg.amountIn,
      amountOutRaw: leg.amountOut,
      amountInNormalizedWad,
      amountOutNormalizedWad,
      feeTierLabel,
      feeBps: leg.feeBps,
      effectiveRateWad,
      ...(probeReferenceRateWad !== undefined ? { probeReferenceRateWad } : {}),
      sizeDeteriorationBps,
      ...(leg.v3InitializedTicksCrossed !== undefined
        ? { v3InitializedTicksCrossed: leg.v3InitializedTicksCrossed }
        : {})
    };
  });
}

const METHODOLOGY_NOTE =
  "sizeDeteriorationBps compares the small-probe (1%) executable rate against the 100% full-size executable rate; " +
  "it measures marginal size-induced deterioration and excludes pool fees or slippage already present at probe size.";

export function buildRouteCostAttribution(params: {
  borrowedAmount: bigint;
  accepted?: boolean;
  targetQuote?: RouteQuoteRecord;
  probeQuote?: RouteQuoteRecord;
  profitability?: ProfitabilityResult;
  minProfit: bigint;
  rejectionReasons: readonly string[];
  quoteFailureKind?: QuoteFailureKind;
  aaveLiquidityInsufficient?: boolean;
  aaveReserveNotReady?: boolean;
}): RouteCostAttribution {
  const {
    borrowedAmount,
    targetQuote,
    probeQuote,
    profitability,
    minProfit,
    rejectionReasons
  } = params;

  const causes: DiagnosticCause[] = [];
  if (params.aaveReserveNotReady) causes.push("aave-reserve-not-ready");
  if (params.aaveLiquidityInsufficient) causes.push("insufficient-liquidity");

  for (const reason of rejectionReasons) {
    if (reason.includes("quote is stale") || reason.includes("quote timestamp")) {
      if (!causes.includes("stale-quote")) causes.push("stale-quote");
    }
    if (reason.includes("quote block is stale") || reason.includes("quote block is in the future")) {
      if (!causes.includes("stale-block")) causes.push("stale-block");
    }
  }

  const dexFeesEstimate = targetQuote
    ? estimateCompoundedDexFees(borrowedAmount, targetQuote.legs)
    : probeQuote
      ? estimateCompoundedDexFees(borrowedAmount, probeQuote.legs)
      : 0n;
  const aavePremium = profitability?.flashLoanPremium ?? 0n;
  const gasCostInQuote = profitability?.estimatedGasCostInQuote ?? 0n;
  const slippageBufferLoss = targetQuote ? targetQuote.amountOut - targetQuote.minAmountOut : 0n;

  // Handle technical quote failure cleanly without mislabelling RPC errors as liquidity exhaustion.
  if (params.quoteFailureKind) {
    if (!causes.includes(params.quoteFailureKind)) {
      causes.push(params.quoteFailureKind);
    }
    return {
      borrowedAmount,
      outcomeKind: "technical-failure",
      dexFeesEstimate,
      aavePremium,
      gasCostInQuote,
      slippageBufferLoss,
      methodologyNote: METHODOLOGY_NOTE,
      diagnosticSummary:
        params.quoteFailureKind === "rpc-provider-error"
          ? "Quote could not be obtained due to an RPC, transport, or provider verification error."
          : "Quote reverted or returned zero output, indicating insufficient executable pool liquidity.",
      diagnosticCauses: causes
    };
  }

  let probeExtrapolatedReturn: bigint | undefined;
  let spreadAndFeesDelta: bigint | undefined;
  let rawSpreadEstimate: bigint | undefined;
  let sizeDeteriorationLoss: bigint | undefined;
  let sizeDeteriorationBps: bigint | undefined;

  if (probeQuote && probeQuote.amountIn > 0n && probeQuote.amountOut > 0n) {
    probeExtrapolatedReturn = (probeQuote.amountOut * borrowedAmount) / probeQuote.amountIn;
    spreadAndFeesDelta = probeExtrapolatedReturn - borrowedAmount;
    rawSpreadEstimate = probeExtrapolatedReturn + dexFeesEstimate - borrowedAmount;

    if (targetQuote) {
      sizeDeteriorationLoss =
        probeExtrapolatedReturn > targetQuote.amountOut
          ? probeExtrapolatedReturn - targetQuote.amountOut
          : 0n;

      const probeRateWad = (probeQuote.amountOut * WAD) / probeQuote.amountIn;
      const targetRateWad = (targetQuote.amountOut * WAD) / targetQuote.amountIn;
      sizeDeteriorationBps = computeSizeDeteriorationBps(probeRateWad, targetRateWad);
    }
  }

  const isStaleFailure = causes.includes("stale-quote") || causes.includes("stale-block");
  if (isStaleFailure) {
    return {
      borrowedAmount,
      outcomeKind: "technical-failure",
      ...(probeQuote ? { probeQuotedReturn: probeQuote.amountOut, probeAmountIn: probeQuote.amountIn } : {}),
      ...(probeExtrapolatedReturn !== undefined ? { probeExtrapolatedReturn } : {}),
      dexFeesEstimate,
      ...(rawSpreadEstimate !== undefined ? { rawSpreadEstimate } : {}),
      ...(spreadAndFeesDelta !== undefined ? { spreadAndFeesDelta } : {}),
      ...(sizeDeteriorationLoss !== undefined ? { sizeDeteriorationLoss } : {}),
      ...(sizeDeteriorationBps !== undefined ? { sizeDeteriorationBps } : {}),
      aavePremium,
      gasCostInQuote,
      slippageBufferLoss,
      methodologyNote: METHODOLOGY_NOTE,
      diagnosticSummary: "Route rejected because quote timestamp or pinned block exceeded freshness bounds.",
      diagnosticCauses: causes
    };
  }

  // Non-contradictory causal attribution along the value waterfall:
  // Raw Market Spread -> DEX Fees -> Size Deterioration -> Aave Premium -> Gas Cost -> Slippage Buffer.
  if (rawSpreadEstimate !== undefined && spreadAndFeesDelta !== undefined) {
    if (rawSpreadEstimate <= 0n) {
      causes.push("bad-market-spread");
    } else if (spreadAndFeesDelta <= 0n) {
      causes.push("dex-trading-fees");
    }
  }

  if (sizeDeteriorationBps !== undefined) {
    if (sizeDeteriorationBps >= 5_000n && !causes.includes("insufficient-liquidity")) {
      causes.push("insufficient-liquidity");
    }
    if (
      sizeDeteriorationBps >= 50n ||
      (sizeDeteriorationLoss !== undefined &&
        sizeDeteriorationLoss > 0n &&
        spreadAndFeesDelta !== undefined &&
        spreadAndFeesDelta > 0n &&
        targetQuote !== undefined &&
        targetQuote.amountOut <= borrowedAmount)
    ) {
      causes.push("size-deterioration");
    }
  }

  if (targetQuote && profitability && !profitability.isProfitable) {
    if (
      targetQuote.amountOut > borrowedAmount &&
      targetQuote.amountOut <= borrowedAmount + aavePremium
    ) {
      causes.push("aave-premium");
    } else if (
      profitability.grossAfterRepayment > minProfit &&
      profitability.netProfit <= minProfit
    ) {
      causes.push("gas-cost");
    } else if (
      profitability.netProfit > minProfit &&
      profitability.passesWorstCaseSlippage === false
    ) {
      causes.push("slippage-failure");
    }
  }

  const outcomeKind: RouteOutcomeKind = params.accepted
    ? "accepted"
    : causes.includes("aave-reserve-not-ready")
      ? "technical-failure"
      : "market-rejection";

  const diagnosticSummary = params.accepted
    ? "Route remains profitable above minProfit even at worst-case slippage after Aave premium and gas."
    : causes.length > 0
      ? `Rejected due to: ${causes.join(", ")}.`
      : "Rejected because net profit does not exceed configured minimum.";

  return {
    borrowedAmount,
    outcomeKind,
    ...(probeQuote ? { probeQuotedReturn: probeQuote.amountOut, probeAmountIn: probeQuote.amountIn } : {}),
    ...(probeExtrapolatedReturn !== undefined ? { probeExtrapolatedReturn } : {}),
    dexFeesEstimate,
    ...(rawSpreadEstimate !== undefined ? { rawSpreadEstimate } : {}),
    ...(spreadAndFeesDelta !== undefined ? { spreadAndFeesDelta } : {}),
    ...(sizeDeteriorationLoss !== undefined ? { sizeDeteriorationLoss } : {}),
    ...(sizeDeteriorationBps !== undefined ? { sizeDeteriorationBps } : {}),
    aavePremium,
    gasCostInQuote,
    slippageBufferLoss,
    methodologyNote: METHODOLOGY_NOTE,
    diagnosticSummary,
    diagnosticCauses: causes
  };
}
