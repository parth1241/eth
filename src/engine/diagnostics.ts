import type { Address } from "viem";
import type { TokenConfig } from "../config/tokens.js";
import type { GasEstimationSource } from "../execution/gasEstimator.js";
import type { DexId, LegQuoteRecord, RouteQuoteRecord } from "../providers/types.js";
import { addressesEqual } from "../providers/verify.js";
import { normalizeTokenAmountWad } from "../scanner/poolRanking.js";
import type { ProfitabilityResult } from "./profitability.js";

const WAD = 10n ** 18n;

export type QuoteFailureKind =
  | "insufficient-liquidity"
  | "quote-contract-revert"
  | "rpc-provider-error";

export type RouteOutcomeKind = "accepted" | "market-rejection" | "technical-failure";

export type DiagnosticCause =
  | "rpc-provider-error"
  | "quote-contract-revert"
  | "aave-reserve-not-ready"
  | "aave-insufficient-liquidity"
  | "insufficient-liquidity"
  | "bad-market-spread"
  | "dex-trading-fees"
  | "size-deterioration"
  | "aave-premium"
  | "gas-cost"
  | "slippage-failure"
  | "stale-quote"
  | "stale-block";

export interface LegFeeAttribution {
  legIndex: number;
  dex: DexId;
  tokenIn: Address;
  tokenInSymbol: string;
  feeBps: number;
  feeTierPpm: number;
  /** Pool fee deducted in leg.tokenIn base units (rough protocol nominal rate). */
  feeInTokenIn: bigint;
  /** Estimated equivalent fee expressed in borrow-asset base units (approximation only). */
  feeInBorrowAssetEstimate: bigint;
  conversionSource:
    | "same-as-borrow-asset"
    | "chainlink-usd-conversion"
    | "downstream-quote-implied"
    | "rough-borrow-notional-fallback";
}

export type DexFeeAttributionBasis =
  | "per-leg-oracle-converted"
  | "per-leg-quote-implied"
  | "rough-borrow-notional-estimate";

export interface DexFeeAttributionResult {
  totalFeesInBorrowEstimate: bigint;
  perLegFeeEstimates: readonly LegFeeAttribution[];
  basis: DexFeeAttributionBasis;
  approximationNote: string;
}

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
  /** Whether the Aave reserve is active, unpaused, unfrozen, and flash-loan enabled. */
  aaveReserveReady?: boolean;
  /** Whether Aave reserve availableLiquidity >= tradeSizeAmount at this specific size. */
  aaveLiquidityAvailable?: boolean;
  /** Whether DEX quotes pass profitability & freshness independently of Aave liquidity availability. */
  marketProfitable?: boolean;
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
  /** Approximate DEX trading fees across legs converted to borrow-asset base units (estimate only, not exact). */
  dexFeesEstimate: bigint;
  dexFeeAttributionBasis: DexFeeAttributionBasis;
  dexFeeApproximationNote: string;
  perLegFeeEstimates?: readonly LegFeeAttribution[];
  /** Estimated raw market spread before DEX fees (`probeExtrapolatedReturn + probeFeesScaled - borrowedAmount`). */
  rawSpreadEstimate?: bigint;
  /** Baseline delta after DEX fees (`probeExtrapolatedReturn - borrowedAmount` or `targetOut - borrowedAmount`). */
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
 * Classifies a quote failure cleanly into:
 * - `rpc-provider-error`: transport, timeout, rate limit, wrong chain, unverified contract/bytecode
 * - `insufficient-liquidity`: explicit AMM liquidity/output exhaustion (`SPL`, `INSUFFICIENT_LIQUIDITY`, etc.)
 * - `quote-contract-revert`: contract execution revert not caused by known liquidity exhaustion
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
    /HttpRequestError|TimeoutError|LimitExceeded|Too Many Requests|\b429\b|\b502\b|\b503\b|\b504\b|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|socket hang up|header not found|missing trie node|block not found|Wrong chain|references unverified|no bytecode|factory mismatch|WETH9? mismatch/i.test(
      combined
    )
  ) {
    return "rpc-provider-error";
  }

  if (
    /\bSPL\b|UniswapV2Library:\s*INSUFFICIENT_|INSUFFICIENT_OUTPUT_AMOUNT|INSUFFICIENT_INPUT_AMOUNT|INSUFFICIENT_LIQUIDITY|ZERO_LIQUIDITY|non-positive amountOut|zero output|zero liquidity|insufficient reserve/i.test(
      combined
    )
  ) {
    return "insufficient-liquidity";
  }

  if (
    /ExecutionRevertedError|ContractFunctionRevertedError|ContractFunctionExecutionError|execution reverted|revert reason|\breverted\b|invalid amounts|\bSTF\b|\bLOK\b|\bAS\b|\bIIA\b/i.test(
      combined
    )
  ) {
    return "quote-contract-revert";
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

/**
 * Rough constant-notional compounded DEX fee estimate across hops in borrow-asset units.
 * Prefer `estimatePerLegDexFeesInBorrowAsset` when per-leg token amounts and oracle prices exist.
 */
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

const FEE_APPROX_NOTE_PREFIX =
  "DEX fee attribution is an approximation (AMM pool fees interact non-linearly with price impact and concentrated liquidity ticks). ";

/**
 * Computes per-leg DEX fee estimates on each hop's actual `amountIn` (`tokenIn`)
 * and converts intermediate-token fees back into borrow-asset base units via Chainlink USD
 * prices (preferred) or route exit quote rates, flagging rough fallbacks explicitly.
 */
export function estimatePerLegDexFeesInBorrowAsset(params: {
  borrowedAmount: bigint;
  legs: readonly LegQuoteRecord[];
  borrowAsset?: Address;
  tokensByAddress?: ReadonlyMap<string, TokenConfig>;
  tokenUsdPricesWad?: ReadonlyMap<string, bigint>;
}): DexFeeAttributionResult {
  const { borrowedAmount, legs, tokensByAddress, tokenUsdPricesWad } = params;
  if (borrowedAmount <= 0n || legs.length === 0) {
    return {
      totalFeesInBorrowEstimate: 0n,
      perLegFeeEstimates: [],
      basis: "rough-borrow-notional-estimate",
      approximationNote: `${FEE_APPROX_NOTE_PREFIX}No quoted legs available.`
    };
  }

  const borrowAsset = params.borrowAsset ?? legs[0]!.tokenIn;
  const borrowCfg = tokensByAddress?.get(borrowAsset.toLowerCase());
  const borrowUsdPrice = tokenUsdPricesWad?.get(borrowAsset.toLowerCase());
  const lastLeg = legs[legs.length - 1]!;
  const routeClosesInBorrow =
    addressesEqual(lastLeg.tokenOut, borrowAsset) && lastLeg.amountOut > 0n;

  const perLegFeeEstimates: LegFeeAttribution[] = [];
  let totalFeesInBorrowEstimate = 0n;
  let usedQuoteImplied = false;
  let usedRoughFallback = false;

  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i]!;
    const feeTierPpm =
      leg.feeTierPpm !== undefined
        ? Math.max(0, Math.min(1_000_000, Math.trunc(leg.feeTierPpm)))
        : Math.max(0, Math.min(10_000, Math.trunc(leg.feeBps))) * 100;
    const feeInTokenIn = (leg.amountIn * BigInt(feeTierPpm)) / 1_000_000n;
    const inCfg = tokensByAddress?.get(leg.tokenIn.toLowerCase());
    const tokenInSymbol = inCfg?.symbol ?? leg.tokenIn.slice(0, 8);
    const inUsdPrice = tokenUsdPricesWad?.get(leg.tokenIn.toLowerCase());

    let feeInBorrowAssetEstimate: bigint;
    let conversionSource: LegFeeAttribution["conversionSource"];

    if (addressesEqual(leg.tokenIn, borrowAsset)) {
      feeInBorrowAssetEstimate = feeInTokenIn;
      conversionSource = "same-as-borrow-asset";
    } else if (
      inCfg &&
      borrowCfg &&
      inUsdPrice !== undefined &&
      borrowUsdPrice !== undefined &&
      inUsdPrice > 0n &&
      borrowUsdPrice > 0n
    ) {
      const inScale = 10n ** BigInt(inCfg.decimals);
      const borrowScale = 10n ** BigInt(borrowCfg.decimals);
      feeInBorrowAssetEstimate =
        (feeInTokenIn * inUsdPrice * borrowScale) / (inScale * borrowUsdPrice);
      conversionSource = "chainlink-usd-conversion";
    } else if (routeClosesInBorrow && feeTierPpm < 1_000_000 && leg.amountIn > 0n) {
      // Telescopes final quoted exit value along the remaining path to convert intermediate leg fee
      // without hardcoding borrowAmount on illiquid hops (estimate only when oracle prices are absent).
      feeInBorrowAssetEstimate =
        (lastLeg.amountOut * BigInt(feeTierPpm)) / BigInt(1_000_000 - feeTierPpm);
      conversionSource = "downstream-quote-implied";
      usedQuoteImplied = true;
    } else {
      feeInBorrowAssetEstimate = (borrowedAmount * BigInt(feeTierPpm)) / 1_000_000n;
      conversionSource = "rough-borrow-notional-fallback";
      usedRoughFallback = true;
    }

    totalFeesInBorrowEstimate += feeInBorrowAssetEstimate;
    perLegFeeEstimates.push({
      legIndex: leg.legIndex,
      dex: leg.dex,
      tokenIn: leg.tokenIn,
      tokenInSymbol,
      feeBps: leg.feeBps,
      feeTierPpm,
      feeInTokenIn,
      feeInBorrowAssetEstimate,
      conversionSource
    });
  }

  const basis: DexFeeAttributionBasis = usedRoughFallback
    ? "rough-borrow-notional-estimate"
    : usedQuoteImplied
      ? "per-leg-quote-implied"
      : "per-leg-oracle-converted";

  const basisDetail =
    basis === "per-leg-oracle-converted"
      ? "Estimated per hop in tokenIn units and converted to the borrow asset using validated Chainlink USD feeds."
      : basis === "per-leg-quote-implied"
        ? "Rough estimate converted via downstream executable quote rates (oracle prices unavailable for at least one leg)."
        : "Rough borrow-notional fallback estimate applied across hops without oracle conversion.";

  return {
    totalFeesInBorrowEstimate,
    perLegFeeEstimates,
    basis,
    approximationNote: `${FEE_APPROX_NOTE_PREFIX}${basisDetail}`
  };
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
  "sizeDeteriorationBps compares the small-probe (1%) executable rate against the 100% full-size executable rate " +
  "(marginal size deterioration only). DEX fee attribution is an approximate per-leg estimate, never exact accounting.";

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
  borrowAsset?: Address;
  tokensByAddress?: ReadonlyMap<string, TokenConfig>;
  tokenUsdPricesWad?: ReadonlyMap<string, bigint>;
}): RouteCostAttribution {
  const {
    borrowedAmount,
    targetQuote,
    probeQuote,
    profitability,
    minProfit,
    rejectionReasons
  } = params;

  const feeTarget = targetQuote ?? probeQuote;
  const feeAttribution = feeTarget
    ? estimatePerLegDexFeesInBorrowAsset({
        borrowedAmount: targetQuote ? borrowedAmount : probeQuote!.amountIn,
        legs: feeTarget.legs,
        ...(params.borrowAsset ? { borrowAsset: params.borrowAsset } : {}),
        ...(params.tokensByAddress ? { tokensByAddress: params.tokensByAddress } : {}),
        ...(params.tokenUsdPricesWad ? { tokenUsdPricesWad: params.tokenUsdPricesWad } : {})
      })
    : {
        totalFeesInBorrowEstimate: 0n,
        perLegFeeEstimates: [] as readonly LegFeeAttribution[],
        basis: "rough-borrow-notional-estimate" as DexFeeAttributionBasis,
        approximationNote: `${FEE_APPROX_NOTE_PREFIX}No quoted legs available.`
      };

  const dexFeesEstimate =
    !targetQuote && probeQuote && probeQuote.amountIn > 0n
      ? (feeAttribution.totalFeesInBorrowEstimate * borrowedAmount) / probeQuote.amountIn
      : feeAttribution.totalFeesInBorrowEstimate;

  const aavePremium = profitability?.flashLoanPremium ?? 0n;
  const gasCostInQuote = profitability?.estimatedGasCostInQuote ?? 0n;
  const slippageBufferLoss = targetQuote ? targetQuote.amountOut - targetQuote.minAmountOut : 0n;

  const causes: DiagnosticCause[] = [];
  if (params.aaveReserveNotReady) {
    causes.push("aave-reserve-not-ready");
    return {
      borrowedAmount,
      outcomeKind: "technical-failure",
      dexFeesEstimate,
      dexFeeAttributionBasis: feeAttribution.basis,
      dexFeeApproximationNote: feeAttribution.approximationNote,
      ...(feeAttribution.perLegFeeEstimates.length > 0
        ? { perLegFeeEstimates: feeAttribution.perLegFeeEstimates }
        : {}),
      aavePremium,
      gasCostInQuote,
      slippageBufferLoss,
      methodologyNote: METHODOLOGY_NOTE,
      diagnosticSummary: "Aave V3 reserve is inactive, paused, frozen, or flash-loan disabled.",
      diagnosticCauses: causes
    };
  }

  if (params.aaveLiquidityInsufficient) {
    causes.push("aave-insufficient-liquidity");
  }

  for (const reason of rejectionReasons) {
    if (reason.includes("quote is stale") || reason.includes("quote timestamp")) {
      if (!causes.includes("stale-quote")) causes.push("stale-quote");
    }
    if (reason.includes("quote block is stale") || reason.includes("quote block is in the future")) {
      if (!causes.includes("stale-block")) causes.push("stale-block");
    }
  }

  // Handle quote-time failure without misclassifying RPC errors or generic contract reverts as pool illiquidity.
  if (params.quoteFailureKind) {
    if (!causes.includes(params.quoteFailureKind)) {
      causes.push(params.quoteFailureKind);
    }
    const isTechnical =
      params.quoteFailureKind === "rpc-provider-error" ||
      params.quoteFailureKind === "quote-contract-revert";
    const summaryByKind: Record<QuoteFailureKind, string> = {
      "rpc-provider-error":
        "Quote could not be obtained due to an RPC, transport, or provider verification error.",
      "quote-contract-revert":
        "Quoter contract call reverted with a non-liquidity error during simulation.",
      "insufficient-liquidity":
        "AMM quote reverted or returned zero output, indicating insufficient executable pool liquidity."
    };

    return {
      borrowedAmount,
      outcomeKind: isTechnical ? "technical-failure" : "market-rejection",
      dexFeesEstimate,
      dexFeeAttributionBasis: feeAttribution.basis,
      dexFeeApproximationNote: feeAttribution.approximationNote,
      ...(feeAttribution.perLegFeeEstimates.length > 0
        ? { perLegFeeEstimates: feeAttribution.perLegFeeEstimates }
        : {}),
      aavePremium,
      gasCostInQuote,
      slippageBufferLoss,
      methodologyNote: METHODOLOGY_NOTE,
      diagnosticSummary: summaryByKind[params.quoteFailureKind],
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
    const probeFeeAttr = estimatePerLegDexFeesInBorrowAsset({
      borrowedAmount: probeQuote.amountIn,
      legs: probeQuote.legs,
      ...(params.borrowAsset ? { borrowAsset: params.borrowAsset } : {}),
      ...(params.tokensByAddress ? { tokensByAddress: params.tokensByAddress } : {}),
      ...(params.tokenUsdPricesWad ? { tokenUsdPricesWad: params.tokenUsdPricesWad } : {})
    });
    const probeFeesAtTargetScale =
      (probeFeeAttr.totalFeesInBorrowEstimate * borrowedAmount) / probeQuote.amountIn;

    spreadAndFeesDelta = probeExtrapolatedReturn - borrowedAmount;
    rawSpreadEstimate = probeExtrapolatedReturn + probeFeesAtTargetScale - borrowedAmount;

    if (targetQuote) {
      sizeDeteriorationLoss =
        probeExtrapolatedReturn > targetQuote.amountOut
          ? probeExtrapolatedReturn - targetQuote.amountOut
          : 0n;

      const probeRateWad = (probeQuote.amountOut * WAD) / probeQuote.amountIn;
      const targetRateWad = (targetQuote.amountOut * WAD) / targetQuote.amountIn;
      sizeDeteriorationBps = computeSizeDeteriorationBps(probeRateWad, targetRateWad);
    }
  } else if (targetQuote && targetQuote.amountIn > 0n) {
    // Allow independent spread / fee attribution even when no probe quote was supplied.
    spreadAndFeesDelta = targetQuote.amountOut - borrowedAmount;
    rawSpreadEstimate = targetQuote.amountOut + dexFeesEstimate - borrowedAmount;
  }

  const isStaleFailure = causes.includes("stale-quote") || causes.includes("stale-block");
  if (isStaleFailure) {
    return {
      borrowedAmount,
      outcomeKind: "technical-failure",
      ...(probeQuote ? { probeQuotedReturn: probeQuote.amountOut, probeAmountIn: probeQuote.amountIn } : {}),
      ...(probeExtrapolatedReturn !== undefined ? { probeExtrapolatedReturn } : {}),
      dexFeesEstimate,
      dexFeeAttributionBasis: feeAttribution.basis,
      dexFeeApproximationNote: feeAttribution.approximationNote,
      ...(feeAttribution.perLegFeeEstimates.length > 0
        ? { perLegFeeEstimates: feeAttribution.perLegFeeEstimates }
        : {}),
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

  // Never classify Aave reserve insufficiency as a bad market spread.
  if (
    !params.aaveLiquidityInsufficient &&
    rawSpreadEstimate !== undefined &&
    spreadAndFeesDelta !== undefined
  ) {
    if (rawSpreadEstimate < 0n) {
      causes.push("bad-market-spread");
    } else if (spreadAndFeesDelta < 0n) {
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
      targetQuote.amountOut > borrowedAmount + minProfit &&
      profitability.grossAfterRepayment <= minProfit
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

  const outcomeKind: RouteOutcomeKind = params.accepted ? "accepted" : "market-rejection";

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
    dexFeeAttributionBasis: feeAttribution.basis,
    dexFeeApproximationNote: feeAttribution.approximationNote,
    ...(feeAttribution.perLegFeeEstimates.length > 0
      ? { perLegFeeEstimates: feeAttribution.perLegFeeEstimates }
      : {}),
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
