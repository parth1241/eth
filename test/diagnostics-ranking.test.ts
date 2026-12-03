import { describe, expect, it } from "vitest";
import { ethereum } from "../src/config/ethereum.js";
import { canonicalProtocols } from "../src/config/protocols.js";
import { tokens } from "../src/config/tokens.js";
import {
  buildLegDiagnostics,
  buildRouteCostAttribution,
  classifyQuoteError,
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
  it("normalizes 6-, 8-, and 18-decimal token amounts cleanly to 18-decimal WAD", () => {
    expect(normalizeTokenAmountWad(1_000_000n, 6)).toBe(10n ** 18n);
    expect(normalizeTokenAmountWad(500_000n, 6)).toBe(5n * 10n ** 17n);
    expect(normalizeTokenAmountWad(100_000_000n, 8)).toBe(10n ** 18n);
    expect(normalizeTokenAmountWad(2n * 10n ** 18n, 18)).toBe(2n * 10n ** 18n);
    expect(computeEffectiveRateWad(3_000_000_000n, 6, 10n ** 18n, 18)).toBe(
      (10n ** 18n * 10n ** 18n) / (3_000n * 10n ** 18n)
    );
  });

  it("keeps V2 and V3 liquidity metrics dimensionally separate and ranks by normalized USD depth", () => {
    const tokenUsdPrices = new Map<string, bigint>([
      [ethereum.usdc.toLowerCase(), 10n ** 18n],
      [canonicalProtocols.weth9.toLowerCase(), 3_000n * 10n ** 18n]
    ]);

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

    // Also verify a V3 pool without slot0 reserves gets 0 ranking score (never treats raw L as V2 reserve0).
    const v3MissingApproximation: VerifiedPool = {
      dex: "uniswap-v3",
      poolAddress: "0x8ad599c3A0ff1De082011EFDDc58f1908eb6e6D8",
      factory: canonicalProtocols.uniswapV3.factory,
      routerAddress: canonicalProtocols.uniswapV3.swapRouter02,
      token0: ethereum.usdc,
      token1: canonicalProtocols.weth9,
      feeTierPpm: 3000,
      feeBps: 30,
      rawLiquidityMetricKind: "v3-active-liquidity",
      liquidityMetric0: 999_999_999_999_999_999_999n,
      liquidityMetric1: 0n,
      blockNumber: 21_000_000n
    };

    const ranked = rankPoolsByNormalizedDepth(
      [v3MissingApproximation, shallowV3, deepV2],
      tokens,
      tokenUsdPrices
    );
    expect(ranked[0]!.poolAddress).toBe(deepV2.poolAddress);
    expect(ranked[1]!.poolAddress).toBe(shallowV3.poolAddress);
    expect(ranked[2]!.poolAddress).toBe(v3MissingApproximation.poolAddress);
    expect(ranked[2]!.normalizedDepthUsdWad).toBeUndefined();
  });

  it("classifies RPC errors vs insufficient liquidity without mislabelling RPC errors", () => {
    expect(classifyQuoteError(new Error("HttpRequestError: 429 Too Many Requests"))).toBe(
      "rpc-provider-error"
    );
    expect(classifyQuoteError(new Error("TimeoutError: The request took too long to respond"))).toBe(
      "rpc-provider-error"
    );
    expect(classifyQuoteError(new Error("ExecutionRevertedError: SPL"))).toBe(
      "insufficient-liquidity"
    );
    expect(
      classifyQuoteError(new Error("Uniswap V3 quote returned non-positive amountOut"))
    ).toBe("insufficient-liquidity");

    const rpcAttr = buildRouteCostAttribution({
      borrowedAmount: 100_000_000_000n,
      minProfit: 0n,
      rejectionReasons: ["leg 0 quote failed: HttpRequestError 429"],
      quoteFailureKind: "rpc-provider-error"
    });
    expect(rpcAttr.outcomeKind).toBe("technical-failure");
    expect(rpcAttr.diagnosticCauses).toEqual(["rpc-provider-error"]);
    expect(rpcAttr.diagnosticCauses).not.toContain("insufficient-liquidity");
  });

  it("distinguishes raw bad market spread, DEX trading fees, size deterioration, Aave premium, gas, and slippage without contradictions", () => {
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
      amountIn: 1_000_000_000n,
      amountOut: 333_000_000_000_000_000n,
      minAmountOut: 331_335_000_000_000_000n,
      slippageBps: 50n,
      poolFeeIncludedInOutput: true,
      feeTierPpm: 500,
      feeBps: 5,
      v3InitializedTicksCrossed: 1,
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
      amountOut: 1_010_000_000n, // +1% baseline after fees
      minAmountOut: 1_004_950_000n,
      feeBps: 30
    };
    delete probeLeg1.feeTierPpm;
    delete probeLeg1.v3InitializedTicksCrossed;

    const targetLeg0: LegQuoteRecord = {
      ...probeLeg0,
      amountIn: 100_000_000_000n,
      amountOut: 30_000_000_000_000_000_000n,
      minAmountOut: 29_850_000_000_000_000_000n,
      v3InitializedTicksCrossed: 5
    };
    const targetLeg1: LegQuoteRecord = {
      ...probeLeg1,
      amountIn: 30_000_000_000_000_000_000n,
      amountOut: 85_000_000_000n,
      minAmountOut: 84_575_000_000n
    };

    const legDiags = buildLegDiagnostics([targetLeg0, targetLeg1], tokenMap, [probeLeg0, probeLeg1]);
    expect(legDiags[0]!.tokenInSymbol).toBe("USDC");
    expect(legDiags[0]!.tokenOutSymbol).toBe("WETH");
    expect(legDiags[0]!.sizeDeteriorationBps).toBeGreaterThan(900n);
    expect(legDiags[0]!.v3InitializedTicksCrossed).toBe(5);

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

    // Case 1: Size-induced deterioration on favorable baseline
    const prof1 = evaluateProfitability({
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
    const attr1 = buildRouteCostAttribution({
      borrowedAmount: 100_000_000_000n,
      accepted: prof1.isProfitable,
      targetQuote: targetRoute,
      probeQuote: probeRoute,
      profitability: prof1,
      minProfit: 0n,
      rejectionReasons: prof1.rejectionReasons
    });
    expect(attr1.diagnosticCauses).toContain("size-deterioration");
    expect(attr1.diagnosticCauses).not.toContain("bad-market-spread");
    expect(attr1.diagnosticCauses).not.toContain("dex-trading-fees");

    // Case 2: Raw spread is +0.15% (+$150) on $100k, but 35 bps DEX fees (~$350) turn probe negative (-$200) -> dex-trading-fees
    const feeKilledProbe: RouteQuoteRecord = {
      ...probeRoute,
      amountOut: 998_000_000n // -20 bps after 35 bps DEX fees -> raw spread was +15 bps
    };
    const attrFee = buildRouteCostAttribution({
      borrowedAmount: 100_000_000_000n,
      accepted: false,
      targetQuote: { ...targetRoute, amountOut: 99_800_000_000n, minAmountOut: 99_700_000_000n },
      probeQuote: feeKilledProbe,
      profitability: prof1,
      minProfit: 0n,
      rejectionReasons: ["net profit does not exceed configured minimum"]
    });
    expect(attrFee.diagnosticCauses).toContain("dex-trading-fees");
    expect(attrFee.diagnosticCauses).not.toContain("bad-market-spread");

    // Case 3: Slippage failure when quoted netProfit > minProfit but worstCaseNetProfit <= minProfit
    const slipProf = evaluateProfitability({
      borrowedAmount: 100_000_000_000n,
      quotedReturn: 100_200_000_000n,
      minQuotedReturn: 100_020_000_000n,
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
    expect(slipProf.isProfitable).toBe(false);
    const slipAttr = buildRouteCostAttribution({
      borrowedAmount: 100_000_000_000n,
      accepted: false,
      targetQuote: { ...targetRoute, amountOut: 100_200_000_000n, minAmountOut: 100_020_000_000n },
      profitability: slipProf,
      minProfit: 0n,
      rejectionReasons: slipProf.rejectionReasons
    });
    expect(slipAttr.diagnosticCauses).toContain("slippage-failure");
  });
});
