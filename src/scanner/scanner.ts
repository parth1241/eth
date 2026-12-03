import type { Address, PublicClient } from "viem";
import { ethereum } from "../config/ethereum.js";
import { canonicalProtocols } from "../config/protocols.js";
import { assertSimulationSafety } from "../config/safety.js";
import { tokens as defaultTokens, type TokenConfig } from "../config/tokens.js";
import {
  deriveEthPriceInQuoteWad,
  evaluateProfitability,
  type ProfitabilityResult
} from "../engine/profitability.js";
import {
  estimateFullRouteSimulationGas,
  type GasEstimationSource,
  type SimulationGasTarget
} from "../execution/gasEstimator.js";
import { inspectAaveReserve, type AaveReserveSnapshot } from "../providers/aave.js";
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
import type { CandidateRoute } from "./routes.js";

export interface EvaluatedRoute {
  route: CandidateRoute;
  quote?: RouteQuoteRecord;
  profitability?: ProfitabilityResult;
  gasEstimationSource?: GasEstimationSource;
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
  aaveSnapshot: AaveReserveSnapshot;
  verifiedDeployments: readonly VerifiedProtocolDeployment[];
  verifiedPools: readonly VerifiedPool[];
  evaluatedRoutes: readonly EvaluatedRoute[];
  acceptedCount: number;
  rejectedCount: number;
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
  slippageBps?: bigint;
  minProfit?: bigint;
  maxQuoteAgeMs?: number;
  maxBlockLag?: bigint;
  /** Optional override for gas price in wei (if omitted, read from RPC). */
  maxFeePerGasWei?: bigint;
  /** Optional override for ETH price in quote token WAD (if omitted, quoted from verified WETH->borrowAsset pool). */
  ethPriceInQuoteWad?: bigint;
  /** Optional deployed simulation receiver target for live eth_estimateGas measurements. */
  simulationTarget?: SimulationGasTarget;
  nowMs?: number;
}

const ONE_WETH = 10n ** 18n;

async function resolveEthPriceInQuoteWad(
  client: PublicClient,
  borrowToken: TokenConfig,
  verifiedPools: readonly VerifiedPool[],
  providersByDex: ReadonlyMap<string, DexQuoteProvider>,
  blockNumber: bigint,
  blockTimestampSec: bigint,
  slippageBps: bigint,
  expectedChainId: number,
  nowMs: number
): Promise<bigint> {
  if (addressesEqual(borrowToken.address, canonicalProtocols.weth9)) {
    return ONE_WETH;
  }

  const wethPools = verifiedPools
    .filter(
      (p) =>
        (addressesEqual(p.token0, canonicalProtocols.weth9) && addressesEqual(p.token1, borrowToken.address)) ||
        (addressesEqual(p.token1, canonicalProtocols.weth9) && addressesEqual(p.token0, borrowToken.address))
    )
    .sort((a, b) => (b.liquidityMetric0 > a.liquidityMetric0 ? 1 : b.liquidityMetric0 < a.liquidityMetric0 ? -1 : 0));

  for (const pool of wethPools) {
    const provider = providersByDex.get(pool.dex);
    if (!provider) continue;
    try {
      const quote = await provider.quoteExactInput(client, pool, {
        routeId: "eth-price-oracle-quote",
        legIndex: 0,
        tokenIn: canonicalProtocols.weth9,
        tokenOut: borrowToken.address,
        amountIn: ONE_WETH,
        blockNumber,
        blockTimestampSec,
        slippageBps,
        expectedChainId,
        nowMs
      });
      if (quote.amountOut > 0n) {
        return deriveEthPriceInQuoteWad(ONE_WETH, quote.amountOut, borrowToken.decimals);
      }
    } catch {
      // Try next verified WETH pool
    }
  }

  throw new Error(`Unable to derive verified on-chain ETH price in ${borrowToken.symbol} at block ${blockNumber}`);
}

/**
 * Runs a read-only, block-pinned scan across Aave V3 and verified DEX providers.
 * Compares quote block against the live chain head and estimates full-route simulation gas.
 */
export async function scanPinnedBlock(
  client: PublicClient,
  options: ScanOptions
): Promise<ScanReport> {
  const safety = assertSimulationSafety();
  const expectedChainId = options.allowedChainId ?? ethereum.chainId;
  const tokenList = options.tokens ?? defaultTokens;
  const borrowToken = tokenList.find(
    (t) => t.enabledForScanning && addressesEqual(t.address, options.borrowAsset)
  );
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

  // Verify protocol deployments against canonical registries and bytecode.
  const verifiedDeployments = await Promise.all(
    providers.map((provider) => provider.verifyDeployment(client, blockNumber, expectedChainId))
  );

  // Discover verified pools across enabled token pairs.
  const enabledTokens = tokenList.filter((t) => t.enabledForScanning);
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
  const verifiedPools = (await Promise.all(poolDiscoveryPromises)).flat();
  const poolsByAddress = new Map<string, VerifiedPool>(
    verifiedPools.map((p) => [p.poolAddress.toLowerCase(), p])
  );

  const maxFeePerGasWei = options.maxFeePerGasWei ?? await client.getGasPrice();
  const ethPriceInQuoteWad =
    options.ethPriceInQuoteWad ??
    await resolveEthPriceInQuoteWad(
      client,
      borrowToken,
      verifiedPools,
      providersByDex,
      blockNumber,
      blockTimestampSec,
      slippageBps,
      expectedChainId,
      nowMs
    );

  const candidateRoutes = discoverCandidateRoutes({
    borrowAsset: borrowToken.address,
    tokens: enabledTokens,
    verifiedPools,
    ...(options.discoveryBounds ? { bounds: options.discoveryBounds } : {})
  });

  const aaveFailureReasons: string[] = [];
  if (!aaveSnapshot.reserveActive) aaveFailureReasons.push("Aave reserve is inactive");
  if (aaveSnapshot.reserveFrozen) aaveFailureReasons.push("Aave reserve is frozen");
  if (aaveSnapshot.reservePaused) aaveFailureReasons.push("Aave reserve is paused");
  if (!aaveSnapshot.flashLoanEnabled) aaveFailureReasons.push("Aave flash loans disabled for reserve");
  if (!aaveSnapshot.requestedAmountAvailable) aaveFailureReasons.push("Insufficient Aave reserve liquidity");

  // Quote all candidate routes at the pinned block first, then verify freshness against live chain head.
  const pendingEvaluations: Array<{
    route: CandidateRoute;
    rejectionReasons: string[];
    routeQuote?: RouteQuoteRecord;
    gasEstimateResult?: Awaited<ReturnType<typeof estimateFullRouteSimulationGas>>;
  }> = [];

  for (const route of candidateRoutes) {
    const rejectionReasons: string[] = [...aaveFailureReasons];
    const legQuotes: LegQuoteRecord[] = [];
    let currentAmountIn = options.borrowAmount;
    let quoteFailed = false;

    for (let legIndex = 0; legIndex < route.legs.length; legIndex++) {
      const leg = route.legs[legIndex]!;
      const pool = poolsByAddress.get(leg.poolOrRouteId.toLowerCase());
      const provider = providersByDex.get(leg.dex);
      if (!pool || !provider) {
        rejectionReasons.push(`leg ${legIndex} references unverified pool or provider`);
        quoteFailed = true;
        break;
      }

      try {
        const legQuote = await provider.quoteExactInput(client, pool, {
          routeId: route.id,
          legIndex,
          tokenIn: leg.tokenIn,
          tokenOut: leg.tokenOut,
          amountIn: currentAmountIn,
          blockNumber,
          blockTimestampSec,
          slippageBps,
          expectedChainId,
          nowMs
        });
        legQuotes.push(legQuote);
        currentAmountIn = legQuote.amountOut;
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        rejectionReasons.push(`leg ${legIndex} quote failed: ${message}`);
        quoteFailed = true;
        break;
      }
    }

    if (quoteFailed || legQuotes.length !== route.legs.length) {
      pendingEvaluations.push({ route, rejectionReasons });
      continue;
    }

    const quotedOut = legQuotes[legQuotes.length - 1]!.amountOut;
    const minOut = computeMinAmountOut(quotedOut, slippageBps);
    const poolFeeIncludedInOutput = legQuotes.every((q) => q.poolFeeIncludedInOutput);
    const quotedAtMs = Math.min(...legQuotes.map((q) => q.quotedAtMs));

    const prelimQuote: RouteQuoteRecord = {
      chainId,
      blockNumber,
      blockTimestampSec,
      quotedAtMs,
      routeId: route.id,
      routeKind: route.kind,
      borrowAsset: borrowToken.address,
      amountIn: options.borrowAmount,
      amountOut: quotedOut,
      minAmountOut: minOut,
      slippageBps,
      poolFeeIncludedInOutput,
      totalGasEstimate: 0n,
      legs: legQuotes
    };

    const gasEstimateResult = await estimateFullRouteSimulationGas({
      routeQuote: prelimQuote,
      ...(options.simulationTarget ? { client, simulationTarget: options.simulationTarget } : {}),
      nowMs,
      maxQuoteAgeMs
    });

    pendingEvaluations.push({
      route,
      rejectionReasons,
      routeQuote: {
        ...prelimQuote,
        totalGasEstimate: gasEstimateResult.gasUnits
      },
      gasEstimateResult
    });
  }

  // Compare pinned quote block against actual latest chain head (never against itself).
  const headBlockNumber = options.currentBlockNumber ?? await client.getBlockNumber();
  const blockLag = headBlockNumber - blockNumber;

  const evaluatedRoutes: EvaluatedRoute[] = pendingEvaluations.map((entry) => {
    if (!entry.routeQuote || !entry.gasEstimateResult) {
      return {
        route: entry.route,
        accepted: false,
        rejectionReasons: entry.rejectionReasons
      };
    }

    const profitability = evaluateProfitability({
      borrowedAmount: options.borrowAmount,
      quotedReturn: entry.routeQuote.amountOut,
      minQuotedReturn: entry.routeQuote.minAmountOut,
      quoteIncludesPoolFees: entry.routeQuote.poolFeeIncludedInOutput,
      flashLoanPremiumBps: aaveSnapshot.flashLoanPremiumBps,
      gasUnits: entry.gasEstimateResult.gasUnits,
      maxFeePerGasWei,
      ethPriceInQuoteWad,
      quoteTokenDecimals: borrowToken.decimals,
      minProfit,
      maxQuoteAgeMs,
      quoteTimestampMs: entry.routeQuote.quotedAtMs,
      nowMs,
      quoteBlockNumber: blockNumber,
      currentBlockNumber: headBlockNumber,
      maxBlockLag
    });

    const rejectionReasons = [...entry.rejectionReasons, ...profitability.rejectionReasons];
    const accepted = rejectionReasons.length === 0 && profitability.isProfitable;

    return {
      route: entry.route,
      quote: entry.routeQuote,
      profitability,
      gasEstimationSource: entry.gasEstimateResult.source,
      accepted,
      rejectionReasons
    };
  });

  const acceptedCount = evaluatedRoutes.filter((r) => r.accepted).length;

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
    aaveSnapshot,
    verifiedDeployments,
    verifiedPools,
    evaluatedRoutes,
    acceptedCount,
    rejectedCount: evaluatedRoutes.length - acceptedCount,
    simulationOnly: safety.simulationOnly as true,
    executionEnabled: safety.executionEnabled as false
  };
}
