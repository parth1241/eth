import { describe, expect, it } from "vitest";
import { ethereum } from "../src/config/ethereum.js";
import { canonicalProtocols } from "../src/config/protocols.js";
import { tokens } from "../src/config/tokens.js";
import {
  buildLegDiagnostics,
  buildRouteCostAttribution,
  computeEffectiveRateWad
} from "../src/engine/diagnostics.js";
import { evaluateProfitability } from "../src/engine/profitability.js";
import type { LegQuoteRecord, RouteQuoteRecord, VerifiedPool } from "../src/providers/types.js";
import {
  buildTokenMap,
  normalizeTokenAmountWad,
  rankPoolsByNormalizedDepth
} from "../src/scanner/poolRanking.js";

describe("Token decimal normalization, pool depth ranking, and route diagnostics", () => {
  it("normalizes 6-decimal and 18-decimal token amounts cleanly to 18-decimal WAD", () => {
    expect(normalizeTokenAmountWad(1_000_000n, 6)).toBe(10n ** 18n);
    expect(normalizeTokenAmountWad(500_000n, 6)).toBe(5n * 10n ** 17n);
    expect(normalizeTokenAmountWad(2n * 10n ** 18n, 18)).toBe(2n * 10n ** 18n);
    expect(computeEffectiveRateWad(3_000_000_000n, 6, 10n ** 18n, 18)).toBe(
      (10n ** 18n * 10n ** 18n) / (3_000n * 10n ** 18n)
    );
  });

  it("ranks pools by normalized USD depth rather than raw V2 reserves vs V3 active liquidity", () => {
    const tokenUsdPrices = new Map<string, bigint>([
      [ethereum.usdc.toLowerCase(), 10n ** 18n],
      [canonicalProtocols.weth9.toLowerCase(), 3_000n * 10n ** 18n]
    ]);

    // Deep V2 pool: $10M USDC (10^13 in 6-dec) + 3,333 WETH ($10M) -> ~$20M depth.
    // Raw liquidityMetric0 = 10^13.
    const deepV2: VerifiedPool = {
      dex: "uniswap-v2",
      poolAddress: "0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc",
      factory: canonicalProtocols.uniswapV2.factory,
      routerAddress: canonicalProtocols.uniswapV2.router02,
      token0: ethereum.usdc,
      token1: canonicalProtocols.weth9,
      feeBps: 30,
      rawLiquidityMetricKind: "v2-reserves",
      liquidityMetric0: 10_000_000_000_000n,
      liquidityMetric1: 3_333n * 10n ** 18n,
      effectiveReserve0: 10_000_000_000_000n,
      effectiveReserve1: 3_333n * 10n ** 18n,
      blockNumber: 21_000_000n
    };

    // Shallow V3 pool: $10,000 USDC + 3.33 WETH -> ~$20k depth,
    // even though raw V3 uint128 liquidity (~1.8e17) is numerically larger than V2 reserve0 (10^13).
    const shallowV3: VerifiedPool = {
      dex: "uniswap-v3",
      poolAddress: "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640",
      factory: canonicalProtocols.uniswapV3.factory,
      routerAddress: canonicalProtocols.uniswapV3.swapRouter02,
      token0: ethereum.usdc,
      token1: canonicalProtocols.weth9,
      feeTierPpm: 500,
      feeBps: 5,
      rawLiquidityMetricKind: "v3-active-liquidity",
      liquidityMetric0: 180_000_000_000_000_000n,
      liquidityMetric1: 1n,
      effectiveReserve0: 10_000_000_000n,
      effectiveReserve1: 3_333_000_000_000_000_000n,
      blockNumber: 21_000_000n
    };

    const ranked = rankPoolsByNormalizedDepth([shallowV3, deepV2], tokens, tokenUsdPrices);
    expect(ranked[0]!.poolAddress).toBe(deepV2.poolAddress);
    expect(ranked[0]!.normalizedDepthUsdWad!).toBeGreaterThan(ranked[1]!.normalizedDepthUsdWad!);
  });

  it("computes per-leg diagnostics and distinguishes spread, price impact, Aave premium, gas, and slippage causes", () => {
    const tokenMap = buildTokenMap(tokens);
    const probeLeg0: LegQuoteRecord = {
      chainId: 1,
      blockNumber: 21_000_000n,
      blockTimestampSec: 1_730_000_000n,
      quotedAtMs: 10_000,
      routeId: "r",
      legIndex: 0,
      dex: "uniswap-v3",
      poolAddress: "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640",
      routerAddress: canonicalProtocols.uniswapV3.swapRouter02,
      tokenIn: ethereum.usdc,
      tokenOut: canonicalProtocols.weth9,
      amountIn: 1_000_000_000n, // 1,000 USDC
      amountOut: 333_000_000_000_000_000n, // 0.333 WETH
      minAmountOut: 331_335_000_000_000_000n,
      slippageBps: 50n,
      poolFeeIncludedInOutput: true,
      feeTierPpm: 500,
      feeBps: 5,
      gasEstimate: 140_000n
    };
    const probeLeg1: LegQuoteRecord = {
      ...probeLeg0,
      legIndex: 1,
      dex: "uniswap-v2",
      poolAddress: "0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc",
      routerAddress: canonicalProtocols.uniswapV2.router02,
      tokenIn: canonicalProtocols.weth9,
      tokenOut: ethereum.usdc,
      amountIn: 333_000_000_000_000_000n,
      amountOut: 1_010_000_000n, // +1% favorable spread at 1k size
      minAmountOut: 1_004_950_000n,
      feeBps: 30
    };
    delete probeLeg1.feeTierPpm;

    const targetLeg0: LegQuoteRecord = {
      ...probeLeg0,
      amountIn: 100_000_000_000n, // 100,000 USDC
      amountOut: 30_000_000_000_000_000_000n, // 10% worse due to price impact
      minAmountOut: 29_850_000_000_000_000_000n
    };
    const targetLeg1: LegQuoteRecord = {
      ...probeLeg1,
      amountIn: 30_000_000_000_000_000_000n,
      amountOut: 85_000_000_000n, // heavy price impact
      minAmountOut: 84_575_000_000n
    };

    const legDiags = buildLegDiagnostics([targetLeg0, targetLeg1], tokenMap, [probeLeg0, probeLeg1]);
    expect(legDiags[0]!.tokenInSymbol).toBe("USDC");
    expect(legDiags[0]!.tokenOutSymbol).toBe("WETH");
    expect(legDiags[0]!.priceImpactBps).toBeGreaterThan(900n);
    expect(legDiags[1]!.priceImpactBps).toBeGreaterThan(600n);

    const probeRoute: RouteQuoteRecord = {
      chainId: 1,
      blockNumber: 21_000_000n,
      blockTimestampSec: 1_730_000_000n,
      quotedAtMs: 10_000,
      routeId: "r",
      routeKind: "cross-dex",
      borrowAsset: ethereum.usdc,
      amountIn: 1_000_000_000n,
      amountOut: 1_010_000_000n,
      minAmountOut: 1_004_950_000n,
      slippageBps: 50n,
      poolFeeIncludedInOutput: true,
      totalGasEstimate: 500_000n,
      legs: [probeLeg0, probeLeg1]
    };
    const targetRoute: RouteQuoteRecord = {
      ...probeRoute,
      amountIn: 100_000_000_000n,
      amountOut: 85_000_000_000n,
      minAmountOut: 84_575_000_000n,
      legs: [targetLeg0, targetLeg1]
    };

    const prof = evaluateProfitability({
      borrowedAmount: 100_000_000_000n,
      quotedReturn: 85_000_000_000n,
      minQuotedReturn: 84_575_000_000n,
      quoteIncludesPoolFees: true,
      flashLoanPremiumBps: 5n,
      gasUnits: 500_000n,
      maxFeePerGasWei: 10_000_000_000n,
      ethPriceInQuoteWad: 3_000n * 10n ** 18n,
      quoteTokenDecimals: 6,
      minProfit: 0n,
      maxQuoteAgeMs: 15_000,
      quoteTimestampMs: 10_000,
      nowMs: 11_000
    });

    const attr = buildRouteCostAttribution({
      borrowedAmount: 100_000_000_000n,
      targetQuote: targetRoute,
      probeQuote: probeRoute,
      profitability: prof,
      minProfit: 0n,
      rejectionReasons: prof.rejectionReasons
    });

    expect(attr.spreadAndFeesDelta).toBe(1_000_000_000n); // +$1,000 extrapolated spread
    expect(attr.priceImpactLoss).toBe(16_000_000_000n); // $16,000 lost to price impact
    expect(attr.diagnosticCauses).toContain("price-impact");
    expect(attr.diagnosticCauses).not.toContain("bad-market-spread");

    // Case 2: Aave premium cause (positive trade spread covers principal, fails on premium)
    const aaveProf = evaluateProfitability({
      borrowedAmount: 100_000_000_000n,
      quotedReturn: 100_020_000_000n,
      minQuotedReturn: 100_020_000_000n,
      quoteIncludesPoolFees: true,
      flashLoanPremiumBps: 5n, // $50 premium
      gasUnits: 500_000n,
      maxFeePerGasWei: 1_000_000_000n,
      ethPriceInQuoteWad: 3_000n * 10n ** 18n,
      quoteTokenDecimals: 6,
      minProfit: 0n,
      maxQuoteAgeMs: 15_000,
      quoteTimestampMs: 10_000,
      nowMs: 11_000
    });
    const aaveAttr = buildRouteCostAttribution({
      borrowedAmount: 100_000_000_000n,
      targetQuote: { ...targetRoute, amountOut: 100_020_000_000n, minAmountOut: 100_020_000_000n },
      profitability: aaveProf,
      minProfit: 0n,
      rejectionReasons: aaveProf.rejectionReasons
    });
    expect(aaveAttr.diagnosticCauses).toContain("aave-premium");

    // Case 3: Gas cost cause & slippage failure cause
    const gasProf = evaluateProfitability({
      borrowedAmount: 100_000_000_000n,
      quotedReturn: 100_060_000_000n, // covers $50 premium, +$10 gross, gas is $15
      minQuotedReturn: 100_055_000_000n,
      quoteIncludesPoolFees: true,
      flashLoanPremiumBps: 5n,
      gasUnits: 500_000n,
      maxFeePerGasWei: 10_000_000_000n, // $15 gas
      ethPriceInQuoteWad: 3_000n * 10n ** 18n,
      quoteTokenDecimals: 6,
      minProfit: 0n,
      maxQuoteAgeMs: 15_000,
      quoteTimestampMs: 10_000,
      nowMs: 11_000
    });
    const gasAttr = buildRouteCostAttribution({
      borrowedAmount: 100_000_000_000n,
      targetQuote: { ...targetRoute, amountOut: 100_060_000_000n, minAmountOut: 100_055_000_000n },
      profitability: gasProf,
      minProfit: 0n,
      rejectionReasons: gasProf.rejectionReasons
    });
    expect(gasAttr.diagnosticCauses).toContain("gas-cost");
  });
});
