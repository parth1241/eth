import type { Address } from "viem";
import type { TokenConfig } from "../config/tokens.js";
import type { DexId, LegQuoteRecord, RouteQuoteRecord } from "../providers/types.js";
import { normalizeTokenAmountWad } from "../scanner/poolRanking.js";
import type { ProfitabilityResult } from "./profitability.js";

const WAD = 10n ** 18n;

export type DiagnosticCause =
  | "insufficient-liquidity"
  | "bad-market-spread"
  | "price-impact"
  | "aave-premium"
  | "gas-cost"
  | "slippage-failure"
  | "stale-quote"
  | "stale-block"
  | "aave-reserve-not-ready";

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
  /** Size-induced price impact vs probe reference rate in basis points. */
  priceImpactBps: bigint;
}

export interface TradeSizeEvaluation {
  sizeLabel: string;
  tradeSizeAmount: bigint;
  quotedReturn?: bigint;
  minQuotedReturn?: bigint;
  routePriceImpactBps?: bigint;
  netProfit?: bigint;
  isProfitable: boolean;
  quoteFailedReason?: string;
}

export interface RouteCostAttribution {
  borrowedAmount: bigint;
  probeExtrapolatedReturn?: bigint;
  spreadAndFeesDelta?: bigint;
  priceImpactLoss?: bigint;
  aavePremium: bigint;
  gasCostInQuote: bigint;
  slippageBufferLoss: bigint;
  routePriceImpactBps: bigint;
  diagnosticCauses: readonly DiagnosticCause[];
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

export function computePriceImpactBps(referenceRateWad: bigint, effectiveRateWad: bigint): bigint {
  if (referenceRateWad <= 0n || effectiveRateWad <= 0n) return 10_000n;
  if (effectiveRateWad >= referenceRateWad) return 0n;
  return ((referenceRateWad - effectiveRateWad) * 10_000n) / referenceRateWad;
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

    const priceImpactBps =
      probeReferenceRateWad !== undefined
        ? computePriceImpactBps(probeReferenceRateWad, effectiveRateWad)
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
      priceImpactBps
    };
  });
}

export function buildRouteCostAttribution(params: {
  borrowedAmount: bigint;
  targetQuote?: RouteQuoteRecord;
  probeQuote?: RouteQuoteRecord;
  profitability?: ProfitabilityResult;
  minProfit: bigint;
  rejectionReasons: readonly string[];
  quoteFailed?: boolean;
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
  if (params.quoteFailed || params.aaveLiquidityInsufficient) {
    causes.push("insufficient-liquidity");
  }

  let probeExtrapolatedReturn: bigint | undefined;
  let spreadAndFeesDelta: bigint | undefined;
  let priceImpactLoss: bigint | undefined;
  let routePriceImpactBps = 0n;

  if (probeQuote && probeQuote.amountIn > 0n && probeQuote.amountOut > 0n) {
    probeExtrapolatedReturn = (probeQuote.amountOut * borrowedAmount) / probeQuote.amountIn;
    spreadAndFeesDelta = probeExtrapolatedReturn - borrowedAmount;

    if (targetQuote) {
      priceImpactLoss =
        probeExtrapolatedReturn > targetQuote.amountOut
          ? probeExtrapolatedReturn - targetQuote.amountOut
          : 0n;

      const probeRateWad = (probeQuote.amountOut * WAD) / probeQuote.amountIn;
      const targetRateWad = (targetQuote.amountOut * WAD) / targetQuote.amountIn;
      routePriceImpactBps = computePriceImpactBps(probeRateWad, targetRateWad);
    }
  }

  const aavePremium = profitability?.flashLoanPremium ?? 0n;
  const gasCostInQuote = profitability?.estimatedGasCostInQuote ?? 0n;
  const slippageBufferLoss = targetQuote ? targetQuote.amountOut - targetQuote.minAmountOut : 0n;

  if (spreadAndFeesDelta !== undefined && spreadAndFeesDelta <= 0n) {
    causes.push("bad-market-spread");
  }
  if (routePriceImpactBps >= 5_000n && !causes.includes("insufficient-liquidity")) {
    causes.push("insufficient-liquidity");
  }
  if (
    routePriceImpactBps >= 50n ||
    (priceImpactLoss !== undefined &&
      priceImpactLoss > 0n &&
      spreadAndFeesDelta !== undefined &&
      spreadAndFeesDelta > 0n &&
      targetQuote !== undefined &&
      targetQuote.amountOut <= borrowedAmount)
  ) {
    causes.push("price-impact");
  }

  if (targetQuote && profitability) {
    if (
      targetQuote.amountOut > borrowedAmount &&
      targetQuote.amountOut <= borrowedAmount + aavePremium
    ) {
      causes.push("aave-premium");
    }
    if (profitability.grossAfterRepayment > minProfit && profitability.netProfit <= minProfit) {
      causes.push("gas-cost");
    }
    if (
      profitability.netProfit > minProfit &&
      profitability.passesWorstCaseSlippage === false
    ) {
      causes.push("slippage-failure");
    }
  }

  for (const reason of rejectionReasons) {
    if (reason.includes("quote is stale") || reason.includes("quote timestamp")) {
      if (!causes.includes("stale-quote")) causes.push("stale-quote");
    }
    if (reason.includes("quote block is stale") || reason.includes("quote block is in the future")) {
      if (!causes.includes("stale-block")) causes.push("stale-block");
    }
  }

  return {
    borrowedAmount,
    ...(probeExtrapolatedReturn !== undefined ? { probeExtrapolatedReturn } : {}),
    ...(spreadAndFeesDelta !== undefined ? { spreadAndFeesDelta } : {}),
    ...(priceImpactLoss !== undefined ? { priceImpactLoss } : {}),
    aavePremium,
    gasCostInQuote,
    slippageBufferLoss,
    routePriceImpactBps,
    diagnosticCauses: causes
  };
}
