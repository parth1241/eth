import type { Address, PublicClient } from "viem";
import { describe, expect, it } from "vitest";
import { ethereum } from "../src/config/ethereum.js";
import { canonicalProtocols } from "../src/config/protocols.js";
import { tokens } from "../src/config/tokens.js";
import type { DexQuoteProvider, VerifiedPool } from "../src/providers/types.js";
import { addressesEqual } from "../src/providers/verify.js";
import { scanPinnedBlock } from "../src/scanner/scanner.js";

const ATOKEN: Address = "0x98C23E9d8f34FEFb1B7BD6a91B7FF122F4e16F5c";
const V3_USDC_WETH: Address = "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640";
const V2_USDC_WETH: Address = "0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc";

function mockClientForScanner(availableAaveLiquidity = 50_000_000_000_000n): PublicClient {
  return {
    getChainId: async () => 1,
    getBlockNumber: async () => 21_000_000n,
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({
      number: blockNumber,
      timestamp: 1_730_000_000n
    }),
    getGasPrice: async () => 10_000_000_000n,
    getCode: async () => "0x60806040",
    readContract: async ({
      address,
      functionName
    }: {
      address: Address;
      functionName: string;
    }) => {
      const addr = address.toLowerCase();
      if (addr === canonicalProtocols.chainlink.ethUsd.address.toLowerCase()) {
        if (functionName === "decimals") return 8;
        if (functionName === "description") return "ETH / USD";
        if (functionName === "latestRoundData") {
          return [100n, 3_000_00000000n, 1_729_999_900n, 1_729_999_950n, 100n];
        }
      }
      if (
        addr === canonicalProtocols.chainlink.usdcUsd.address.toLowerCase() ||
        addr === canonicalProtocols.chainlink.daiUsd.address.toLowerCase()
      ) {
        if (functionName === "decimals") return 8;
        if (functionName === "description") {
          return addr === canonicalProtocols.chainlink.usdcUsd.address.toLowerCase()
            ? "USDC / USD"
            : "DAI / USD";
        }
        if (functionName === "latestRoundData") {
          return [100n, 1_00000000n, 1_729_999_900n, 1_729_999_950n, 100n];
        }
      }
      if (functionName === "getPool") return canonicalProtocols.aaveV3.pool;
      if (functionName === "FLASHLOAN_PREMIUM_TOTAL") return 5n;
      if (functionName === "getReserveData") {
        return {
          configuration: { data: (1n << 56n) | (1n << 63n) },
          aTokenAddress: ATOKEN
        };
      }
      if (functionName === "UNDERLYING_ASSET_ADDRESS") return ethereum.usdc;
      if (functionName === "balanceOf") return availableAaveLiquidity;
      throw new Error(`Unexpected readContract: ${address} ${functionName}`);
    }
  } as unknown as PublicClient;
}

describe("scanPinnedBlock", () => {
  it("quotes discovered cross-DEX routes at a pinned block and records profitability/rejections", async () => {
    const v3Provider: DexQuoteProvider = {
      dexId: "uniswap-v3",
      verifyDeployment: async () => ({
        chainId: 1,
        blockNumber: 21_000_000n,
        dex: "uniswap-v3",
        factory: canonicalProtocols.uniswapV3.factory,
        router: canonicalProtocols.uniswapV3.swapRouter02,
        quoter: canonicalProtocols.uniswapV3.quoterV2,
        verifiedAtMs: 1_730_000_000_000
      }),
      discoverPools: async (_c, tokenA, tokenB, blockNumber): Promise<VerifiedPool[]> => {
        if (
          (addressesEqual(tokenA, ethereum.usdc) && addressesEqual(tokenB, canonicalProtocols.weth9)) ||
          (addressesEqual(tokenB, ethereum.usdc) && addressesEqual(tokenA, canonicalProtocols.weth9))
        ) {
          return [{
            dex: "uniswap-v3",
            poolAddress: V3_USDC_WETH,
            factory: canonicalProtocols.uniswapV3.factory,
            routerAddress: canonicalProtocols.uniswapV3.swapRouter02,
            token0: ethereum.usdc,
            token1: canonicalProtocols.weth9,
            feeTierPpm: 500,
            feeBps: 5,
            liquidityMetric0: 1_000_000n,
            liquidityMetric1: 0n,
            blockNumber
          }];
        }
        return [];
      },
      quoteExactInput: async (_c, pool, req) => {
        const out = addressesEqual(req.tokenIn, ethereum.usdc)
          ? (req.amountIn * 33n * 10n ** 18n) / 100_000_000_000n
          : (req.amountIn * 100_000_000_000n) / (33n * 10n ** 18n);
        return {
          chainId: 1,
          blockNumber: req.blockNumber,
          blockTimestampSec: req.blockTimestampSec,
          quotedAtMs: req.nowMs ?? 1_730_000_000_000,
          routeId: req.routeId,
          legIndex: req.legIndex,
          dex: "uniswap-v3",
          poolAddress: pool.poolAddress,
          routerAddress: pool.routerAddress,
          tokenIn: req.tokenIn,
          tokenOut: req.tokenOut,
          amountIn: req.amountIn,
          amountOut: out,
          minAmountOut: (out * (10_000n - req.slippageBps)) / 10_000n,
          slippageBps: req.slippageBps,
          poolFeeIncludedInOutput: true,
          feeTierPpm: 500,
          feeBps: 5,
          gasEstimate: 140_000n
        };
      }
    };

    const v2Provider: DexQuoteProvider = {
      dexId: "uniswap-v2",
      verifyDeployment: async () => ({
        chainId: 1,
        blockNumber: 21_000_000n,
        dex: "uniswap-v2",
        factory: canonicalProtocols.uniswapV2.factory,
        router: canonicalProtocols.uniswapV2.router02,
        verifiedAtMs: 1_730_000_000_000
      }),
      discoverPools: async (_c, tokenA, tokenB, blockNumber): Promise<VerifiedPool[]> => {
        if (
          (addressesEqual(tokenA, ethereum.usdc) && addressesEqual(tokenB, canonicalProtocols.weth9)) ||
          (addressesEqual(tokenB, ethereum.usdc) && addressesEqual(tokenA, canonicalProtocols.weth9))
        ) {
          return [{
            dex: "uniswap-v2",
            poolAddress: V2_PAIR_ADDR,
            factory: canonicalProtocols.uniswapV2.factory,
            routerAddress: canonicalProtocols.uniswapV2.router02,
            token0: ethereum.usdc,
            token1: canonicalProtocols.weth9,
            feeBps: 30,
            rawLiquidityMetricKind: "v2-reserves",
            liquidityMetric0: 500_000_000_000n,
            liquidityMetric1: 166n * 10n ** 18n,
            effectiveReserve0: 500_000_000_000n,
            effectiveReserve1: 166n * 10n ** 18n,
            blockNumber
          }];
        }
        return [];
      },
      quoteExactInput: async (_c, pool, req) => {
        // Make V3->V2 profitable (101,000 USDC out for 100,000 USDC in) and V2->V3 unprofitable.
        const out = addressesEqual(req.tokenIn, canonicalProtocols.weth9)
          ? (req.amountIn * 101_000_000_000n) / (33n * 10n ** 18n)
          : (req.amountIn * 30n * 10n ** 18n) / 100_000_000_000n;
        return {
          chainId: 1,
          blockNumber: req.blockNumber,
          blockTimestampSec: req.blockTimestampSec,
          quotedAtMs: req.nowMs ?? 1_730_000_000_000,
          routeId: req.routeId,
          legIndex: req.legIndex,
          dex: "uniswap-v2",
          poolAddress: pool.poolAddress,
          routerAddress: pool.routerAddress,
          tokenIn: req.tokenIn,
          tokenOut: req.tokenOut,
          amountIn: req.amountIn,
          amountOut: out,
          minAmountOut: (out * (10_000n - req.slippageBps)) / 10_000n,
          slippageBps: req.slippageBps,
          poolFeeIncludedInOutput: true,
          feeBps: 30,
          gasEstimate: 110_000n
        };
      }
    };

    const report = await scanPinnedBlock(mockClientForScanner(), {
      borrowAsset: ethereum.usdc,
      borrowAmount: 100_000_000_000n,
      tokens,
      providers: [v3Provider, v2Provider],
      minProfit: 1_000_000n,
      nowMs: 1_730_000_000_000
    });

    expect(report.simulationOnly).toBe(true);
    expect(report.executionEnabled).toBe(false);
    expect(report.headBlockNumber).toBe(21_000_000n);
    expect(report.blockLag).toBe(0n);
    expect(report.ethPriceSource).toBe("chainlink");
    expect(report.ethPriceInQuoteWad).toBe(3_000n * 10n ** 18n);
    expect(report.evaluatedRoutes).toHaveLength(2);
    expect(report.acceptedCount).toBe(1);
    expect(report.rejectedCount).toBe(1);
    expect(report.evaluatedRoutes[0]!.gasEstimationSource).toBe("calibrated-route-model");
    expect(report.evaluatedRoutes[0]!.sizeEvaluations).toHaveLength(3);
    expect(report.evaluatedRoutes[0]!.legDiagnostics).toHaveLength(2);
  });

  it("evaluates route profitability across multiple trade sizes and flags size-induced price impact", async () => {
    const v3Provider: DexQuoteProvider = {
      dexId: "uniswap-v3",
      verifyDeployment: async () => ({
        chainId: 1,
        blockNumber: 21_000_000n,
        dex: "uniswap-v3",
        factory: canonicalProtocols.uniswapV3.factory,
        router: canonicalProtocols.uniswapV3.swapRouter02,
        quoter: canonicalProtocols.uniswapV3.quoterV2,
        verifiedAtMs: 1_730_000_000_000
      }),
      discoverPools: async (_c, tokenA, tokenB, blockNumber): Promise<VerifiedPool[]> => {
        if (
          (addressesEqual(tokenA, ethereum.usdc) && addressesEqual(tokenB, canonicalProtocols.weth9)) ||
          (addressesEqual(tokenB, ethereum.usdc) && addressesEqual(tokenA, canonicalProtocols.weth9))
        ) {
          return [{
            dex: "uniswap-v3",
            poolAddress: V3_USDC_WETH,
            factory: canonicalProtocols.uniswapV3.factory,
            routerAddress: canonicalProtocols.uniswapV3.swapRouter02,
            token0: ethereum.usdc,
            token1: canonicalProtocols.weth9,
            feeTierPpm: 500,
            feeBps: 5,
            rawLiquidityMetricKind: "v3-active-liquidity",
            liquidityMetric0: 1_000_000_000_000_000_000n,
            liquidityMetric1: 1_446_000_000_000_000_000_000_000n,
            effectiveReserve0: 5_000_000_000_000n,
            effectiveReserve1: 1_666n * 10n ** 18n,
            blockNumber
          }];
        }
        return [];
      },
      quoteExactInput: async (_c, pool, req) => {
        // Linear 3,000 USDC/WETH on leg 0
        const out = (req.amountIn * 10n ** 18n) / 3_000_000_000n;
        return {
          chainId: 1,
          blockNumber: req.blockNumber,
          blockTimestampSec: req.blockTimestampSec,
          quotedAtMs: req.nowMs ?? 1_730_000_000_000,
          routeId: req.routeId,
          legIndex: req.legIndex,
          dex: "uniswap-v3",
          poolAddress: pool.poolAddress,
          routerAddress: pool.routerAddress,
          tokenIn: req.tokenIn,
          tokenOut: req.tokenOut,
          amountIn: req.amountIn,
          amountOut: out,
          minAmountOut: (out * (10_000n - req.slippageBps)) / 10_000n,
          slippageBps: req.slippageBps,
          poolFeeIncludedInOutput: true,
          feeTierPpm: 500,
          feeBps: 5,
          gasEstimate: 140_000n
        };
      }
    };

    const shallowV2Provider: DexQuoteProvider = {
      dexId: "uniswap-v2",
      verifyDeployment: async () => ({
        chainId: 1,
        blockNumber: 21_000_000n,
        dex: "uniswap-v2",
        factory: canonicalProtocols.uniswapV2.factory,
        router: canonicalProtocols.uniswapV2.router02,
        verifiedAtMs: 1_730_000_000_000
      }),
      discoverPools: async (_c, tokenA, tokenB, blockNumber): Promise<VerifiedPool[]> => {
        if (
          (addressesEqual(tokenA, ethereum.usdc) && addressesEqual(tokenB, canonicalProtocols.weth9)) ||
          (addressesEqual(tokenB, ethereum.usdc) && addressesEqual(tokenA, canonicalProtocols.weth9))
        ) {
          return [{
            dex: "uniswap-v2",
            poolAddress: V2_PAIR_ADDR,
            factory: canonicalProtocols.uniswapV2.factory,
            routerAddress: canonicalProtocols.uniswapV2.router02,
            token0: ethereum.usdc,
            token1: canonicalProtocols.weth9,
            feeBps: 30,
            rawLiquidityMetricKind: "v2-reserves",
            liquidityMetric0: 100_000_000_000n,
            liquidityMetric1: 30n * 10n ** 18n,
            effectiveReserve0: 100_000_000_000n,
            effectiveReserve1: 30n * 10n ** 18n,
            blockNumber
          }];
        }
        return [];
      },
      quoteExactInput: async (_c, pool, req) => {
        // Constant-product curve on shallow V2 pool (30 WETH / 100,000 USDC = 3,333 USDC/WETH spot):
        // Small 1% probe (~0.33 WETH) captures +10% spread; full 100% (33.3 WETH) suffers heavy AMM price impact!
        let out: bigint;
        if (addressesEqual(req.tokenIn, canonicalProtocols.weth9)) {
          const reserveIn = 30n * 10n ** 18n;
          const reserveOut = 100_000_000_000n;
          out = (req.amountIn * reserveOut) / (reserveIn + req.amountIn);
        } else {
          out = (req.amountIn * 28n * 10n ** 18n) / 100_000_000_000n;
        }
        return {
          chainId: 1,
          blockNumber: req.blockNumber,
          blockTimestampSec: req.blockTimestampSec,
          quotedAtMs: req.nowMs ?? 1_730_000_000_000,
          routeId: req.routeId,
          legIndex: req.legIndex,
          dex: "uniswap-v2",
          poolAddress: pool.poolAddress,
          routerAddress: pool.routerAddress,
          tokenIn: req.tokenIn,
          tokenOut: req.tokenOut,
          amountIn: req.amountIn,
          amountOut: out,
          minAmountOut: (out * (10_000n - req.slippageBps)) / 10_000n,
          slippageBps: req.slippageBps,
          poolFeeIncludedInOutput: true,
          feeBps: 30,
          gasEstimate: 110_000n
        };
      }
    };

    const report = await scanPinnedBlock(mockClientForScanner(), {
      borrowAsset: ethereum.usdc,
      borrowAmount: 100_000_000_000n, // $100,000
      tokens,
      providers: [v3Provider, shallowV2Provider],
      slippageBps: 20n,
      minProfit: 0n,
      nowMs: 1_730_000_000_000
    });

    const v3ToV2 = report.evaluatedRoutes.find((r) => r.route.id.startsWith("cross:USDC->WETH(uniswap-v3"))!;
    expect(v3ToV2).toBeDefined();
    expect(v3ToV2.accepted).toBe(false);
    expect(v3ToV2.sizeEvaluations).toHaveLength(3);
    // 1% size ($1,000) is profitable (~$96), while 100% size ($100,000) loses money to price impact.
    expect(v3ToV2.sizeEvaluations![0]!.isProfitable).toBe(true);
    expect(v3ToV2.sizeEvaluations![2]!.isProfitable).toBe(false);
    expect(v3ToV2.diagnostics?.diagnosticCauses).toContain("size-deterioration");
    expect(v3ToV2.diagnostics?.sizeDeteriorationBps).toBeGreaterThan(4_000n);
  });

  it("classifies RPC quote errors as rpc-provider-error rather than insufficient-liquidity and ranks profitable quotes first", async () => {
    const rpcFailV3: DexQuoteProvider = {
      dexId: "uniswap-v3",
      verifyDeployment: async () => ({
        chainId: 1,
        blockNumber: 21_000_000n,
        dex: "uniswap-v3",
        factory: canonicalProtocols.uniswapV3.factory,
        router: canonicalProtocols.uniswapV3.swapRouter02,
        quoter: canonicalProtocols.uniswapV3.quoterV2,
        verifiedAtMs: 1_730_000_000_000
      }),
      discoverPools: async (_c, tokenA, tokenB, blockNumber): Promise<VerifiedPool[]> => {
        if (
          (addressesEqual(tokenA, ethereum.usdc) && addressesEqual(tokenB, canonicalProtocols.weth9)) ||
          (addressesEqual(tokenB, ethereum.usdc) && addressesEqual(tokenA, canonicalProtocols.weth9))
        ) {
          return [{
            dex: "uniswap-v3",
            poolAddress: V3_USDC_WETH,
            factory: canonicalProtocols.uniswapV3.factory,
            routerAddress: canonicalProtocols.uniswapV3.swapRouter02,
            token0: ethereum.usdc,
            token1: canonicalProtocols.weth9,
            feeTierPpm: 100,
            feeBps: 1,
            rawLiquidityMetricKind: "v3-active-liquidity",
            liquidityMetric0: 100n,
            liquidityMetric1: 1n,
            effectiveReserve0: 50_000_000_000n,
            effectiveReserve1: 16n * 10n ** 18n,
            blockNumber
          }];
        }
        return [];
      },
      quoteExactInput: async () => {
        throw new Error("HttpRequestError: 429 Too Many Requests");
      }
    };

    const report = await scanPinnedBlock(mockClientForScanner(), {
      borrowAsset: ethereum.usdc,
      borrowAmount: 100_000_000_000n,
      tokens,
      providers: [rpcFailV3],
      discoveryBounds: {
        requireDistinctDexForCrossDex: false,
        maxPoolsPerPair: 4,
        maxCrossDexRoutes: 4,
        maxTriangularRoutes: 0
      },
      nowMs: 1_730_000_000_000
    });
    expect(report.verifiedPools).toHaveLength(1);

    const v2Provider: DexQuoteProvider = {
      dexId: "uniswap-v2",
      verifyDeployment: async () => ({
        chainId: 1,
        blockNumber: 21_000_000n,
        dex: "uniswap-v2",
        factory: canonicalProtocols.uniswapV2.factory,
        router: canonicalProtocols.uniswapV2.router02,
        verifiedAtMs: 1_730_000_000_000
      }),
      discoverPools: async (_c, tokenA, tokenB, blockNumber): Promise<VerifiedPool[]> => {
        if (
          (addressesEqual(tokenA, ethereum.usdc) && addressesEqual(tokenB, canonicalProtocols.weth9)) ||
          (addressesEqual(tokenB, ethereum.usdc) && addressesEqual(tokenA, canonicalProtocols.weth9))
        ) {
          return [{
            dex: "uniswap-v2",
            poolAddress: V2_PAIR_ADDR,
            factory: canonicalProtocols.uniswapV2.factory,
            routerAddress: canonicalProtocols.uniswapV2.router02,
            token0: ethereum.usdc,
            token1: canonicalProtocols.weth9,
            feeBps: 30,
            rawLiquidityMetricKind: "v2-reserves",
            liquidityMetric0: 500_000_000_000n,
            liquidityMetric1: 166n * 10n ** 18n,
            effectiveReserve0: 500_000_000_000n,
            effectiveReserve1: 166n * 10n ** 18n,
            blockNumber
          }];
        }
        return [];
      },
      quoteExactInput: async (_c, pool, req) => ({
        chainId: 1,
        blockNumber: req.blockNumber,
        blockTimestampSec: req.blockTimestampSec,
        quotedAtMs: req.nowMs ?? 1_730_000_000_000,
        routeId: req.routeId,
        legIndex: req.legIndex,
        dex: "uniswap-v2",
        poolAddress: pool.poolAddress,
        routerAddress: pool.routerAddress,
        tokenIn: req.tokenIn,
        tokenOut: req.tokenOut,
        amountIn: req.amountIn,
        amountOut: req.amountIn,
        minAmountOut: req.amountIn,
        slippageBps: req.slippageBps,
        poolFeeIncludedInOutput: true,
        feeBps: 30,
        gasEstimate: 110_000n
      })
    };

    const crossReport = await scanPinnedBlock(mockClientForScanner(), {
      borrowAsset: ethereum.usdc,
      borrowAmount: 100_000_000_000n,
      tokens,
      providers: [rpcFailV3, v2Provider],
      nowMs: 1_730_000_000_000
    });
    expect(crossReport.technicalFailureCount).toBe(2);
    expect(crossReport.marketRejectedCount).toBe(0);
    for (const r of crossReport.evaluatedRoutes) {
      expect(r.diagnostics?.outcomeKind).toBe("technical-failure");
      expect(r.diagnostics?.diagnosticCauses).toEqual(["rpc-provider-error"]);
      expect(r.diagnostics?.diagnosticCauses).not.toContain("insufficient-liquidity");
    }
  });

  it("ranks routes using actual executable quotes so lower-liquidity fee tiers can win on better quotes", async () => {
    const multiTierV3: DexQuoteProvider = {
      dexId: "uniswap-v3",
      verifyDeployment: async () => ({
        chainId: 1,
        blockNumber: 21_000_000n,
        dex: "uniswap-v3",
        factory: canonicalProtocols.uniswapV3.factory,
        router: canonicalProtocols.uniswapV3.swapRouter02,
        quoter: canonicalProtocols.uniswapV3.quoterV2,
        verifiedAtMs: 1_730_000_000_000
      }),
      discoverPools: async (_c, tokenA, tokenB, blockNumber): Promise<VerifiedPool[]> => {
        if (
          (addressesEqual(tokenA, ethereum.usdc) && addressesEqual(tokenB, canonicalProtocols.weth9)) ||
          (addressesEqual(tokenB, ethereum.usdc) && addressesEqual(tokenA, canonicalProtocols.weth9))
        ) {
          return [
            {
              dex: "uniswap-v3",
              poolAddress: "0xE0554a476A092703abdB3Ef35c80e0D76d32939F",
              factory: canonicalProtocols.uniswapV3.factory,
              routerAddress: canonicalProtocols.uniswapV3.swapRouter02,
              token0: ethereum.usdc,
              token1: canonicalProtocols.weth9,
              feeTierPpm: 100,
              feeBps: 1,
              rawLiquidityMetricKind: "v3-active-liquidity",
              liquidityMetric0: 100n,
              liquidityMetric1: 1n,
              effectiveReserve0: 50_000_000_000n, // smaller approximate reserve
              effectiveReserve1: 16n * 10n ** 18n,
              blockNumber
            },
            {
              dex: "uniswap-v3",
              poolAddress: V3_USDC_WETH,
              factory: canonicalProtocols.uniswapV3.factory,
              routerAddress: canonicalProtocols.uniswapV3.swapRouter02,
              token0: ethereum.usdc,
              token1: canonicalProtocols.weth9,
              feeTierPpm: 500,
              feeBps: 5,
              rawLiquidityMetricKind: "v3-active-liquidity",
              liquidityMetric0: 1_000_000n,
              liquidityMetric1: 1n,
              effectiveReserve0: 5_000_000_000_000n, // larger approximate reserve
              effectiveReserve1: 1_666n * 10n ** 18n,
              blockNumber
            }
          ];
        }
        return [];
      },
      quoteExactInput: async (_c, pool, req) => {
        // Give feeTier 100 a better quote (34 WETH) than feeTier 500 (33 WETH)
        const rateWethPer100k = pool.feeTierPpm === 100 ? 34n * 10n ** 18n : 33n * 10n ** 18n;
        const out = addressesEqual(req.tokenIn, ethereum.usdc)
          ? (req.amountIn * rateWethPer100k) / 100_000_000_000n
          : (req.amountIn * 99_000_000_000n) / (33n * 10n ** 18n);
        return {
          chainId: 1,
          blockNumber: req.blockNumber,
          blockTimestampSec: req.blockTimestampSec,
          quotedAtMs: req.nowMs ?? 1_730_000_000_000,
          routeId: req.routeId,
          legIndex: req.legIndex,
          dex: "uniswap-v3",
          poolAddress: pool.poolAddress,
          routerAddress: pool.routerAddress,
          tokenIn: req.tokenIn,
          tokenOut: req.tokenOut,
          amountIn: req.amountIn,
          amountOut: out,
          minAmountOut: (out * (10_000n - req.slippageBps)) / 10_000n,
          slippageBps: req.slippageBps,
          poolFeeIncludedInOutput: true,
          feeTierPpm: pool.feeTierPpm!,
          feeBps: pool.feeBps,
          gasEstimate: 140_000n
        };
      }
    };

    const v2Provider: DexQuoteProvider = {
      dexId: "uniswap-v2",
      verifyDeployment: async () => ({
        chainId: 1,
        blockNumber: 21_000_000n,
        dex: "uniswap-v2",
        factory: canonicalProtocols.uniswapV2.factory,
        router: canonicalProtocols.uniswapV2.router02,
        verifiedAtMs: 1_730_000_000_000
      }),
      discoverPools: async (_c, tokenA, tokenB, blockNumber): Promise<VerifiedPool[]> => {
        if (
          (addressesEqual(tokenA, ethereum.usdc) && addressesEqual(tokenB, canonicalProtocols.weth9)) ||
          (addressesEqual(tokenB, ethereum.usdc) && addressesEqual(tokenA, canonicalProtocols.weth9))
        ) {
          return [{
            dex: "uniswap-v2",
            poolAddress: V2_PAIR_ADDR,
            factory: canonicalProtocols.uniswapV2.factory,
            routerAddress: canonicalProtocols.uniswapV2.router02,
            token0: ethereum.usdc,
            token1: canonicalProtocols.weth9,
            feeBps: 30,
            rawLiquidityMetricKind: "v2-reserves",
            liquidityMetric0: 500_000_000_000n,
            liquidityMetric1: 166n * 10n ** 18n,
            effectiveReserve0: 500_000_000_000n,
            effectiveReserve1: 166n * 10n ** 18n,
            blockNumber
          }];
        }
        return [];
      },
      quoteExactInput: async (_c, pool, req) => {
        const out = addressesEqual(req.tokenIn, canonicalProtocols.weth9)
          ? (req.amountIn * 101_000_000_000n) / (33n * 10n ** 18n)
          : (req.amountIn * 30n * 10n ** 18n) / 100_000_000_000n;
        return {
          chainId: 1,
          blockNumber: req.blockNumber,
          blockTimestampSec: req.blockTimestampSec,
          quotedAtMs: req.nowMs ?? 1_730_000_000_000,
          routeId: req.routeId,
          legIndex: req.legIndex,
          dex: "uniswap-v2",
          poolAddress: pool.poolAddress,
          routerAddress: pool.routerAddress,
          tokenIn: req.tokenIn,
          tokenOut: req.tokenOut,
          amountIn: req.amountIn,
          amountOut: out,
          minAmountOut: (out * (10_000n - req.slippageBps)) / 10_000n,
          slippageBps: req.slippageBps,
          poolFeeIncludedInOutput: true,
          feeBps: 30,
          gasEstimate: 110_000n
        };
      }
    };

    const report = await scanPinnedBlock(mockClientForScanner(), {
      borrowAsset: ethereum.usdc,
      borrowAmount: 100_000_000_000n,
      tokens,
      providers: [multiTierV3, v2Provider],
      minProfit: 1_000_000n,
      nowMs: 1_730_000_000_000
    });

    // Ranked by actual executable net profit descending: V3:100->V2 beats V3:500->V2 despite lower reserve approximation.
    expect(report.evaluatedRoutes[0]!.route.id).toContain("uniswap-v3:100");
    expect(report.evaluatedRoutes[0]!.accepted).toBe(true);
    expect(report.evaluatedRoutes[0]!.profitability!.netProfit).toBeGreaterThan(
      report.evaluatedRoutes[1]!.profitability!.netProfit
    );
  });

  it("rejects routes when the live chain head advances past maxBlockLag after pinning", async () => {
    let headCallCount = 0;
    const advancingClient = mockClientForScanner();
    advancingClient.getBlockNumber = async () => {
      headCallCount++;
      // First read pins block 21_000_000; subsequent head check observes block 21_000_005.
      return headCallCount === 1 ? 21_000_000n : 21_000_005n;
    };

    const provider: DexQuoteProvider = {
      dexId: "uniswap-v3",
      verifyDeployment: async () => ({
        chainId: 1,
        blockNumber: 21_000_000n,
        dex: "uniswap-v3",
        factory: canonicalProtocols.uniswapV3.factory,
        router: canonicalProtocols.uniswapV3.swapRouter02,
        quoter: canonicalProtocols.uniswapV3.quoterV2,
        verifiedAtMs: 1_730_000_000_000
      }),
      discoverPools: async (_c, tokenA, tokenB, blockNumber): Promise<VerifiedPool[]> => {
        if (
          (addressesEqual(tokenA, ethereum.usdc) && addressesEqual(tokenB, canonicalProtocols.weth9)) ||
          (addressesEqual(tokenB, ethereum.usdc) && addressesEqual(tokenA, canonicalProtocols.weth9))
        ) {
          return [
            {
              dex: "uniswap-v3",
              poolAddress: V3_USDC_WETH,
              factory: canonicalProtocols.uniswapV3.factory,
              routerAddress: canonicalProtocols.uniswapV3.swapRouter02,
              token0: ethereum.usdc,
              token1: canonicalProtocols.weth9,
              feeTierPpm: 500,
              feeBps: 5,
              liquidityMetric0: 1_000_000n,
              liquidityMetric1: 0n,
              blockNumber
            },
            {
              dex: "uniswap-v3",
              poolAddress: "0x8ad599c3A0ff1De082011EFDDc58f1908eb6e6D8",
              factory: canonicalProtocols.uniswapV3.factory,
              routerAddress: canonicalProtocols.uniswapV3.swapRouter02,
              token0: ethereum.usdc,
              token1: canonicalProtocols.weth9,
              feeTierPpm: 3000,
              feeBps: 30,
              liquidityMetric0: 900_000n,
              liquidityMetric1: 0n,
              blockNumber
            }
          ];
        }
        return [];
      },
      quoteExactInput: async (_c, pool, req) => {
        const out =
          req.routeId === "eth-price-oracle-quote"
            ? 3_000_000_000n
            : addressesEqual(req.tokenIn, ethereum.usdc)
              ? 33n * 10n ** 18n
              : 101_000_000_000n;
        return {
          chainId: 1,
          blockNumber: req.blockNumber,
          blockTimestampSec: req.blockTimestampSec,
          quotedAtMs: req.nowMs ?? 1_730_000_000_000,
          routeId: req.routeId,
          legIndex: req.legIndex,
          dex: "uniswap-v3",
          poolAddress: pool.poolAddress,
          routerAddress: pool.routerAddress,
          tokenIn: req.tokenIn,
          tokenOut: req.tokenOut,
          amountIn: req.amountIn,
          amountOut: out,
          minAmountOut: (out * (10_000n - req.slippageBps)) / 10_000n,
          slippageBps: req.slippageBps,
          poolFeeIncludedInOutput: true,
          feeTierPpm: 500,
          feeBps: 5,
          gasEstimate: 140_000n
        };
      }
    };

    const report = await scanPinnedBlock(advancingClient, {
      borrowAsset: ethereum.usdc,
      borrowAmount: 100_000_000_000n,
      tokens,
      providers: [provider],
      discoveryBounds: {
        requireDistinctDexForCrossDex: false,
        maxPoolsPerPair: 2,
        maxCrossDexRoutes: 2,
        maxTriangularRoutes: 0
      },
      maxBlockLag: 2n,
      minProfit: 1_000_000n,
      nowMs: 1_730_000_000_000
    });

    expect(report.blockNumber).toBe(21_000_000n);
    expect(report.headBlockNumber).toBe(21_000_005n);
    expect(report.blockLag).toBe(5n);
    expect(report.evaluatedRoutes.length).toBeGreaterThan(0);
    expect(report.acceptedCount).toBe(0);
    expect(report.evaluatedRoutes[0]!.rejectionReasons).toContain("quote block is stale");
  });

  it("validates Aave reserve liquidity independently per trade size and distinguishes Aave vs market failure", async () => {
    // Available Aave USDC liquidity = 50,000 USDC; requested full target = 100,000 USDC.
    const constrainedAaveClient = mockClientForScanner(50_000_000_000n);

    const v3Provider: DexQuoteProvider = {
      dexId: "uniswap-v3",
      verifyDeployment: async () => ({
        chainId: 1,
        blockNumber: 21_000_000n,
        dex: "uniswap-v3",
        factory: canonicalProtocols.uniswapV3.factory,
        router: canonicalProtocols.uniswapV3.swapRouter02,
        quoter: canonicalProtocols.uniswapV3.quoterV2,
        verifiedAtMs: 1_730_000_000_000
      }),
      discoverPools: async (_c, tokenA, tokenB, blockNumber): Promise<VerifiedPool[]> => {
        if (
          (addressesEqual(tokenA, ethereum.usdc) && addressesEqual(tokenB, canonicalProtocols.weth9)) ||
          (addressesEqual(tokenB, ethereum.usdc) && addressesEqual(tokenA, canonicalProtocols.weth9))
        ) {
          return [{
            dex: "uniswap-v3",
            poolAddress: V3_USDC_WETH,
            factory: canonicalProtocols.uniswapV3.factory,
            routerAddress: canonicalProtocols.uniswapV3.swapRouter02,
            token0: ethereum.usdc,
            token1: canonicalProtocols.weth9,
            feeTierPpm: 500,
            feeBps: 5,
            rawLiquidityMetricKind: "v3-active-liquidity",
            liquidityMetric0: 1_000_000n,
            liquidityMetric1: 1n,
            v3ActiveRangeToken0Capacity: 100n, // deliberately tiny approx depth to verify V3 fee tiers are not discarded
            v3ActiveRangeToken1Capacity: 100n,
            isDepthApproximation: true,
            blockNumber
          }];
        }
        return [];
      },
      quoteExactInput: async (_c, pool, req) => {
        const out = (req.amountIn * 33n * 10n ** 18n) / 100_000_000_000n;
        return {
          chainId: 1,
          blockNumber: req.blockNumber,
          blockTimestampSec: req.blockTimestampSec,
          quotedAtMs: req.nowMs ?? 1_730_000_000_000,
          routeId: req.routeId,
          legIndex: req.legIndex,
          dex: "uniswap-v3",
          poolAddress: pool.poolAddress,
          routerAddress: pool.routerAddress,
          tokenIn: req.tokenIn,
          tokenOut: req.tokenOut,
          amountIn: req.amountIn,
          amountOut: out,
          minAmountOut: (out * (10_000n - req.slippageBps)) / 10_000n,
          slippageBps: req.slippageBps,
          poolFeeIncludedInOutput: true,
          feeTierPpm: 500,
          feeBps: 5,
          gasEstimate: 140_000n
        };
      }
    };

    const v2Provider: DexQuoteProvider = {
      dexId: "uniswap-v2",
      verifyDeployment: async () => ({
        chainId: 1,
        blockNumber: 21_000_000n,
        dex: "uniswap-v2",
        factory: canonicalProtocols.uniswapV2.factory,
        router: canonicalProtocols.uniswapV2.router02,
        verifiedAtMs: 1_730_000_000_000
      }),
      discoverPools: async (_c, tokenA, tokenB, blockNumber): Promise<VerifiedPool[]> => {
        if (
          (addressesEqual(tokenA, ethereum.usdc) && addressesEqual(tokenB, canonicalProtocols.weth9)) ||
          (addressesEqual(tokenB, ethereum.usdc) && addressesEqual(tokenA, canonicalProtocols.weth9))
        ) {
          return [{
            dex: "uniswap-v2",
            poolAddress: V2_PAIR_ADDR,
            factory: canonicalProtocols.uniswapV2.factory,
            routerAddress: canonicalProtocols.uniswapV2.router02,
            token0: ethereum.usdc,
            token1: canonicalProtocols.weth9,
            feeBps: 30,
            rawLiquidityMetricKind: "v2-reserves",
            liquidityMetric0: 500_000_000_000n,
            liquidityMetric1: 166n * 10n ** 18n,
            effectiveReserve0: 500_000_000_000n,
            effectiveReserve1: 166n * 10n ** 18n,
            isDepthApproximation: false,
            blockNumber
          }];
        }
        return [];
      },
      quoteExactInput: async (_c, pool, req) => {
        // V2 exit leg makes 1% and 100% profitable (+1% gross) if it's WETH->USDC, except at 10% (3.3 WETH) make it lose money
        // so we verify independent marketProfitable vs aaveLiquidityAvailable across all 3 sizes!
        let out: bigint;
        if (addressesEqual(req.tokenIn, canonicalProtocols.weth9)) {
          const isTenPctSize = req.amountIn === 3_300_000_000_000_000_000n;
          out = isTenPctSize
            ? (req.amountIn * 95_000_000_000n) / (33n * 10n ** 18n) // unprofitable at 10%
            : (req.amountIn * 101_000_000_000n) / (33n * 10n ** 18n); // profitable at 1% & 100%
        } else {
          out = (req.amountIn * 30n * 10n ** 18n) / 100_000_000_000n;
        }
        return {
          chainId: 1,
          blockNumber: req.blockNumber,
          blockTimestampSec: req.blockTimestampSec,
          quotedAtMs: req.nowMs ?? 1_730_000_000_000,
          routeId: req.routeId,
          legIndex: req.legIndex,
          dex: "uniswap-v2",
          poolAddress: pool.poolAddress,
          routerAddress: pool.routerAddress,
          tokenIn: req.tokenIn,
          tokenOut: req.tokenOut,
          amountIn: req.amountIn,
          amountOut: out,
          minAmountOut: (out * (10_000n - req.slippageBps)) / 10_000n,
          slippageBps: req.slippageBps,
          poolFeeIncludedInOutput: true,
          feeBps: 30,
          gasEstimate: 110_000n
        };
      }
    };

    const report = await scanPinnedBlock(constrainedAaveClient, {
      borrowAsset: ethereum.usdc,
      borrowAmount: 100_000_000_000n,
      tokens,
      providers: [v3Provider, v2Provider],
      // Even with minPoolDepthUsdWad at $10k, V3 pool with tiny approx band depth is NOT discarded!
      minPoolDepthUsdWad: 10_000n * 10n ** 18n,
      maxFeePerGasWei: 1_000_000_000n,
      minProfit: 0n,
      nowMs: 1_730_000_000_000
    });

    expect(report.verifiedPools).toHaveLength(2);
    expect(report.acceptedCount).toBe(0);

    const v3ToV2 = report.evaluatedRoutes.find((r) => r.route.id.startsWith("cross:USDC->WETH(uniswap-v3"))!;
    expect(v3ToV2).toBeDefined();
    expect(v3ToV2.accepted).toBe(false);
    expect(v3ToV2.diagnostics?.diagnosticCauses).toContain("aave-insufficient-liquidity");
    expect(v3ToV2.diagnostics?.diagnosticCauses).not.toContain("bad-market-spread");

    const size1 = v3ToV2.sizeEvaluations![0]!;
    const size10 = v3ToV2.sizeEvaluations![1]!;
    const size100 = v3ToV2.sizeEvaluations![2]!;

    // 1% (1,000 USDC <= 50,000 USDC): Aave available & market profitable -> valid!
    expect(size1.sizeLabel).toBe("1%");
    expect(size1.aaveLiquidityAvailable).toBe(true);
    expect(size1.marketProfitable).toBe(true);
    expect(size1.isProfitable).toBe(true);
    expect(size1.rejectionReasons).toEqual([]);

    // 10% (10,000 USDC <= 50,000 USDC): Aave available, rejected purely by market profitability!
    expect(size10.sizeLabel).toBe("10%");
    expect(size10.aaveLiquidityAvailable).toBe(true);
    expect(size10.marketProfitable).toBe(false);
    expect(size10.isProfitable).toBe(false);
    expect(size10.rejectionReasons).not.toContain("Insufficient Aave reserve liquidity");

    // 100% (100,000 USDC > 50,000 USDC): Market profitable, blocked specifically by Aave reserve liquidity!
    expect(size100.sizeLabel).toBe("100%");
    expect(size100.aaveLiquidityAvailable).toBe(false);
    expect(size100.marketProfitable).toBe(true);
    expect(size100.isProfitable).toBe(false);
    expect(size100.rejectionReasons).toEqual(["Insufficient Aave reserve liquidity"]);

    // Full V2->V3 route has negative market spread AND insufficient Aave liquidity: still never mislabels Aave insufficiency as bad-market-spread.
    const v2ToV3 = report.evaluatedRoutes.find((r) => r.route.id.startsWith("cross:USDC->WETH(uniswap-v2"))!;
    expect(v2ToV3.diagnostics?.diagnosticCauses).toContain("aave-insufficient-liquidity");
    expect(v2ToV3.diagnostics?.diagnosticCauses).not.toContain("bad-market-spread");
  });

  it("distinguishes generic quote contract reverts (technical failure) from pool SPL liquidity exhaustion", async () => {
    const revertV3: DexQuoteProvider = {
      dexId: "uniswap-v3",
      verifyDeployment: async () => ({
        chainId: 1,
        blockNumber: 21_000_000n,
        dex: "uniswap-v3",
        factory: canonicalProtocols.uniswapV3.factory,
        router: canonicalProtocols.uniswapV3.swapRouter02,
        quoter: canonicalProtocols.uniswapV3.quoterV2,
        verifiedAtMs: 1_730_000_000_000
      }),
      discoverPools: async (_c, tokenA, tokenB, blockNumber): Promise<VerifiedPool[]> => {
        if (
          (addressesEqual(tokenA, ethereum.usdc) && addressesEqual(tokenB, canonicalProtocols.weth9)) ||
          (addressesEqual(tokenB, ethereum.usdc) && addressesEqual(tokenA, canonicalProtocols.weth9))
        ) {
          return [
            {
              dex: "uniswap-v3",
              poolAddress: V3_USDC_WETH,
              factory: canonicalProtocols.uniswapV3.factory,
              routerAddress: canonicalProtocols.uniswapV3.swapRouter02,
              token0: ethereum.usdc,
              token1: canonicalProtocols.weth9,
              feeTierPpm: 500,
              feeBps: 5,
              blockNumber,
              liquidityMetric0: 1_000n,
              liquidityMetric1: 1n
            },
            {
              dex: "uniswap-v3",
              poolAddress: "0xE0554a476A092703abdB3Ef35c80e0D76d32939F",
              factory: canonicalProtocols.uniswapV3.factory,
              routerAddress: canonicalProtocols.uniswapV3.swapRouter02,
              token0: ethereum.usdc,
              token1: canonicalProtocols.weth9,
              feeTierPpm: 100,
              feeBps: 1,
              blockNumber,
              liquidityMetric0: 1_000n,
              liquidityMetric1: 1n
            }
          ];
        }
        return [];
      },
      quoteExactInput: async (_c, pool) => {
        if (pool.feeTierPpm === 500) {
          throw new Error("ContractFunctionRevertedError: execution reverted with reason STF");
        }
        throw new Error("ExecutionRevertedError: SPL");
      }
    };

    const report = await scanPinnedBlock(mockClientForScanner(), {
      borrowAsset: ethereum.usdc,
      borrowAmount: 100_000_000_000n,
      tokens,
      providers: [revertV3],
      discoveryBounds: {
        requireDistinctDexForCrossDex: false,
        maxPoolsPerPair: 4,
        maxCrossDexRoutes: 4,
        maxTriangularRoutes: 0
      },
      nowMs: 1_730_000_000_000
    });

    const revertRoutes = report.evaluatedRoutes.filter((r) =>
      r.diagnostics?.diagnosticCauses.includes("quote-contract-revert")
    );
    const splRoutes = report.evaluatedRoutes.filter((r) =>
      r.diagnostics?.diagnosticCauses.includes("insufficient-liquidity")
    );
    expect(revertRoutes.length).toBeGreaterThan(0);
    expect(splRoutes.length).toBeGreaterThan(0);
    for (const rr of revertRoutes) {
      expect(rr.diagnostics?.outcomeKind).toBe("technical-failure");
      expect(rr.diagnostics?.diagnosticCauses).not.toContain("insufficient-liquidity");
    }
    for (const sr of splRoutes) {
      expect(sr.diagnostics?.outcomeKind).toBe("market-rejection");
      expect(sr.diagnostics?.diagnosticCauses).not.toContain("quote-contract-revert");
    }
  });
});

const V2_PAIR_ADDR = V2_USDC_WETH;
