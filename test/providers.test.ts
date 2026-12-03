import type { Address, PublicClient } from "viem";
import { describe, expect, it } from "vitest";
import { ethereum } from "../src/config/ethereum.js";
import { canonicalProtocols } from "../src/config/protocols.js";
import { uniswapV2Provider } from "../src/providers/uniswap-v2.js";
import {
  computeV3ActiveRangeMetrics,
  extractInitializedTicksFromWord,
  getSqrtRatioAtTick,
  tickToBitmapPosition,
  uniswapV3Provider
} from "../src/providers/uniswap-v3.js";
import { ZERO_ADDRESS } from "../src/providers/verify.js";

const V3_POOLS_BY_FEE: Record<number, Address> = {
  100: "0xE0554a476A092703abdB3Ef35c80e0D76d32939F",
  500: "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640",
  3000: "0x8ad599c3A0ff1De082011EFDDc58f1908eb6e6D8",
  10000: "0x7BeA39867e4169DBe237d55C8242a8f2fcDcc387"
};
const TICK_SPACINGS: Record<number, number> = { 100: 1, 500: 10, 3000: 60, 10000: 200 };
const V2_PAIR: Address = "0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc";
const DEFAULT_V3_TICK = -196_005;

function findFeeForPool(address: Address): number | undefined {
  const entry = Object.entries(V3_POOLS_BY_FEE).find(
    ([, pool]) => pool.toLowerCase() === address.toLowerCase()
  );
  return entry ? Number(entry[0]) : undefined;
}

function buildMockBitmapState(
  tickSpacing: number,
  currentTick: number,
  liquidity: bigint
): {
  words: Map<number, bigint>;
  tickInfos: Map<number, bigint>;
} {
  const { compressed } = tickToBitmapPosition(currentTick, tickSpacing);
  // Put initialized ticks two and five tickSpacings away on each side, so actual initialized
  // boundaries differ cleanly from single tickSpacing grid boundaries.
  const specs: Array<{ compressedTick: number; liquidityNet: bigint }> = [
    { compressedTick: compressed - 4, liquidityNet: liquidity / 2n },
    { compressedTick: compressed - 1, liquidityNet: liquidity / 2n },
    { compressedTick: compressed + 2, liquidityNet: -(liquidity / 2n) },
    { compressedTick: compressed + 5, liquidityNet: -(liquidity / 2n) }
  ];

  const words = new Map<number, bigint>();
  const tickInfos = new Map<number, bigint>();

  for (const s of specs) {
    const wordPos = s.compressedTick >> 8;
    const bitPos = s.compressedTick & 0xff;
    words.set(wordPos, (words.get(wordPos) ?? 0n) | (1n << BigInt(bitPos)));
    tickInfos.set(s.compressedTick * tickSpacing, s.liquidityNet);
  }

  return { words, tickInfos };
}

function createMockDexClient(overrides: Partial<{
  v3QuoterFactory: Address;
  v2RouterFactory: Address;
  v3Liquidity: bigint;
  v3PoolsActive: readonly number[];
  v3EmptyBitmap: boolean;
  v3QuoteOut: bigint;
  v3TicksCrossed: number;
  v2QuoteOut: bigint;
}> = {}): PublicClient {
  const activeFees = overrides.v3PoolsActive ?? [500];
  const baseLiquidity = overrides.v3Liquidity ?? 1_000_000_000_000_000_000n;

  return {
    getChainId: async () => 1,
    getCode: async () => "0x60806040",
    readContract: async ({
      address,
      functionName,
      args
    }: {
      address: Address;
      functionName: string;
      args?: readonly unknown[];
    }) => {
      if (address.toLowerCase() === canonicalProtocols.uniswapV3.quoterV2.toLowerCase()) {
        if (functionName === "factory") return overrides.v3QuoterFactory ?? canonicalProtocols.uniswapV3.factory;
        if (functionName === "WETH9") return canonicalProtocols.weth9;
      }
      if (address.toLowerCase() === canonicalProtocols.uniswapV3.swapRouter02.toLowerCase()) {
        if (functionName === "factory") return canonicalProtocols.uniswapV3.factory;
        if (functionName === "WETH9") return canonicalProtocols.weth9;
      }
      if (address.toLowerCase() === canonicalProtocols.uniswapV3.factory.toLowerCase() && functionName === "getPool") {
        const fee = Number(args?.[2]);
        return activeFees.includes(fee) ? V3_POOLS_BY_FEE[fee]! : ZERO_ADDRESS;
      }
      const v3Fee = findFeeForPool(address);
      if (v3Fee !== undefined) {
        const tickSpacing = TICK_SPACINGS[v3Fee]!;
        if (functionName === "factory") return canonicalProtocols.uniswapV3.factory;
        if (functionName === "token0") return ethereum.usdc;
        if (functionName === "token1") return canonicalProtocols.weth9;
        if (functionName === "fee") return v3Fee;
        if (functionName === "tickSpacing") return tickSpacing;
        if (functionName === "liquidity") return baseLiquidity;
        if (functionName === "slot0") {
          const midSqrt = (getSqrtRatioAtTick(DEFAULT_V3_TICK) + getSqrtRatioAtTick(DEFAULT_V3_TICK + 1)) / 2n;
          return [midSqrt, DEFAULT_V3_TICK, 0, 1, 1, 0, true];
        }
        if (functionName === "tickBitmap") {
          if (overrides.v3EmptyBitmap) return 0n;
          const wordPos = Number(args?.[0]);
          const state = buildMockBitmapState(tickSpacing, DEFAULT_V3_TICK, baseLiquidity);
          return state.words.get(wordPos) ?? 0n;
        }
        if (functionName === "ticks") {
          const tickIdx = Number(args?.[0]);
          const state = buildMockBitmapState(tickSpacing, DEFAULT_V3_TICK, baseLiquidity);
          const liquidityNet = state.tickInfos.get(tickIdx) ?? 0n;
          const initialized = !overrides.v3EmptyBitmap && state.tickInfos.has(tickIdx);
          const liquidityGross = liquidityNet < 0n ? -liquidityNet : liquidityNet;
          return [liquidityGross, liquidityNet, 0n, 0n, 0n, 0n, 0, initialized];
        }
      }

      if (address.toLowerCase() === canonicalProtocols.uniswapV2.router02.toLowerCase()) {
        if (functionName === "factory") return overrides.v2RouterFactory ?? canonicalProtocols.uniswapV2.factory;
        if (functionName === "WETH") return canonicalProtocols.weth9;
        if (functionName === "getAmountsOut") {
          const amountIn = args?.[0] as bigint;
          return [amountIn, overrides.v2QuoteOut ?? 99_900_000n];
        }
      }
      if (address.toLowerCase() === canonicalProtocols.uniswapV2.factory.toLowerCase() && functionName === "getPair") {
        return V2_PAIR;
      }
      if (address.toLowerCase() === V2_PAIR.toLowerCase()) {
        if (functionName === "factory") return canonicalProtocols.uniswapV2.factory;
        if (functionName === "token0") return ethereum.usdc;
        if (functionName === "token1") return canonicalProtocols.weth9;
        if (functionName === "getReserves") return [10_000_000_000_000n, 3_000n * 10n ** 18n, 1_730_000_000];
      }
      throw new Error(`Unexpected readContract ${address} ${functionName}`);
    },
    simulateContract: async () => ({
      result: [overrides.v3QuoteOut ?? 30n * 10n ** 18n, 1_445_000_000_000_000_000_000_000n, overrides.v3TicksCrossed ?? 2, 142_000n]
    })
  } as unknown as PublicClient;
}

describe("DEX adapters (Uniswap V3 & V2)", () => {
  it("verifies canonical Uniswap V3 and V2 deployments and rejects mismatches", async () => {
    const client = createMockDexClient();
    const v3Dep = await uniswapV3Provider.verifyDeployment(client, 21_000_000n);
    const v2Dep = await uniswapV2Provider.verifyDeployment(client, 21_000_000n);
    expect(v3Dep.router).toBe(canonicalProtocols.uniswapV3.swapRouter02);
    expect(v2Dep.router).toBe(canonicalProtocols.uniswapV2.router02);

    await expect(
      uniswapV3Provider.verifyDeployment(
        createMockDexClient({ v3QuoterFactory: "0x000000000000000000000000000000000000dead" }),
        21_000_000n
      )
    ).rejects.toThrow("QuoterV2 factory mismatch");

    await expect(
      uniswapV2Provider.verifyDeployment(
        createMockDexClient({ v2RouterFactory: "0x000000000000000000000000000000000000dead" }),
        21_000_000n
      )
    ).rejects.toThrow("UniswapV2Router02 factory mismatch");
  });

  it("discovers all four V3 fee tiers, inspects tickBitmap + liquidityNet, and records QuoterV2 ticks crossed", async () => {
    const client = createMockDexClient({
      v3PoolsActive: [100, 500, 3000, 10000],
      v3TicksCrossed: 4
    });
    const v3Pools = await uniswapV3Provider.discoverPools(client, ethereum.usdc, canonicalProtocols.weth9, 21_000_000n);
    expect(v3Pools.map((p) => p.feeTierPpm)).toEqual([100, 500, 3000, 10000]);
    expect(v3Pools[0]!.rawLiquidityMetricKind).toBe("v3-active-liquidity");
    expect(v3Pools[0]!.isDepthApproximation).toBe(true);
    expect(v3Pools[0]!.v3DepthBasis).toBe("bitmap-multi-tick");
    expect(v3Pools[0]!.v3BitmapTicksInspected).toBe(4);
    expect(v3Pools[0]!.v3InitializedTickLower).toBeDefined();
    expect(v3Pools[0]!.v3InitializedTickUpper).toBeDefined();
    expect(v3Pools[0]!.v3MultiTickToken0Capacity!).toBeGreaterThan(v3Pools[0]!.v3ActiveRangeToken0Capacity!);
    expect(v3Pools[0]!.liquidityApproximationNote).toContain("tickBitmap/liquidityNet");
    expect(v3Pools[0]!.liquidityApproximationNote).toContain("not an initialized boundary");
    expect(v3Pools[0]!.v3TickSpacing).toBe(1);
    expect(v3Pools[3]!.v3TickSpacing).toBe(200);
    // Tight tickSpacing=1 initialized band capacity is smaller than wide tickSpacing=200 at equal L.
    expect(v3Pools[0]!.v3ActiveRangeToken0Capacity!).toBeGreaterThan(0n);
    expect(v3Pools[0]!.v3ActiveRangeToken0Capacity!).toBeLessThan(v3Pools[3]!.v3ActiveRangeToken0Capacity!);

    // Empty tickBitmap degrades cleanly to bitmap-window-approximation without claiming fake tick boundaries.
    const emptyBitmapPools = await uniswapV3Provider.discoverPools(
      createMockDexClient({ v3PoolsActive: [500], v3EmptyBitmap: true }),
      ethereum.usdc,
      canonicalProtocols.weth9,
      21_000_000n
    );
    expect(emptyBitmapPools).toHaveLength(1);
    expect(emptyBitmapPools[0]!.v3DepthBasis).toBe("bitmap-window-approximation");
    expect(emptyBitmapPools[0]!.v3InitializedTickLower).toBeUndefined();
    expect(emptyBitmapPools[0]!.v3InitializedTickUpper).toBeUndefined();

    const zeroLiqPools = await uniswapV3Provider.discoverPools(
      createMockDexClient({ v3Liquidity: 0n }),
      ethereum.usdc,
      canonicalProtocols.weth9,
      21_000_000n
    );
    expect(zeroLiqPools).toHaveLength(0);

    const v3Quote = await uniswapV3Provider.quoteExactInput(client, v3Pools[1]!, {
      routeId: "test-route",
      legIndex: 0,
      tokenIn: ethereum.usdc,
      tokenOut: canonicalProtocols.weth9,
      amountIn: 100_000_000_000n,
      blockNumber: 21_000_000n,
      blockTimestampSec: 1_730_000_000n,
      slippageBps: 50n,
      nowMs: 1_730_000_000_000
    });

    expect(v3Quote.poolFeeIncludedInOutput).toBe(true);
    expect(v3Quote.v3InitializedTicksCrossed).toBe(4);
    expect(v3Quote.blockNumber).toBe(21_000_000n);
    expect(v3Quote.minAmountOut).toBe((v3Quote.amountOut * 9_950n) / 10_000n);
    expect(v3Quote.gasEstimate).toBe(142_000n);

    const v2Pools = await uniswapV2Provider.discoverPools(client, ethereum.usdc, canonicalProtocols.weth9, 21_000_000n);
    expect(v2Pools).toHaveLength(1);
    expect(v2Pools[0]!.rawLiquidityMetricKind).toBe("v2-reserves");
    expect(v2Pools[0]!.isDepthApproximation).toBe(false);
    const v2Quote = await uniswapV2Provider.quoteExactInput(client, v2Pools[0]!, {
      routeId: "test-route",
      legIndex: 1,
      tokenIn: canonicalProtocols.weth9,
      tokenOut: ethereum.usdc,
      amountIn: 30n * 10n ** 18n,
      blockNumber: 21_000_000n,
      blockTimestampSec: 1_730_000_000n,
      slippageBps: 50n,
      nowMs: 1_730_000_000_000
    });
    expect(v2Quote.poolFeeIncludedInOutput).toBe(true);
    expect(v2Quote.feeBps).toBe(30);
  });

  it("explicitly separates virtual reserves, grid-spacing bands, and bitmap multi-tick liquidityNet capacity", () => {
    const tick = 196_005;
    const sqrtP = (getSqrtRatioAtTick(tick) + getSqrtRatioAtTick(tick + 1)) / 2n;

    // 1. Without bitmap inspection, usesInitializedTickBounds is false and basis is grid-spacing-approximation.
    const gridOnly = computeV3ActiveRangeMetrics({
      liquidity: 10n ** 20n,
      sqrtPriceX96: sqrtP,
      currentTick: tick,
      tickSpacing: 60
    });
    expect(gridOnly.usesInitializedTickBounds).toBe(false);
    expect(gridOnly.depthBasis).toBe("grid-spacing-approximation");
    expect(gridOnly.virtualReserve0).toBe(gridOnly.approxVirtualReserve0);
    expect(gridOnly.activeRangeToken0Capacity).toBe(gridOnly.gridSpacingToken0Capacity);

    // 2. With tickBitmap + liquidityNet inspection across initialized ticks further apart than tickSpacing=1:
    //    Active band reaches actual initialized ticks (e.g. 195_990 and 196_020), larger than tickSpacing=1 grid band,
    //    and multiTick incorporates the next segment after liquidityNet update!
    const L = 10n ** 20n;
    const bitmapMulti = computeV3ActiveRangeMetrics({
      liquidity: L,
      sqrtPriceX96: sqrtP,
      currentTick: tick,
      tickSpacing: 1,
      bitmapInspection: {
        downwardTicks: [
          { tick: 195_990, liquidityNet: L / 2n },
          { tick: 195_960, liquidityNet: L / 2n }
        ],
        upwardTicks: [
          { tick: 196_020, liquidityNet: -(L / 2n) },
          { tick: 196_050, liquidityNet: -(L / 2n) }
        ],
        windowMinTick: 195_000,
        windowMaxTick: 197_000
      }
    });

    expect(bitmapMulti.depthBasis).toBe("bitmap-multi-tick");
    expect(bitmapMulti.usesInitializedTickBounds).toBe(true);
    expect(bitmapMulti.initializedTickLower).toBe(195_990);
    expect(bitmapMulti.initializedTickUpper).toBe(196_020);
    // Initialized-tick active band != arbitrary tickSpacing=1 grid band!
    expect(bitmapMulti.activeRangeToken0Capacity).toBeGreaterThan(bitmapMulti.gridSpacingToken0Capacity * 10n);
    // Multi-tick capacity includes additional depth beyond the first initialized boundary via L - liquidityNet.
    expect(bitmapMulti.multiTickToken0Capacity!).toBeGreaterThan(bitmapMulti.activeRangeToken0Capacity);
    expect(bitmapMulti.multiTickToken0Capacity!).toBeLessThan(bitmapMulti.virtualReserve0);

    // 3. Bitmask extraction round-trips both positive and negative compressed ticks cleanly.
    const pos = tickToBitmapPosition(-196_005, 10);
    const word = (1n << BigInt(pos.bitPos)) | (1n << BigInt(pos.bitPos - 2));
    const extracted = extractInitializedTicksFromWord(word, pos.wordPos, 10);
    expect(extracted).toContain(-196_010);
    expect(extracted).toContain(-196_030);
  });
});
