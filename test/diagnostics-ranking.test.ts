import { describe, expect, it } from "vitest";
import { ethereum } from "../src/config/ethereum.js";
import { canonicalProtocols } from "../src/config/protocols.js";
import { tokens } from "../src/config/tokens.js";
import {
  buildLegDiagnostics,
  buildRouteCostAttribution,
  classifyQuoteError,
  computeEffectiveRateWad,
  estimateCompoundedDexFees,
  estimatePerLegDexFeesInBorrowAsset
} from "../src/engine/diagnostics.js";
import { evaluateProfitability } from "../src/engine/profitability.js";
import type { LegQuoteRecord, RouteQuoteRecord, VerifiedPool } from "../src/providers/types.js";
import {
  buildTokenMap,
  computePoolNormalizedDepth,
  normalizeTokenAmountWad,
  rankPoolsByNormalizedDepth
} from "../src/scanner/poolRanking.js";

function makeLeg(overrides: Partial<LegQuoteRecord> = {}): LegQuoteRecord {
  return {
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
    amountIn: 100_000_000_000n,
    amountOut: 33_300_000_000_000_000_000n,
    minAmountOut: 33_133_500_000_000_000_000n,
    slippageBps: 50n,
    poolFeeIncludedInOutput: true,
    feeTierPpm: 500,
    feeBps: 5,
    gasEstimate: 140_000n,
    ...overrides
  };
}

function makeRouteQuote(
  amountIn: bigint,
  amountOut: bigint,
  minAmountOut: bigint,
  legs: readonly LegQuoteRecord[]
): RouteQuoteRecord {
  return {
    chainId: 1,
    blockNumber: 21_000_000n,
    blockTimestampSec: 1_730_000_000n,
    quotedAtMs: 10_000,
    routeId: "r",
    routeKind: "cross-dex",
    borrowAsset: ethereum.usdc,
    amountIn,
    amountOut,
    minAmountOut,
    slippageBps: 50n,
    poolFeeIncludedInOutput: true,
    totalGasEstimate: 300_000n,
    legs
  };
}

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

  it("keeps V2 and V3 metrics dimensionally separate and prefers V3 multi-tick/active-band over virtual reserves", () => {
    const tokenMap = buildTokenMap(tokens);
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

    // Virtual reserves look big ($2M), but bitmap multi-tick walk reveals only $200k ($100k per side).
    const v3MultiTickPool: VerifiedPool = {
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
      v3VirtualReserve0: 1_000_000_000_000n,
      v3VirtualReserve1: 333n * 10n ** 18n,
      effectiveReserve0: 1_000_000_000_000n,
      effectiveReserve1: 333n * 10n ** 18n,
      v3MultiTickToken0Capacity: 100_000_000_000n, // $100k
      v3MultiTickToken1Capacity: 33_333_333_333_333_333_333n, // ~$100k
      blockNumber: 21_000_000n
    };

    const shallowV3VirtualOnly: VerifiedPool = {
      dex: "uniswap-v3",
      poolAddress: "0xE0554a476A092703abdB3Ef35c80e0D76d32939F",
      factory: canonicalProtocols.uniswapV3.factory,
      routerAddress: canonicalProtocols.uniswapV3.swapRouter02,
      token0: ethereum.usdc,
      token1: canonicalProtocols.weth9,
      feeTierPpm: 100,
      feeBps: 1,
      rawLiquidityMetricKind: "v3-active-liquidity",
      liquidityMetric0: 180_000_000_000_000_000n,
      liquidityMetric1: 1n,
      effectiveReserve0: 10_000_000_000n,
      effectiveReserve1: 3_333_000_000_000_000_000n,
      blockNumber: 21_000_000n
    };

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

    const v2Depth = computePoolNormalizedDepth(deepV2, tokenMap, tokenUsdPrices);
    expect(v2Depth.isApproximation).toBe(false);
    expect(v2Depth.basis).toBe("v2-reserves");

    const v3MultiDepth = computePoolNormalizedDepth(v3MultiTickPool, tokenMap, tokenUsdPrices);
    expect(v3MultiDepth.isApproximation).toBe(true);
    expect(v3MultiDepth.basis).toBe("v3-bitmap-multi-tick");
    // Uses bounded $200k bitmap multi-tick depth rather than uncapped $2M virtual reserves!
    expect(v3MultiDepth.depthUsdWad).toBeLessThan(250_000n * 10n ** 18n);

    const ranked = rankPoolsByNormalizedDepth(
      [v3MissingApproximation, shallowV3VirtualOnly, v3MultiTickPool, deepV2],
      tokens,
      tokenUsdPrices
    );
    expect(ranked[0]!.poolAddress).toBe(deepV2.poolAddress);
    expect(ranked[0]!.isDepthApproximation).toBe(false);
    expect(ranked[1]!.poolAddress).toBe(v3MultiTickPool.poolAddress);
    expect(ranked[1]!.isDepthApproximation).toBe(true);
    expect(ranked[1]!.normalizedDepthBasis).toBe("v3-bitmap-multi-tick");
    expect(ranked[2]!.poolAddress).toBe(shallowV3VirtualOnly.poolAddress);
    expect(ranked[3]!.poolAddress).toBe(v3MissingApproximation.poolAddress);
    expect(ranked[3]!.normalizedDepthUsdWad).toBeUndefined();
  });

  it("attributes DEX trading fees per leg and converts intermediate-token fees via oracle or exit quote rather than flat notional compounding", () => {
    const tokenMap = buildTokenMap(tokens);
    const tokenUsdPrices = new Map<string, bigint>([
      [ethereum.usdc.toLowerCase(), 10n ** 18n],
      [canonicalProtocols.weth9.toLowerCase(), 3_000n * 10n ** 18n]
    ]);

    // Suppose leg 0 swaps 100,000 USDC at 5 bps fee ($50), but suffers severe price impact
    // returning only 15 WETH ($45,000 notional at Chainlink $3,000/ETH) instead of 33.3 WETH.
    // Leg 1 (30 bps on WETH) only charges 30 bps on 15 WETH = 0.045 WETH = $135, NOT $300!
    const leg0 = makeLeg({
      legIndex: 0,
      amountIn: 100_000_000_000n,
      amountOut: 15n * 10n ** 18n,
      feeTierPpm: 500,
      feeBps: 5
    });
    const leg1 = makeLeg({
      legIndex: 1,
      dex: "uniswap-v2",
      poolAddress: "0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc",
      routerAddress: canonicalProtocols.uniswapV2.router02,
      tokenIn: canonicalProtocols.weth9,
      tokenOut: ethereum.usdc,
      amountIn: 15n * 10n ** 18n,
      amountOut: 44_865_000_000n,
      minAmountOut: 44_640_675_000n,
      feeBps: 30,
      feeTierPpm: 3000
    });

    const oracleAttr = estimatePerLegDexFeesInBorrowAsset({
      borrowedAmount: 100_000_000_000n,
      legs: [leg0, leg1],
      borrowAsset: ethereum.usdc,
      tokensByAddress: tokenMap,
      tokenUsdPricesWad: tokenUsdPrices
    });

    expect(oracleAttr.basis).toBe("per-leg-oracle-converted");
    expect(oracleAttr.approximationNote).toContain("approximation");
    expect(oracleAttr.perLegFeeEstimates[0]!.feeInBorrowAssetEstimate).toBe(50_000_000n); // $50 on USDC
    expect(oracleAttr.perLegFeeEstimates[1]!.conversionSource).toBe("chainlink-usd-conversion");
    expect(oracleAttr.perLegFeeEstimates[1]!.feeInBorrowAssetEstimate).toBe(135_000_000n); // $135 on 15 WETH
    expect(oracleAttr.totalFeesInBorrowEstimate).toBe(185_000_000n); // $185 vs rough $349.85!

    const roughFlat = estimateCompoundedDexFees(100_000_000_000n, [leg0, leg1]);
    expect(roughFlat).toBeGreaterThan(340_000_000n);

    // Without Chainlink map, falls back cleanly to quote-implied / rough basis with explicit label.
    const impliedAttr = estimatePerLegDexFeesInBorrowAsset({
      borrowedAmount: 100_000_000_000n,
      legs: [leg0, leg1],
      borrowAsset: ethereum.usdc
    });
    expect(impliedAttr.basis).toBe("per-leg-quote-implied");
    expect(impliedAttr.perLegFeeEstimates[1]!.conversionSource).toBe("downstream-quote-implied");
    expect(impliedAttr.totalFeesInBorrowEstimate).toBeLessThan(200_000_000n);
  });

  it("distinguishes RPC errors, liquidity exhaustion, and contract quote reverts accurately", () => {
    expect(classifyQuoteError(new Error("HttpRequestError: 429 Too Many Requests"))).toBe(
      "rpc-provider-error"
    );
    expect(classifyQuoteError(new Error("TimeoutError: The request took too long to respond"))).toBe(
      "rpc-provider-error"
    );
    expect(classifyQuoteError(new Error("ExecutionRevertedError: SPL"))).toBe(
      "insufficient-liquidity"
    );
    expect(classifyQuoteError(new Error("ContractFunctionRevertedError: UniswapV2Library: INSUFFICIENT_LIQUIDITY"))).toBe(
      "insufficient-liquidity"
    );
    expect(
      classifyQuoteError(new Error("Uniswap V3 quote returned non-positive amountOut"))
    ).toBe("insufficient-liquidity");
    expect(
      classifyQuoteError(new Error("ContractFunctionRevertedError: execution reverted with reason STF"))
    ).toBe("quote-contract-revert");

    const rpcAttr = buildRouteCostAttribution({
      borrowedAmount: 100_000_000_000n,
      minProfit: 0n,
      rejectionReasons: ["leg 0 quote failed: HttpRequestError 429"],
      quoteFailureKind: "rpc-provider-error"
    });
    expect(rpcAttr.outcomeKind).toBe("technical-failure");
    expect(rpcAttr.diagnosticCauses).toEqual(["rpc-provider-error"]);
    expect(rpcAttr.diagnosticCauses).not.toContain("insufficient-liquidity");

    const revertAttr = buildRouteCostAttribution({
      borrowedAmount: 100_000_000_000n,
      minProfit: 0n,
      rejectionReasons: ["leg 0 quote failed: ContractFunctionRevertedError STF"],
      quoteFailureKind: "quote-contract-revert"
    });
    expect(revertAttr.outcomeKind).toBe("technical-failure");
    expect(revertAttr.diagnosticCauses).toEqual(["quote-contract-revert"]);
    expect(revertAttr.diagnosticCauses).not.toContain("insufficient-liquidity");

    const liqExhaustAttr = buildRouteCostAttribution({
      borrowedAmount: 100_000_000_000n,
      minProfit: 0n,
      rejectionReasons: ["leg 0 quote failed: ExecutionRevertedError SPL"],
      quoteFailureKind: "insufficient-liquidity"
    });
    expect(liqExhaustAttr.outcomeKind).toBe("market-rejection");
    expect(liqExhaustAttr.diagnosticCauses).toEqual(["insufficient-liquidity"]);
  });

  it("never classifies Aave reserve insufficiency as a bad market spread", () => {
    const leg0 = makeLeg({ amountIn: 100_000_000_000n, amountOut: 33_300_000_000_000_000_000n, feeBps: 0, feeTierPpm: 0 });
    const leg1 = makeLeg({
      legIndex: 1,
      tokenIn: canonicalProtocols.weth9,
      tokenOut: ethereum.usdc,
      amountIn: 33_300_000_000_000_000_000n,
      amountOut: 98_000_000_000n,
      minAmountOut: 97_510_000_000n,
      feeBps: 0,
      feeTierPpm: 0
    });
    const quote = makeRouteQuote(100_000_000_000n, 98_000_000_000n, 97_510_000_000n, [leg0, leg1]);
    const prof = evaluateProfitability({
      borrowedAmount: 100_000_000_000n,
      quotedReturn: 98_000_000_000n,
      minQuotedReturn: 97_510_000_000n,
      quoteIncludesPoolFees: true,
      flashLoanPremiumBps: 5n,
      gasUnits: 300_000n,
      maxFeePerGasWei: 10_000_000_000n,
      ethPriceInQuoteWad: 3_000n * 10n ** 18n,
      quoteTokenDecimals: 6,
      minProfit: 0n,
      maxQuoteAgeMs: 15_000,
      quoteTimestampMs: 10_000,
      nowMs: 11_000
    });

    const aaveInsufficentAttr = buildRouteCostAttribution({
      borrowedAmount: 100_000_000_000n,
      accepted: false,
      targetQuote: quote,
      profitability: prof,
      minProfit: 0n,
      rejectionReasons: ["Insufficient Aave reserve liquidity"],
      aaveLiquidityInsufficient: true
    });

    expect(aaveInsufficentAttr.diagnosticCauses).toContain("aave-insufficient-liquidity");
    expect(aaveInsufficentAttr.diagnosticCauses).not.toContain("bad-market-spread");
  });

  it("independently tests slippage, gas, aave-premium, bad-market-spread, dex-trading-fees, and size-deterioration causes", () => {
    const tokenMap = buildTokenMap(tokens);
    const baseEval = {
      borrowedAmount: 100_000_000_000n,
      quoteIncludesPoolFees: true,
      flashLoanPremiumBps: 5n, // $50 premium
      gasUnits: 500_000n,
      ethPriceInQuoteWad: 3_000n * 10n ** 18n,
      quoteTokenDecimals: 6,
      minProfit: 0n,
      maxQuoteAgeMs: 15_000,
      quoteTimestampMs: 10_000,
      nowMs: 11_000
    };

    const zeroFeeLeg0 = makeLeg({ feeBps: 0, feeTierPpm: 0 });
    const zeroFeeLeg1 = makeLeg({
      legIndex: 1,
      tokenIn: canonicalProtocols.weth9,
      tokenOut: ethereum.usdc,
      amountIn: 33_300_000_000_000_000_000n,
      feeBps: 0,
      feeTierPpm: 0
    });

    // 1. Independent market-spread cause (no probe quote supplied, negative pre-fee return)
    const spreadOut = 99_500_000_000n;
    const spreadProf = evaluateProfitability({
      ...baseEval,
      quotedReturn: spreadOut,
      minQuotedReturn: 99_000_000_000n,
      maxFeePerGasWei: 1_000_000_000n // ~$1.50 gas
    });
    const spreadAttr = buildRouteCostAttribution({
      borrowedAmount: 100_000_000_000n,
      accepted: false,
      targetQuote: makeRouteQuote(100_000_000_000n, spreadOut, 99_000_000_000n, [
        zeroFeeLeg0,
        { ...zeroFeeLeg1, amountOut: spreadOut, minAmountOut: 99_000_000_000n }
      ]),
      profitability: spreadProf,
      minProfit: 0n,
      rejectionReasons: spreadProf.rejectionReasons
    });
    expect(spreadAttr.diagnosticCauses).toEqual(["bad-market-spread"]);

    // 2. Independent aave-premium cause (trade clears borrowedAmount + minProfit, pushed negative by $50 premium)
    const premiumOut = 100_030_000_000n; // +$30 (< $50 premium)
    const premiumProf = evaluateProfitability({
      ...baseEval,
      quotedReturn: premiumOut,
      minQuotedReturn: 100_010_000_000n,
      maxFeePerGasWei: 1_000_000_000n
    });
    const premiumAttr = buildRouteCostAttribution({
      borrowedAmount: 100_000_000_000n,
      accepted: false,
      targetQuote: makeRouteQuote(100_000_000_000n, premiumOut, 100_010_000_000n, [
        zeroFeeLeg0,
        { ...zeroFeeLeg1, amountOut: premiumOut, minAmountOut: 100_010_000_000n }
      ]),
      profitability: premiumProf,
      minProfit: 0n,
      rejectionReasons: premiumProf.rejectionReasons
    });
    expect(premiumAttr.diagnosticCauses).toEqual(["aave-premium"]);

    // 3. Independent gas-cost cause (grossAfterRepayment = +$25 > 0, gas = $30 pushes netProfit = -$5 <= 0)
    const gasOut = 100_075_000_000n; // +$75 -> after $50 premium = +$25
    const gasProf = evaluateProfitability({
      ...baseEval,
      quotedReturn: gasOut,
      minQuotedReturn: 100_060_000_000n,
      maxFeePerGasWei: 20_000_000_000n // 500k * 20 gwei * $3000 = $30 gas
    });
    expect(gasProf.grossAfterRepayment).toBeGreaterThan(0n);
    expect(gasProf.netProfit).toBeLessThanOrEqual(0n);
    const gasAttr = buildRouteCostAttribution({
      borrowedAmount: 100_000_000_000n,
      accepted: false,
      targetQuote: makeRouteQuote(100_000_000_000n, gasOut, 100_060_000_000n, [
        zeroFeeLeg0,
        { ...zeroFeeLeg1, amountOut: gasOut, minAmountOut: 100_060_000_000n }
      ]),
      profitability: gasProf,
      minProfit: 0n,
      rejectionReasons: gasProf.rejectionReasons
    });
    expect(gasAttr.diagnosticCauses).toEqual(["gas-cost"]);

    // 4. Independent slippage-failure cause (netProfit > 0, worstCaseNetProfit <= 0)
    const slipOut = 100_200_000_000n;
    const slipMinOut = 100_020_000_000n;
    const slipProf = evaluateProfitability({
      ...baseEval,
      quotedReturn: slipOut,
      minQuotedReturn: slipMinOut,
      maxFeePerGasWei: 10_000_000_000n // $15 gas -> expected net +$135 > 0, worst -$45 < 0
    });
    expect(slipProf.netProfit).toBeGreaterThan(0n);
    expect(slipProf.passesWorstCaseSlippage).toBe(false);
    const slipAttr = buildRouteCostAttribution({
      borrowedAmount: 100_000_000_000n,
      accepted: false,
      targetQuote: makeRouteQuote(100_000_000_000n, slipOut, slipMinOut, [
        zeroFeeLeg0,
        { ...zeroFeeLeg1, amountOut: slipOut, minAmountOut: slipMinOut }
      ]),
      profitability: slipProf,
      minProfit: 0n,
      rejectionReasons: slipProf.rejectionReasons
    });
    expect(slipAttr.diagnosticCauses).toEqual(["slippage-failure"]);

    // 5. Leg diagnostics and size deterioration with probe vs target quotes
    const probeLeg0 = makeLeg({ amountIn: 1_000_000_000n, amountOut: 333_000_000_000_000_000n, v3InitializedTicksCrossed: 1 });
    const probeLeg1 = makeLeg({
      legIndex: 1,
      dex: "uniswap-v2",
      poolAddress: "0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc",
      routerAddress: canonicalProtocols.uniswapV2.router02,
      tokenIn: canonicalProtocols.weth9,
      tokenOut: ethereum.usdc,
      amountIn: 333_000_000_000_000_000n,
      amountOut: 1_010_000_000n,
      minAmountOut: 1_004_950_000n,
      feeBps: 30,
      feeTierPpm: 3000
    });
    const probeRoute = makeRouteQuote(1_000_000_000n, 1_010_000_000n, 1_004_950_000n, [probeLeg0, probeLeg1]);
    const detTargetLeg0 = makeLeg({ amountIn: 100_000_000_000n, amountOut: 30_000_000_000_000_000_000n, v3InitializedTicksCrossed: 5 });
    const detTargetLeg1 = makeLeg({
      ...probeLeg1,
      amountIn: 30_000_000_000_000_000_000n,
      amountOut: 85_000_000_000n,
      minAmountOut: 84_575_000_000n
    });
    const legDiags = buildLegDiagnostics([detTargetLeg0, detTargetLeg1], tokenMap, [probeLeg0, probeLeg1]);
    expect(legDiags[0]!.sizeDeteriorationBps).toBeGreaterThan(900n);
    expect(legDiags[0]!.v3InitializedTicksCrossed).toBe(5);

    const detAttr = buildRouteCostAttribution({
      borrowedAmount: 100_000_000_000n,
      accepted: false,
      targetQuote: makeRouteQuote(100_000_000_000n, 85_000_000_000n, 84_575_000_000n, [detTargetLeg0, detTargetLeg1]),
      probeQuote: probeRoute,
      profitability: spreadProf,
      minProfit: 0n,
      rejectionReasons: ["net profit does not exceed configured minimum"]
    });
    expect(detAttr.diagnosticCauses).toContain("size-deterioration");
    expect(detAttr.diagnosticCauses).not.toContain("bad-market-spread");

    // 6. Positive pre-fee spread killed by DEX trading fees -> dex-trading-fees
    const feeKilledAttr = buildRouteCostAttribution({
      borrowedAmount: 100_000_000_000n,
      accepted: false,
      targetQuote: makeRouteQuote(100_000_000_000n, 99_800_000_000n, 99_700_000_000n, [detTargetLeg0, detTargetLeg1]),
      probeQuote: makeRouteQuote(1_000_000_000n, 998_000_000n, 997_000_000n, [probeLeg0, probeLeg1]),
      profitability: spreadProf,
      minProfit: 0n,
      rejectionReasons: ["net profit does not exceed configured minimum"]
    });
    expect(feeKilledAttr.diagnosticCauses).toContain("dex-trading-fees");
    expect(feeKilledAttr.diagnosticCauses).not.toContain("bad-market-spread");
  });
});
