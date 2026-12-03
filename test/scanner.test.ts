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

function mockClientForScanner(): PublicClient {
  return {
    getChainId: async () => 1,
    getBlockNumber: async () => 21_000_000n,
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({
      number: blockNumber,
      timestamp: 1_730_000_000n
    }),
    getGasPrice: async () => 10_000_000_000n,
    getCode: async () => "0x60806040",
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === "getPool") return canonicalProtocols.aaveV3.pool;
      if (functionName === "FLASHLOAN_PREMIUM_TOTAL") return 5n;
      if (functionName === "getReserveData") {
        return {
          configuration: { data: (1n << 56n) | (1n << 63n) },
          aTokenAddress: ATOKEN
        };
      }
      if (functionName === "UNDERLYING_ASSET_ADDRESS") return ethereum.usdc;
      if (functionName === "balanceOf") return 50_000_000_000_000n;
      throw new Error(`Unexpected readContract: ${functionName}`);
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
        const out =
          req.routeId === "eth-price-oracle-quote"
            ? 3_000_000_000n
            : addressesEqual(req.tokenIn, ethereum.usdc)
              ? 33n * 10n ** 18n
              : 100_000_000_000n;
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
            liquidityMetric0: 500_000n,
            liquidityMetric1: 100n,
            blockNumber
          }];
        }
        return [];
      },
      quoteExactInput: async (_c, pool, req) => {
        // Make V3->V2 profitable (101,000 USDC out for 100,000 USDC in) and V2->V3 unprofitable.
        const out = addressesEqual(req.tokenIn, canonicalProtocols.weth9)
          ? 101_000_000_000n
          : 30n * 10n ** 18n;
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
    expect(report.ethPriceInQuoteWad).toBe(3_000n * 10n ** 18n);
    expect(report.evaluatedRoutes).toHaveLength(2);
    expect(report.acceptedCount).toBe(1);
    expect(report.rejectedCount).toBe(1);
    expect(report.evaluatedRoutes[0]!.gasEstimationSource).toBe("calibrated-route-model");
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
});

const V2_PAIR_ADDR = V2_USDC_WETH;
