import type { Address, PublicClient } from "viem";
import { canonicalProtocols } from "../config/protocols.js";
import { assertSimulationSafety } from "../config/safety.js";
import { tokens as defaultTokens, type TokenConfig } from "../config/tokens.js";
import {
  deriveEthPriceInQuoteWad,
  evaluateProfitability,
  type ProfitabilityResult
} from "../engine/profitability.js";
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
  accepted: boolean;
  rejectionReasons: string[];
}

export interface ScanReport {
  chainId: number;
  blockNumber: bigint;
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
  /** Gas overhead for flashLoanSimple callback & repayment beyond swap legs. */
  flashLoanGasOverhead?: bigint;
  nowMs?: number;
}

const DEFAULT_FLASH_LOAN_OVERHEAD_GAS = 120_000n;
const ONE_WETH = 10n ** 18n;

async function resolveEthPriceInQuoteWad(
  client: PublicClient,
  borrowToken: TokenConfig,
  verifiedPools: readonly VerifiedPool[],
  providersByDex: ReadonlyMap<string, DexQuoteProvider>,
  blockNumber: bigint,
  blockTimestampSec: bigint,
  slippageBps: bigint,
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
 * Enforces simulation-only safety boundaries and fails closed on missing/inconsistent state.
 */
export async function scanPinnedBlock(
  client: PublicClient,
  options: ScanOptions
): Promise<ScanReport> {
  const safety = assertSimulationSafety();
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
  const flashLoanGasOverhead = options.flashLoanGasOverhead ?? DEFAULT_FLASH_LOAN_OVERHEAD_GAS;
  const nowMs = options.nowMs ?? Date.now();

  const aaveSnapshot = await inspectAaveReserve(
    client,
    borrowToken.address,
    options.borrowAmount,
    options.blockNumber !== undefined ? { blockNumber: options.blockNumber } : {}
  );
  const { blockNumber, blockTimestampSec, chainId } = aaveSnapshot;

  const providers = options.providers ?? [uniswapV3Provider, uniswapV2Provider];
  const providersByDex = new Map<string, DexQuoteProvider>(
    providers.map((p) => [p.dexId, p])
  );

  // Verify protocol deployments against canonical registries and bytecode.
  const verifiedDeployments = await Promise.all(
    providers.map((provider) => provider.verifyDeployment(client, blockNumber))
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

  const evaluatedRoutes: EvaluatedRoute[] = [];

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
      evaluatedRoutes.push({
        route,
        accepted: false,
        rejectionReasons
      });
      continue;
    }

    const totalGasEstimate =
      legQuotes.reduce((acc, q) => acc + q.gasEstimate, 0n) + flashLoanGasOverhead;
    const quotedOut = legQuotes[legQuotes.length - 1]!.amountOut;
    const minOut = computeMinAmountOut(quotedOut, slippageBps);
    const poolFeeIncludedInOutput = legQuotes.every((q) => q.poolFeeIncludedInOutput);
    const quotedAtMs = Math.min(...legQuotes.map((q) => q.quotedAtMs));

    const routeQuote: RouteQuoteRecord = {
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
      totalGasEstimate,
      legs: legQuotes
    };

    const profitability = evaluateProfitability({
      borrowedAmount: options.borrowAmount,
      quotedReturn: quotedOut,
      minQuotedReturn: minOut,
      quoteIncludesPoolFees: poolFeeIncludedInOutput,
      flashLoanPremiumBps: aaveSnapshot.flashLoanPremiumBps,
      gasUnits: totalGasEstimate,
      maxFeePerGasWei,
      ethPriceInQuoteWad,
      quoteTokenDecimals: borrowToken.decimals,
      minProfit,
      maxQuoteAgeMs,
      quoteTimestampMs: quotedAtMs,
      nowMs,
      quoteBlockNumber: blockNumber,
      currentBlockNumber: blockNumber,
      maxBlockLag
    });

    rejectionReasons.push(...profitability.rejectionReasons);
    const accepted = rejectionReasons.length === 0 && profitability.isProfitable;

    evaluatedRoutes.push({
      route,
      quote: routeQuote,
      profitability,
      accepted,
      rejectionReasons
    });
  }

  const acceptedCount = evaluatedRoutes.filter((r) => r.accepted).length;

  return {
    chainId,
    blockNumber,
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
