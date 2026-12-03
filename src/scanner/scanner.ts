import type { Address, PublicClient } from "viem";
import { ethereum } from "../config/ethereum.js";
import { assertSimulationSafety } from "../config/safety.js";
import { tokens as defaultTokens, type TokenConfig } from "../config/tokens.js";
import {
  buildLegDiagnostics,
  buildRouteCostAttribution,
  classifyQuoteError,
  computeSizeDeteriorationBps,
  type LegDiagnostic,
  type QuoteFailureKind,
  type RouteCostAttribution,
  type TradeSizeEvaluation
} from "../engine/diagnostics.js";
import {
  evaluateProfitability,
  type ProfitabilityResult
} from "../engine/profitability.js";
import {
  estimateFullRouteSimulationGas,
  type GasEstimationSource,
  type SimulationGasTarget
} from "../execution/gasEstimator.js";
import { inspectAaveReserve, type AaveReserveSnapshot } from "../providers/aave.js";
import {
  resolveChainlinkEthPriceInQuoteWad,
  resolveTokenUsdPricesWad
} from "../providers/chainlink.js";
import type {
  DexQuoteProvider,
  LegQuoteRecord,
  RouteQuoteRecord,
  VerifiedPool,
  VerifiedProtocolDeployment
} from "../providers/types.js";
import { uniswapV2Provider } from "../providers/uniswap-v2.js";
import { uniswapV3Provider } from "../providers/uniswap-v3.js";
import { addressesEqual, computeMinAmountOut } from "../providers/verify.js";
import { discoverCandidateRoutes, type RouteDiscoveryBounds } from "./discovery.js";
import { buildTokenMap, rankPoolsByNormalizedDepth } from "./poolRanking.js";
import type { CandidateRoute } from "./routes.js";

export interface EvaluatedRoute {
  route: CandidateRoute;
  quote?: RouteQuoteRecord;
  profitability?: ProfitabilityResult;
  gasEstimationSource?: GasEstimationSource;
  legDiagnostics?: readonly LegDiagnostic[];
  sizeEvaluations?: readonly TradeSizeEvaluation[];
  diagnostics?: RouteCostAttribution;
  accepted: boolean;
  rejectionReasons: string[];
}

export interface ScanReport {
  chainId: number;
  blockNumber: bigint;
  headBlockNumber: bigint;
  blockLag: bigint;
  blockTimestampSec: bigint;
  scannedAtMs: number;
  borrowAsset: Address;
  borrowAmount: bigint;
  maxFeePerGasWei: bigint;
  ethPriceInQuoteWad: bigint;
  ethPriceSource: "weth-identity" | "chainlink" | "explicit-override";
  aaveSnapshot: AaveReserveSnapshot;
  verifiedDeployments: readonly VerifiedProtocolDeployment[];
  verifiedPools: readonly VerifiedPool[];
  evaluatedRoutes: readonly EvaluatedRoute[];
  acceptedCount: number;
  rejectedCount: number;
  marketRejectedCount: number;
  technicalFailureCount: number;
  simulationOnly: true;
  executionEnabled: false;
}

export interface ScanOptions {
  borrowAsset: Address;
  borrowAmount: bigint;
  blockNumber?: bigint;
  /** Optional chain head block override for deterministic unit tests (otherwise fetched live from RPC). */
  currentBlockNumber?: bigint;
  /** Expected chain ID: 1 for Ethereum Mainnet read-only scanning, or 31337 for local Anvil simulation. */
  allowedChainId?: number;
  tokens?: readonly TokenConfig[];
  providers?: readonly DexQuoteProvider[];
  discoveryBounds?: Partial<RouteDiscoveryBounds>;
  /** Trade sizes to screen per route (defaults to 1%, 10%, and 100% of borrowAmount). */
  screeningAmounts?: readonly bigint[];
  /** Optional minimum normalized pool USD depth (scaled 1e18) to screen out dust pools. */
  minPoolDepthUsdWad?: bigint;
  slippageBps?: bigint;
  minProfit?: bigint;
  maxQuoteAgeMs?: number;
  maxBlockLag?: bigint;
  /** Optional override for gas price in wei (if omitted, read from RPC). */
  maxFeePerGasWei?: bigint;
  /** Optional override for ETH price in quote token WAD (if omitted, read from validated Chainlink feeds). */
  ethPriceInQuoteWad?: bigint;
  /** Optional override for token USD prices (scaled 1e18) used for pool ranking. */
  tokenUsdPricesWad?: ReadonlyMap<string, bigint>;
  /** Optional deployed simulation receiver target for live eth_estimateGas measurements. */
  simulationTarget?: SimulationGasTarget;
  nowMs?: number;
}

const WAD = 10n ** 18n;

interface ScreeningSizeSpec {
  label: string;
  amount: bigint;
}

/** Evaluates Aave reserve readiness and liquidity independently for any specific trade size. */
export function validateAaveLiquidityForAmount(
  aave: AaveReserveSnapshot,
  amount: bigint
): {
  reserveReady: boolean;
  liquidityAvailable: boolean;
  failureReasons: string[];
} {
  const statusReasons: string[] = [];
  if (!aave.reserveActive) statusReasons.push("Aave reserve is inactive");
  if (aave.reserveFrozen) statusReasons.push("Aave reserve is frozen");
  if (aave.reservePaused) statusReasons.push("Aave reserve is paused");
  if (!aave.flashLoanEnabled) statusReasons.push("Aave flash loans disabled for reserve");

  const liquidityAvailable = amount > 0n && aave.availableLiquidity >= amount;
  const failureReasons = [...statusReasons];
  if (!liquidityAvailable) {
    failureReasons.push("Insufficient Aave reserve liquidity");
  }

  return {
    reserveReady: statusReasons.length === 0,
    liquidityAvailable,
    failureReasons
  };
}

function buildScreeningSizes(
  borrowAmount: bigint,
  customAmounts?: readonly bigint[]
): ScreeningSizeSpec[] {
  if (customAmounts && customAmounts.length > 0) {
    const valid = customAmounts.filter((a) => a > 0n && a < borrowAmount);
    const uniqueSorted = [...new Set(valid)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const specs: ScreeningSizeSpec[] = uniqueSorted.map((amt) => {
      const pct = (amt * 100n) / borrowAmount;
      return { label: pct > 0n ? `${pct}%` : `${amt}`, amount: amt };
    });
    specs.push({ label: "100%", amount: borrowAmount });
    return specs;
  }

  const specs: ScreeningSizeSpec[] = [];
  const onePct = borrowAmount / 100n;
  const tenPct = borrowAmount / 10n;
  if (onePct > 0n && onePct < borrowAmount) {
    specs.push({ label: "1%", amount: onePct });
  }
  if (tenPct > onePct && tenPct < borrowAmount) {
    specs.push({ label: "10%", amount: tenPct });
  }
  specs.push({ label: "100%", amount: borrowAmount });
  return specs;
}

async function quoteRouteAtAmount(params: {
  client: PublicClient;
  route: CandidateRoute;
  borrowAsset: Address;
  amountIn: bigint;
  poolsByAddress: ReadonlyMap<string, VerifiedPool>;
  providersByDex: ReadonlyMap<string, DexQuoteProvider>;
  legQuoteCache: Map<string, Promise<LegQuoteRecord>>;
  chainId: number;
  blockNumber: bigint;
  blockTimestampSec: bigint;
  slippageBps: bigint;
  expectedChainId: number;
  nowMs: number;
}): Promise<{ quote?: RouteQuoteRecord; failureReason?: string; failureKind?: QuoteFailureKind }> {
  const legQuotes: LegQuoteRecord[] = [];
  let currentAmountIn = params.amountIn;

  for (let legIndex = 0; legIndex < params.route.legs.length; legIndex++) {
    const leg = params.route.legs[legIndex]!;
    const pool = params.poolsByAddress.get(leg.poolOrRouteId.toLowerCase());
    const provider = params.providersByDex.get(leg.dex);
    if (!pool || !provider) {
      return {
        failureReason: `leg ${legIndex} references unverified pool or provider`,
        failureKind: "rpc-provider-error"
      };
    }

    const cacheKey = `${pool.dex}:${pool.poolAddress.toLowerCase()}:${leg.tokenIn.toLowerCase()}:${leg.tokenOut.toLowerCase()}:${currentAmountIn.toString()}`;
    try {
      let quotePromise = params.legQuoteCache.get(cacheKey);
      if (!quotePromise) {
        quotePromise = provider.quoteExactInput(params.client, pool, {
          routeId: params.route.id,
          legIndex,
          tokenIn: leg.tokenIn,
          tokenOut: leg.tokenOut,
          amountIn: currentAmountIn,
          blockNumber: params.blockNumber,
          blockTimestampSec: params.blockTimestampSec,
          slippageBps: params.slippageBps,
          expectedChainId: params.expectedChainId,
          nowMs: params.nowMs
        });
        params.legQuoteCache.set(cacheKey, quotePromise);
      }
      const cachedQuote = await quotePromise;
      const legQuote: LegQuoteRecord = {
        ...cachedQuote,
        routeId: params.route.id,
        legIndex
      };
      legQuotes.push(legQuote);
      currentAmountIn = legQuote.amountOut;
    } catch (error: unknown) {
      params.legQuoteCache.delete(cacheKey);
      const message = error instanceof Error ? error.message : String(error);
      return {
        failureReason: `leg ${legIndex} quote failed: ${message}`,
        failureKind: classifyQuoteError(error)
      };
    }
  }

  const quotedOut = legQuotes[legQuotes.length - 1]!.amountOut;
  const minOut = computeMinAmountOut(quotedOut, params.slippageBps);
  const poolFeeIncludedInOutput = legQuotes.every((q) => q.poolFeeIncludedInOutput);
  const quotedAtMs = Math.min(...legQuotes.map((q) => q.quotedAtMs));
  const summedGas = legQuotes.reduce((acc, q) => acc + q.gasEstimate, 0n);

  return {
    quote: {
      chainId: params.chainId,
      blockNumber: params.blockNumber,
      blockTimestampSec: params.blockTimestampSec,
      quotedAtMs,
      routeId: params.route.id,
      routeKind: params.route.kind,
      borrowAsset: params.borrowAsset,
      amountIn: params.amountIn,
      amountOut: quotedOut,
      minAmountOut: minOut,
      slippageBps: params.slippageBps,
      poolFeeIncludedInOutput,
      totalGasEstimate: summedGas,
      legs: legQuotes
    }
  };
}

/**
 * Runs a read-only, block-pinned scan across Aave V3, Chainlink feeds, and verified DEX providers.
 * Evaluates all discovered V3 fee tiers without premature truncation, screens multiple trade sizes,
 * computes per-leg and full-route diagnostics, ranks routes by executable quote performance,
 * and preserves fail-closed rejection checks.
 */
export async function scanPinnedBlock(
  client: PublicClient,
  options: ScanOptions
): Promise<ScanReport> {
  const safety = assertSimulationSafety();
  const expectedChainId = options.allowedChainId ?? ethereum.chainId;
  const tokenList = options.tokens ?? defaultTokens;
  const enabledTokens = tokenList.filter((t) => t.enabledForScanning);
  const tokensByAddress = buildTokenMap(enabledTokens);

  const borrowToken = enabledTokens.find((t) => addressesEqual(t.address, options.borrowAsset));
  if (!borrowToken) {
    throw new Error(`Borrow asset ${options.borrowAsset} is not configured and enabled for scanning`);
  }

  const slippageBps = options.slippageBps ?? 30n;
  const minProfit = options.minProfit ?? 0n;
  const maxQuoteAgeMs = options.maxQuoteAgeMs ?? 15_000;
  const maxBlockLag = options.maxBlockLag ?? 2n;
  const nowMs = options.nowMs ?? Date.now();

  const aaveSnapshot = await inspectAaveReserve(client, borrowToken.address, options.borrowAmount, {
    ...(options.blockNumber !== undefined ? { blockNumber: options.blockNumber } : {}),
    expectedChainId
  });
  const { blockNumber, blockTimestampSec, chainId } = aaveSnapshot;

  const providers = options.providers ?? [uniswapV3Provider, uniswapV2Provider];
  const providersByDex = new Map<string, DexQuoteProvider>(
    providers.map((p) => [p.dexId, p])
  );

  const verifiedDeployments = await Promise.all(
    providers.map((provider) => provider.verifyDeployment(client, blockNumber, expectedChainId))
  );

  // Resolve ETH->quote price and token USD prices via validated Chainlink feeds (fail closed, no DEX fallback).
  let ethPriceInQuoteWad: bigint;
  let ethPriceSource: ScanReport["ethPriceSource"];
  if (options.ethPriceInQuoteWad !== undefined) {
    if (options.ethPriceInQuoteWad <= 0n) {
      throw new Error("ethPriceInQuoteWad override must be positive");
    }
    ethPriceInQuoteWad = options.ethPriceInQuoteWad;
    ethPriceSource = "explicit-override";
  } else {
    const resolved = await resolveChainlinkEthPriceInQuoteWad(
      client,
      borrowToken,
      blockNumber,
      blockTimestampSec,
      expectedChainId
    );
    ethPriceInQuoteWad = resolved.ethPriceInQuoteWad;
    ethPriceSource = resolved.source;
  }

  let tokenUsdPricesWad = options.tokenUsdPricesWad;
  if (!tokenUsdPricesWad && options.ethPriceInQuoteWad === undefined) {
    tokenUsdPricesWad = await resolveTokenUsdPricesWad(
      client,
      enabledTokens,
      blockNumber,
      blockTimestampSec,
      expectedChainId
    );
  }

  const poolDiscoveryPromises: Array<Promise<VerifiedPool[]>> = [];
  for (let i = 0; i < enabledTokens.length; i++) {
    for (let j = i + 1; j < enabledTokens.length; j++) {
      const tokenA = enabledTokens[i]!.address;
      const tokenB = enabledTokens[j]!.address;
      for (const provider of providers) {
        poolDiscoveryPromises.push(provider.discoverPools(client, tokenA, tokenB, blockNumber));
      }
    }
  }
  const discoveredRawPools = (await Promise.all(poolDiscoveryPromises)).flat();
  const rankedPools = rankPoolsByNormalizedDepth(
    discoveredRawPools,
    enabledTokens,
    tokenUsdPricesWad
  );

  const verifiedPools =
    options.minPoolDepthUsdWad !== undefined
      ? rankedPools.filter(
          (p) =>
            p.isDepthApproximation ||
            p.dex === "uniswap-v3" ||
            p.normalizedDepthUsdWad === undefined ||
            p.normalizedDepthUsdWad >= options.minPoolDepthUsdWad!
        )
      : rankedPools;

  const poolsByAddress = new Map<string, VerifiedPool>(
    verifiedPools.map((p) => [p.poolAddress.toLowerCase(), p])
  );

  const maxFeePerGasWei = options.maxFeePerGasWei ?? await client.getGasPrice();

  const candidateRoutes = discoverCandidateRoutes({
    borrowAsset: borrowToken.address,
    tokens: enabledTokens,
    verifiedPools,
    ...(tokenUsdPricesWad ? { tokenUsdPricesWad } : {}),
    ...(options.discoveryBounds ? { bounds: options.discoveryBounds } : {})
  });

  const fullAaveCheck = validateAaveLiquidityForAmount(aaveSnapshot, options.borrowAmount);
  const screeningSizes = buildScreeningSizes(options.borrowAmount, options.screeningAmounts);

  interface PendingRouteEval {
    route: CandidateRoute;
    rejectionReasons: string[];
    probeQuote?: RouteQuoteRecord;
    targetQuote?: RouteQuoteRecord;
    targetFailureKind?: QuoteFailureKind;
    gasEstimateResult?: Awaited<ReturnType<typeof estimateFullRouteSimulationGas>>;
    sizeQuotes: Array<{
      spec: ScreeningSizeSpec;
      quote?: RouteQuoteRecord;
      failureReason?: string;
      failureKind?: QuoteFailureKind;
      gasUnits?: bigint;
      gasEstimationSource?: GasEstimationSource;
    }>;
  }

  const pendingEvaluations: PendingRouteEval[] = [];
  const legQuoteCache = new Map<string, Promise<LegQuoteRecord>>();
  const ROUTE_CONCURRENCY = 6;

  for (let i = 0; i < candidateRoutes.length; i += ROUTE_CONCURRENCY) {
    const batch = candidateRoutes.slice(i, i + ROUTE_CONCURRENCY);
    const batchResults = await Promise.all(
      batch.map(async (route): Promise<PendingRouteEval> => {
        const rejectionReasons: string[] = [...fullAaveCheck.failureReasons];
        const sizeQuotes = await Promise.all(
          screeningSizes.map(async (spec) => {
            const quoted = await quoteRouteAtAmount({
              client,
              route,
              borrowAsset: borrowToken.address,
              amountIn: spec.amount,
              poolsByAddress,
              providersByDex,
              legQuoteCache,
              chainId,
              blockNumber,
              blockTimestampSec,
              slippageBps,
              expectedChainId,
              nowMs
            });

            if (!quoted.quote) {
              return {
                spec,
                ...(quoted.failureReason ? { failureReason: quoted.failureReason } : {}),
                ...(quoted.failureKind ? { failureKind: quoted.failureKind } : {})
              };
            }

            const isTargetSize = spec.amount === options.borrowAmount;
            const gasEstimateResult = await estimateFullRouteSimulationGas({
              routeQuote: quoted.quote,
              ...(isTargetSize && options.simulationTarget
                ? { client, simulationTarget: options.simulationTarget }
                : {}),
              nowMs,
              maxQuoteAgeMs
            });

            return {
              spec,
              quote: {
                ...quoted.quote,
                totalGasEstimate: gasEstimateResult.gasUnits
              },
              gasUnits: gasEstimateResult.gasUnits,
              gasEstimationSource: gasEstimateResult.source
            };
          })
        );

        const probeEntry = sizeQuotes[0]?.quote;
        const targetEntry = sizeQuotes[sizeQuotes.length - 1];
        if (!targetEntry?.quote) {
          rejectionReasons.push(targetEntry?.failureReason ?? "target trade-size quote failed");
          return {
            route,
            rejectionReasons,
            ...(probeEntry ? { probeQuote: probeEntry } : {}),
            ...(targetEntry?.failureKind ? { targetFailureKind: targetEntry.failureKind } : {}),
            sizeQuotes
          };
        }

        const targetGas = await estimateFullRouteSimulationGas({
          routeQuote: targetEntry.quote,
          ...(options.simulationTarget ? { client, simulationTarget: options.simulationTarget } : {}),
          nowMs,
          maxQuoteAgeMs
        });

        return {
          route,
          rejectionReasons,
          ...(probeEntry && probeEntry.amountIn < targetEntry.quote.amountIn
            ? { probeQuote: probeEntry }
            : {}),
          targetQuote: {
            ...targetEntry.quote,
            totalGasEstimate: targetGas.gasUnits
          },
          gasEstimateResult: targetGas,
          sizeQuotes
        };
      })
    );
    pendingEvaluations.push(...batchResults);
  }

  // Compare pinned quote block against actual latest chain head (never against itself).
  const headBlockNumber = options.currentBlockNumber ?? await client.getBlockNumber();
  const blockLag = headBlockNumber - blockNumber;

  const evaluatedRoutes: EvaluatedRoute[] = pendingEvaluations.map((entry) => {
    const sizeEvaluations: TradeSizeEvaluation[] = entry.sizeQuotes.map((sq) => {
      const sizeAaveCheck = validateAaveLiquidityForAmount(aaveSnapshot, sq.spec.amount);
      if (!sq.quote || sq.gasUnits === undefined || !sq.gasEstimationSource) {
        const sizeReasons = [...sizeAaveCheck.failureReasons, sq.failureReason ?? "quote failed"];
        return {
          sizeLabel: sq.spec.label,
          tradeSizeAmount: sq.spec.amount,
          aaveReserveReady: sizeAaveCheck.reserveReady,
          aaveLiquidityAvailable: sizeAaveCheck.liquidityAvailable,
          marketProfitable: false,
          isProfitable: false,
          rejectionReasons: sizeReasons,
          ...(sq.failureKind ? { quoteFailureKind: sq.failureKind } : {}),
          ...(sq.failureReason ? { quoteFailedReason: sq.failureReason } : {})
        };
      }
      const sizeProf = evaluateProfitability({
        borrowedAmount: sq.spec.amount,
        quotedReturn: sq.quote.amountOut,
        minQuotedReturn: sq.quote.minAmountOut,
        quoteIncludesPoolFees: sq.quote.poolFeeIncludedInOutput,
        flashLoanPremiumBps: aaveSnapshot.flashLoanPremiumBps,
        gasUnits: sq.gasUnits,
        maxFeePerGasWei,
        ethPriceInQuoteWad,
        quoteTokenDecimals: borrowToken.decimals,
        minProfit,
        maxQuoteAgeMs,
        quoteTimestampMs: sq.quote.quotedAtMs,
        nowMs,
        quoteBlockNumber: blockNumber,
        currentBlockNumber: headBlockNumber,
        maxBlockLag
      });

      const probeRate =
        entry.probeQuote && entry.probeQuote.amountIn > 0n
          ? (entry.probeQuote.amountOut * WAD) / entry.probeQuote.amountIn
          : undefined;
      const sizeRate = (sq.quote.amountOut * WAD) / sq.quote.amountIn;
      const sizeDeteriorationBps =
        probeRate !== undefined && sq.spec.amount > entry.probeQuote!.amountIn
          ? computeSizeDeteriorationBps(probeRate, sizeRate)
          : 0n;

      const sizeLegDiagnostics = buildLegDiagnostics(
        sq.quote.legs,
        tokensByAddress,
        sq.spec.amount > (entry.probeQuote?.amountIn ?? sq.spec.amount)
          ? entry.probeQuote?.legs
          : undefined
      );

      const sizeRejectionReasons = [...sizeAaveCheck.failureReasons, ...sizeProf.rejectionReasons];

      return {
        sizeLabel: sq.spec.label,
        tradeSizeAmount: sq.spec.amount,
        aaveReserveReady: sizeAaveCheck.reserveReady,
        aaveLiquidityAvailable: sizeAaveCheck.liquidityAvailable,
        marketProfitable: sizeProf.isProfitable,
        quotedReturn: sq.quote.amountOut,
        minQuotedReturn: sq.quote.minAmountOut,
        flashLoanPremium: sizeProf.flashLoanPremium,
        estimatedGasCostInQuote: sizeProf.estimatedGasCostInQuote,
        netProfit: sizeProf.netProfit,
        ...(sizeProf.worstCaseNetProfit !== undefined
          ? { worstCaseNetProfit: sizeProf.worstCaseNetProfit }
          : {}),
        sizeDeteriorationBps,
        gasEstimationSource: sq.gasEstimationSource,
        legDiagnostics: sizeLegDiagnostics,
        isProfitable: sizeProf.isProfitable && sizeAaveCheck.failureReasons.length === 0,
        rejectionReasons: sizeRejectionReasons
      };
    });

    if (!entry.targetQuote || !entry.gasEstimateResult) {
      const diagnostics = buildRouteCostAttribution({
        borrowedAmount: options.borrowAmount,
        accepted: false,
        ...(entry.probeQuote ? { probeQuote: entry.probeQuote } : {}),
        minProfit,
        rejectionReasons: entry.rejectionReasons,
        quoteFailureKind: entry.targetFailureKind ?? "rpc-provider-error",
        aaveLiquidityInsufficient: !fullAaveCheck.liquidityAvailable,
        aaveReserveNotReady: !fullAaveCheck.reserveReady,
        borrowAsset: borrowToken.address,
        tokensByAddress,
        ...(tokenUsdPricesWad ? { tokenUsdPricesWad } : {})
      });
      return {
        route: entry.route,
        sizeEvaluations,
        diagnostics,
        accepted: false,
        rejectionReasons: entry.rejectionReasons
      };
    }

    const profitability = evaluateProfitability({
      borrowedAmount: options.borrowAmount,
      quotedReturn: entry.targetQuote.amountOut,
      minQuotedReturn: entry.targetQuote.minAmountOut,
      quoteIncludesPoolFees: entry.targetQuote.poolFeeIncludedInOutput,
      flashLoanPremiumBps: aaveSnapshot.flashLoanPremiumBps,
      gasUnits: entry.gasEstimateResult.gasUnits,
      maxFeePerGasWei,
      ethPriceInQuoteWad,
      quoteTokenDecimals: borrowToken.decimals,
      minProfit,
      maxQuoteAgeMs,
      quoteTimestampMs: entry.targetQuote.quotedAtMs,
      nowMs,
      quoteBlockNumber: blockNumber,
      currentBlockNumber: headBlockNumber,
      maxBlockLag
    });

    const rejectionReasons = [...entry.rejectionReasons, ...profitability.rejectionReasons];
    const accepted = rejectionReasons.length === 0 && profitability.isProfitable;
    const legDiagnostics = buildLegDiagnostics(
      entry.targetQuote.legs,
      tokensByAddress,
      entry.probeQuote?.legs
    );
    const diagnostics = buildRouteCostAttribution({
      borrowedAmount: options.borrowAmount,
      accepted,
      targetQuote: entry.targetQuote,
      ...(entry.probeQuote ? { probeQuote: entry.probeQuote } : {}),
      profitability,
      minProfit,
      rejectionReasons,
      aaveLiquidityInsufficient: !fullAaveCheck.liquidityAvailable,
      aaveReserveNotReady: !fullAaveCheck.reserveReady,
      borrowAsset: borrowToken.address,
      tokensByAddress,
      ...(tokenUsdPricesWad ? { tokenUsdPricesWad } : {})
    });

    return {
      route: entry.route,
      quote: entry.targetQuote,
      profitability,
      gasEstimationSource: entry.gasEstimateResult.source,
      legDiagnostics,
      sizeEvaluations,
      diagnostics,
      accepted,
      rejectionReasons
    };
  });

  // Rank candidates using actual executable quotes (accepted first, then highest netProfit/quotedReturn, failures last).
  evaluatedRoutes.sort((a, b) => {
    if (a.accepted !== b.accepted) return a.accepted ? -1 : 1;
    const aHasQuote = a.quote !== undefined;
    const bHasQuote = b.quote !== undefined;
    if (aHasQuote !== bHasQuote) return aHasQuote ? -1 : 1;
    if (a.profitability && b.profitability && a.profitability.netProfit !== b.profitability.netProfit) {
      return b.profitability.netProfit > a.profitability.netProfit ? 1 : -1;
    }
    if (a.quote && b.quote && a.quote.amountOut !== b.quote.amountOut) {
      return b.quote.amountOut > a.quote.amountOut ? 1 : -1;
    }
    return a.route.id.localeCompare(b.route.id);
  });

  const acceptedCount = evaluatedRoutes.filter((r) => r.accepted).length;
  const technicalFailureCount = evaluatedRoutes.filter(
    (r) => r.diagnostics?.outcomeKind === "technical-failure"
  ).length;
  const marketRejectedCount = evaluatedRoutes.length - acceptedCount - technicalFailureCount;

  return {
    chainId,
    blockNumber,
    headBlockNumber,
    blockLag,
    blockTimestampSec,
    scannedAtMs: nowMs,
    borrowAsset: borrowToken.address,
    borrowAmount: options.borrowAmount,
    maxFeePerGasWei,
    ethPriceInQuoteWad,
    ethPriceSource,
    aaveSnapshot,
    verifiedDeployments,
    verifiedPools,
    evaluatedRoutes,
    acceptedCount,
    rejectedCount: evaluatedRoutes.length - acceptedCount,
    marketRejectedCount,
    technicalFailureCount,
    simulationOnly: safety.simulationOnly as true,
    executionEnabled: safety.executionEnabled as false
  };
}
