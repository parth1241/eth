import type { Address, PublicClient } from "viem";
import { canonicalProtocols, type UniswapV3FeeTier } from "../config/protocols.js";
import { assertSimulationSafety } from "../config/safety.js";
import type {
  DexQuoteProvider,
  LegQuoteRecord,
  QuoteRequest,
  VerifiedPool,
  VerifiedProtocolDeployment
} from "./types.js";
import {
  addressesEqual,
  assertContractHasCode,
  assertExpectedChain,
  computeMinAmountOut,
  isZeroAddress
} from "./verify.js";

const uniswapV3FactoryAbi = [
  {
    type: "function",
    name: "getPool",
    stateMutability: "view",
    inputs: [
      { name: "tokenA", type: "address" },
      { name: "tokenB", type: "address" },
      { name: "fee", type: "uint24" }
    ],
    outputs: [{ name: "pool", type: "address" }]
  }
] as const;

const uniswapV3PeripheryStateAbi = [
  {
    type: "function",
    name: "factory",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }]
  },
  {
    type: "function",
    name: "WETH9",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }]
  }
] as const;

const uniswapV3PoolAbi = [
  {
    type: "function",
    name: "factory",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }]
  },
  {
    type: "function",
    name: "token0",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }]
  },
  {
    type: "function",
    name: "token1",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }]
  },
  {
    type: "function",
    name: "fee",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint24" }]
  },
  {
    type: "function",
    name: "tickSpacing",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "int24" }]
  },
  {
    type: "function",
    name: "liquidity",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint128" }]
  },
  {
    type: "function",
    name: "tickBitmap",
    stateMutability: "view",
    inputs: [{ name: "wordPosition", type: "int16" }],
    outputs: [{ name: "", type: "uint256" }]
  },
  {
    type: "function",
    name: "ticks",
    stateMutability: "view",
    inputs: [{ name: "tick", type: "int24" }],
    outputs: [
      { name: "liquidityGross", type: "uint128" },
      { name: "liquidityNet", type: "int128" },
      { name: "feeGrowthOutside0X128", type: "uint256" },
      { name: "feeGrowthOutside1X128", type: "uint256" },
      { name: "tickCumulativeOutside", type: "int56" },
      { name: "secondsPerLiquidityOutsideX128", type: "uint160" },
      { name: "secondsOutside", type: "uint32" },
      { name: "initialized", type: "bool" }
    ]
  },
  {
    type: "function",
    name: "slot0",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "sqrtPriceX96", type: "uint160" },
      { name: "tick", type: "int24" },
      { name: "observationIndex", type: "uint16" },
      { name: "observationCardinality", type: "uint16" },
      { name: "observationCardinalityNext", type: "uint16" },
      { name: "feeProtocol", type: "uint8" },
      { name: "unlocked", type: "bool" }
    ]
  }
] as const;

const quoterV2Abi = [
  {
    type: "function",
    name: "quoteExactInputSingle",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          { name: "tokenIn", type: "address" },
          { name: "tokenOut", type: "address" },
          { name: "amountIn", type: "uint256" },
          { name: "fee", type: "uint24" },
          { name: "sqrtPriceLimitX96", type: "uint160" }
        ]
      }
    ],
    outputs: [
      { name: "amountOut", type: "uint256" },
      { name: "sqrtPriceX96After", type: "uint160" },
      { name: "initializedTicksCrossed", type: "uint32" },
      { name: "gasEstimate", type: "uint256" }
    ]
  }
] as const;

function matchesTokenPair(tokenA: Address, tokenB: Address, token0: Address, token1: Address): boolean {
  return (
    (addressesEqual(tokenA, token0) && addressesEqual(tokenB, token1)) ||
    (addressesEqual(tokenA, token1) && addressesEqual(tokenB, token0))
  );
}

const MIN_TICK = -887272;
const MAX_TICK = 887272;

/**
 * Computes Uniswap V3 Q64.96 sqrtRatioAtTick in pure bigint arithmetic (matching TickMath.sol).
 */
export function getSqrtRatioAtTick(tick: number): bigint {
  if (!Number.isInteger(tick) || tick < MIN_TICK || tick > MAX_TICK) {
    throw new Error(`Uniswap V3 tick out of bounds: ${tick}`);
  }
  const absTick = BigInt(tick < 0 ? -tick : tick);
  let ratio =
    (absTick & 0x1n) !== 0n
      ? 0xfffcb933bd6fad37aa2d162d1a594001n
      : 0x100000000000000000000000000000000n;

  if ((absTick & 0x2n) !== 0n) ratio = (ratio * 0xfff97272373d413259a46990580e213an) >> 128n;
  if ((absTick & 0x4n) !== 0n) ratio = (ratio * 0xfff2e50f5f656932ef12357cf3c7fdccn) >> 128n;
  if ((absTick & 0x8n) !== 0n) ratio = (ratio * 0xffe5caca7e10e4e61c3624eaa0941cd0n) >> 128n;
  if ((absTick & 0x10n) !== 0n) ratio = (ratio * 0xffcb9843d60f6159c9db58835c926644n) >> 128n;
  if ((absTick & 0x20n) !== 0n) ratio = (ratio * 0xff973b41fa98c081472e6896dfb254c0n) >> 128n;
  if ((absTick & 0x40n) !== 0n) ratio = (ratio * 0xff2ea16466c96a3843ec78b326b52861n) >> 128n;
  if ((absTick & 0x80n) !== 0n) ratio = (ratio * 0xfe5dee046a99a2a811c461f1969c3053n) >> 128n;
  if ((absTick & 0x100n) !== 0n) ratio = (ratio * 0xfcbe86c7900a88aedcffc83b479aa3a4n) >> 128n;
  if ((absTick & 0x200n) !== 0n) ratio = (ratio * 0xf987a7253ac413176f2b074cf7815e54n) >> 128n;
  if ((absTick & 0x400n) !== 0n) ratio = (ratio * 0xf3392b0822b70005940c7a398e4b70f3n) >> 128n;
  if ((absTick & 0x800n) !== 0n) ratio = (ratio * 0xe7159475a2c29b7443b29c7fa6e889d9n) >> 128n;
  if ((absTick & 0x1000n) !== 0n) ratio = (ratio * 0xd097f3bdfd2022b8845ad8f792aa5825n) >> 128n;
  if ((absTick & 0x2000n) !== 0n) ratio = (ratio * 0xa9f746462d870fdf8a65dc1f90e061e5n) >> 128n;
  if ((absTick & 0x4000n) !== 0n) ratio = (ratio * 0x70d869a156d2a1b890bb3df62baf32f7n) >> 128n;
  if ((absTick & 0x8000n) !== 0n) ratio = (ratio * 0x31be135f97d08fd981231505542fcfa6n) >> 128n;
  if ((absTick & 0x10000n) !== 0n) ratio = (ratio * 0x9aa508b5b7a84e1c677de54f3e99bc9n) >> 128n;
  if ((absTick & 0x20000n) !== 0n) ratio = (ratio * 0x5d6af8dedb81196699c329225ee604n) >> 128n;
  if ((absTick & 0x40000n) !== 0n) ratio = (ratio * 0x2216e584f5fa1ea926041bedfe98n) >> 128n;
  if ((absTick & 0x80000n) !== 0n) ratio = (ratio * 0x48a170391f7dc42444e8fa2n) >> 128n;

  const MaxUint256 = (1n << 256n) - 1n;
  if (tick > 0) ratio = MaxUint256 / ratio;

  const remainder = ratio % (1n << 32n);
  return (ratio >> 32n) + (remainder === 0n ? 0n : 1n);
}

export interface V3InitializedTickInfo {
  tick: number;
  liquidityNet: bigint;
}

export interface V3BitmapInspection {
  /** Initialized ticks <= current aligned tick, ordered nearest-first (descending). */
  downwardTicks: readonly V3InitializedTickInfo[];
  /** Initialized ticks > current aligned tick, ordered nearest-first (ascending). */
  upwardTicks: readonly V3InitializedTickInfo[];
  /** Lowest tick covered by the inspected bitmap words (used only if no downward tick bit is set). */
  windowMinTick: number;
  /** Highest tick covered by the inspected bitmap words (used only if no upward tick bit is set). */
  windowMaxTick: number;
}

export interface V3DepthMetrics {
  /** Single-tick mathematical virtual reserve x_v = L * 2^96 / sqrtPriceX96 (NOT real token0 reserve). */
  virtualReserve0: bigint;
  /** Single-tick mathematical virtual reserve y_v = L * sqrtPriceX96 / 2^96 (NOT real token1 reserve). */
  virtualReserve1: bigint;
  /** Backwards-compatible alias of virtualReserve0 (virtual single-tick approximation). */
  approxVirtualReserve0: bigint;
  /** Backwards-compatible alias of virtualReserve1 (virtual single-tick approximation). */
  approxVirtualReserve1: bigint;
  /** Grid-spacing window bounds derived strictly from pool.tickSpacing() (NOT initialized boundaries). */
  gridSpacingLowerTick: number;
  gridSpacingUpperTick: number;
  /** Token capacities over the arbitrary grid-spacing window [gridLower, gridUpper] (approximation only). */
  gridSpacingToken0Capacity: bigint;
  gridSpacingToken1Capacity: bigint;
  /** Nearest initialized lower tick resolved via tickBitmap(), if present in inspected words. */
  initializedTickLower?: number;
  /** Nearest initialized upper tick resolved via tickBitmap(), if present in inspected words. */
  initializedTickUpper?: number;
  /** Lower and upper bounds used for activeRangeToken0/1Capacity. */
  activeBandLowerTick: number;
  activeBandUpperTick: number;
  /** True only when activeBandLowerTick & activeBandUpperTick match actual initialized tick boundaries. */
  usesInitializedTickBounds: boolean;
  /** Single active-band capacity [activeBandLowerTick, activeBandUpperTick] at current active liquidity. */
  activeRangeToken0Capacity: bigint;
  activeRangeToken1Capacity: bigint;
  /** Bounded multi-tick capacity accumulated across initialized ticks via tickBitmap() + liquidityNet. */
  multiTickToken0Capacity?: bigint;
  multiTickToken1Capacity?: bigint;
  depthBasis: "bitmap-multi-tick" | "bitmap-window-approximation" | "grid-spacing-approximation";
  initializedTicksInspected: number;
}

/** Computes exact compressed tick word and bit position matching Uniswap V3 TickBitmap.sol. */
export function tickToBitmapPosition(
  tick: number,
  tickSpacing: number
): { compressed: number; wordPos: number; bitPos: number } {
  if (!Number.isInteger(tick) || !Number.isInteger(tickSpacing) || tickSpacing <= 0) {
    throw new Error(`Invalid tick (${tick}) or tickSpacing (${tickSpacing})`);
  }
  const compressed = Math.floor(tick / tickSpacing);
  const wordPos = compressed >> 8;
  const bitPos = compressed & 0xff;
  return { compressed, wordPos, bitPos };
}

/** Extracts initialized tick indices (clamped strictly to [MIN_TICK, MAX_TICK]) from a uint256 tickBitmap word. */
export function extractInitializedTicksFromWord(
  word: bigint,
  wordPos: number,
  tickSpacing: number
): number[] {
  if (word <= 0n || tickSpacing <= 0) return [];
  const ticks: number[] = [];
  const baseCompressed = wordPos * 256;
  for (let byteIdx = 0; byteIdx < 32; byteIdx++) {
    const byteVal = Number((word >> BigInt(byteIdx * 8)) & 0xffn);
    if (byteVal === 0) continue;
    for (let bit = 0; bit < 8; bit++) {
      if ((byteVal & (1 << bit)) !== 0) {
        const bitPos = byteIdx * 8 + bit;
        const tick = (baseCompressed + bitPos) * tickSpacing;
        if (tick >= MIN_TICK && tick <= MAX_TICK) {
          ticks.push(tick);
        }
      }
    }
  }
  return ticks;
}

function amount0Delta(sqrtLower: bigint, sqrtUpper: bigint, liquidity: bigint): bigint {
  if (liquidity <= 0n || sqrtUpper <= sqrtLower || sqrtLower <= 0n) return 0n;
  return ((liquidity * (sqrtUpper - sqrtLower)) << 96n) / (sqrtUpper * sqrtLower);
}

function amount1Delta(sqrtLower: bigint, sqrtUpper: bigint, liquidity: bigint): bigint {
  if (liquidity <= 0n || sqrtUpper <= sqrtLower) return 0n;
  return (liquidity * (sqrtUpper - sqrtLower)) >> 96n;
}

/**
 * Separates Uniswap V3 virtual reserves, active tick-band capacity, grid-spacing geometry, and
 * bounded multi-tick bitmap walk capacity using initialized ticks and `liquidityNet`.
 * Concentrated liquidity is NOT equivalent to constant-product reserves; QuoterV2 remains authoritative.
 */
export function computeV3ActiveRangeMetrics(params: {
  liquidity: bigint;
  sqrtPriceX96: bigint;
  currentTick: number;
  tickSpacing: number;
  bitmapInspection?: V3BitmapInspection;
}): V3DepthMetrics {
  const { liquidity, sqrtPriceX96, currentTick, tickSpacing, bitmapInspection } = params;
  if (liquidity <= 0n || sqrtPriceX96 <= 0n || tickSpacing <= 0) {
    return {
      virtualReserve0: 0n,
      virtualReserve1: 0n,
      approxVirtualReserve0: 0n,
      approxVirtualReserve1: 0n,
      gridSpacingLowerTick: MIN_TICK,
      gridSpacingUpperTick: MAX_TICK,
      gridSpacingToken0Capacity: 0n,
      gridSpacingToken1Capacity: 0n,
      activeBandLowerTick: MIN_TICK,
      activeBandUpperTick: MAX_TICK,
      usesInitializedTickBounds: false,
      activeRangeToken0Capacity: 0n,
      activeRangeToken1Capacity: 0n,
      depthBasis: "grid-spacing-approximation",
      initializedTicksInspected: 0
    };
  }

  const virtualReserve0 = (liquidity << 96n) / sqrtPriceX96;
  const virtualReserve1 = (liquidity * sqrtPriceX96) >> 96n;

  const gridSpacingLowerTick = Math.max(MIN_TICK, Math.floor(currentTick / tickSpacing) * tickSpacing);
  const gridSpacingUpperTick = Math.min(MAX_TICK, gridSpacingLowerTick + tickSpacing);
  const sqrtGridLower = getSqrtRatioAtTick(gridSpacingLowerTick);
  const sqrtGridUpper = getSqrtRatioAtTick(gridSpacingUpperTick);

  const gridSpacingToken0Capacity = amount0Delta(sqrtGridLower, sqrtPriceX96, liquidity);
  const gridSpacingToken1Capacity = amount1Delta(sqrtPriceX96, sqrtGridUpper, liquidity);

  if (!bitmapInspection) {
    return {
      virtualReserve0,
      virtualReserve1,
      approxVirtualReserve0: virtualReserve0,
      approxVirtualReserve1: virtualReserve1,
      gridSpacingLowerTick,
      gridSpacingUpperTick,
      gridSpacingToken0Capacity,
      gridSpacingToken1Capacity,
      activeBandLowerTick: gridSpacingLowerTick,
      activeBandUpperTick: gridSpacingUpperTick,
      usesInitializedTickBounds: false,
      activeRangeToken0Capacity: gridSpacingToken0Capacity,
      activeRangeToken1Capacity: gridSpacingToken1Capacity,
      depthBasis: "grid-spacing-approximation",
      initializedTicksInspected: 0
    };
  }

  const downward = [...bitmapInspection.downwardTicks].sort((a, b) => b.tick - a.tick);
  const upward = [...bitmapInspection.upwardTicks].sort((a, b) => a.tick - b.tick);

  // Downward walk (token0 in -> price moves left across initialized ticks <= compressed * tickSpacing).
  let downL = liquidity;
  let downSqrtCursor = sqrtPriceX96;
  let multiTick0 = 0n;
  let activeBandLowerTick = Math.max(MIN_TICK, bitmapInspection.windowMinTick);
  let initializedTickLower: number | undefined;
  let activeRangeToken0Capacity: bigint | undefined;

  for (const tInfo of downward) {
    if (downL <= 0n) break;
    const targetTick = Math.max(MIN_TICK, Math.min(MAX_TICK, tInfo.tick));
    const sqrtTarget = getSqrtRatioAtTick(targetTick);
    if (downSqrtCursor > sqrtTarget) {
      multiTick0 += amount0Delta(sqrtTarget, downSqrtCursor, downL);
      downSqrtCursor = sqrtTarget;
    }
    if (initializedTickLower === undefined) {
      initializedTickLower = targetTick;
      activeBandLowerTick = targetTick;
      activeRangeToken0Capacity = multiTick0;
    }
    // Moving left across tickLower subtracts liquidityNet.
    downL -= tInfo.liquidityNet;
  }

  if (activeRangeToken0Capacity === undefined) {
    const windowSqrtLower = getSqrtRatioAtTick(activeBandLowerTick);
    activeRangeToken0Capacity = amount0Delta(windowSqrtLower, sqrtPriceX96, liquidity);
    multiTick0 = activeRangeToken0Capacity;
  }

  // Upward walk (token1 in -> price moves right across initialized ticks > compressed * tickSpacing).
  let upL = liquidity;
  let upSqrtCursor = sqrtPriceX96;
  let multiTick1 = 0n;
  let activeBandUpperTick = Math.min(MAX_TICK, bitmapInspection.windowMaxTick);
  let initializedTickUpper: number | undefined;
  let activeRangeToken1Capacity: bigint | undefined;

  for (const tInfo of upward) {
    if (upL <= 0n) break;
    const targetTick = Math.max(MIN_TICK, Math.min(MAX_TICK, tInfo.tick));
    const sqrtTarget = getSqrtRatioAtTick(targetTick);
    if (sqrtTarget > upSqrtCursor) {
      multiTick1 += amount1Delta(upSqrtCursor, sqrtTarget, upL);
      upSqrtCursor = sqrtTarget;
    }
    if (initializedTickUpper === undefined) {
      initializedTickUpper = targetTick;
      activeBandUpperTick = targetTick;
      activeRangeToken1Capacity = multiTick1;
    }
    // Moving right across tickUpper adds liquidityNet.
    upL += tInfo.liquidityNet;
  }

  if (activeRangeToken1Capacity === undefined) {
    const windowSqrtUpper = getSqrtRatioAtTick(activeBandUpperTick);
    activeRangeToken1Capacity = amount1Delta(sqrtPriceX96, windowSqrtUpper, liquidity);
    multiTick1 = activeRangeToken1Capacity;
  }

  const initializedTicksInspected = downward.length + upward.length;
  const usesInitializedTickBounds =
    initializedTickLower !== undefined && initializedTickUpper !== undefined;
  const depthBasis: V3DepthMetrics["depthBasis"] =
    initializedTicksInspected > 0 ? "bitmap-multi-tick" : "bitmap-window-approximation";

  return {
    virtualReserve0,
    virtualReserve1,
    approxVirtualReserve0: virtualReserve0,
    approxVirtualReserve1: virtualReserve1,
    gridSpacingLowerTick,
    gridSpacingUpperTick,
    gridSpacingToken0Capacity,
    gridSpacingToken1Capacity,
    ...(initializedTickLower !== undefined ? { initializedTickLower } : {}),
    ...(initializedTickUpper !== undefined ? { initializedTickUpper } : {}),
    activeBandLowerTick,
    activeBandUpperTick,
    usesInitializedTickBounds,
    activeRangeToken0Capacity,
    activeRangeToken1Capacity,
    multiTickToken0Capacity: multiTick0,
    multiTickToken1Capacity: multiTick1,
    depthBasis,
    initializedTicksInspected
  };
}

async function inspectV3BitmapDepth(
  client: PublicClient,
  poolAddress: Address,
  currentTick: number,
  tickSpacing: number,
  blockNumber: bigint
): Promise<V3BitmapInspection> {
  const { compressed, wordPos } = tickToBitmapPosition(currentTick, tickSpacing);
  const alignedTick = compressed * tickSpacing;
  const minWord = Math.floor(MIN_TICK / tickSpacing) >> 8;
  const maxWord = Math.floor(MAX_TICK / tickSpacing) >> 8;

  const centerWord = await client.readContract({
    address: poolAddress,
    abi: uniswapV3PoolAbi,
    functionName: "tickBitmap",
    args: [wordPos],
    blockNumber
  });

  const centerTicks = extractInitializedTicksFromWord(centerWord, wordPos, tickSpacing);
  let rawLower = centerTicks.filter((t) => t <= alignedTick).sort((a, b) => b - a);
  let rawUpper = centerTicks.filter((t) => t > alignedTick).sort((a, b) => a - b);

  let lowestVisitedWord = wordPos;
  let highestVisitedWord = wordPos;

  const needPrevWord = rawLower.length === 0 && wordPos - 1 >= minWord;
  const needNextWord = rawUpper.length === 0 && wordPos + 1 <= maxWord;

  if (needPrevWord || needNextWord) {
    const [prevWord, nextWord] = await Promise.all([
      needPrevWord
        ? client.readContract({
            address: poolAddress,
            abi: uniswapV3PoolAbi,
            functionName: "tickBitmap",
            args: [wordPos - 1],
            blockNumber
          })
        : Promise.resolve(0n),
      needNextWord
        ? client.readContract({
            address: poolAddress,
            abi: uniswapV3PoolAbi,
            functionName: "tickBitmap",
            args: [wordPos + 1],
            blockNumber
          })
        : Promise.resolve(0n)
    ]);

    if (needPrevWord) {
      lowestVisitedWord = wordPos - 1;
      rawLower = extractInitializedTicksFromWord(prevWord, wordPos - 1, tickSpacing)
        .filter((t) => t <= alignedTick)
        .sort((a, b) => b - a);
    }
    if (needNextWord) {
      highestVisitedWord = wordPos + 1;
      rawUpper = extractInitializedTicksFromWord(nextWord, wordPos + 1, tickSpacing)
        .filter((t) => t > alignedTick)
        .sort((a, b) => a - b);
    }
  }

  const MAX_TICKS_PER_SIDE = 3;
  const selectedLower = rawLower.slice(0, MAX_TICKS_PER_SIDE);
  const selectedUpper = rawUpper.slice(0, MAX_TICKS_PER_SIDE);

  const readTickInfo = async (tick: number): Promise<V3InitializedTickInfo | null> => {
    const res = await client.readContract({
      address: poolAddress,
      abi: uniswapV3PoolAbi,
      functionName: "ticks",
      args: [tick],
      blockNumber
    });
    const liquidityGross = res[0];
    const liquidityNet = res[1];
    const initialized = res[7];
    if (!initialized || liquidityGross <= 0n) return null;
    return { tick, liquidityNet };
  };

  const [lowerResolved, upperResolved] = await Promise.all([
    Promise.all(selectedLower.map(readTickInfo)),
    Promise.all(selectedUpper.map(readTickInfo))
  ]);

  const windowMinTick = Math.max(MIN_TICK, lowestVisitedWord * 256 * tickSpacing);
  const windowMaxTick = Math.min(MAX_TICK, (highestVisitedWord * 256 + 255) * tickSpacing);

  return {
    downwardTicks: lowerResolved.filter((t): t is V3InitializedTickInfo => t !== null),
    upwardTicks: upperResolved.filter((t): t is V3InitializedTickInfo => t !== null),
    windowMinTick,
    windowMaxTick
  };
}

/**
 * Verifies canonical Uniswap V3 factory, QuoterV2, and SwapRouter02 deployments
 * against on-chain bytecode and periphery immutable state at a pinned block.
 */
export async function verifyUniswapV3Deployment(
  client: PublicClient,
  blockNumber: bigint,
  expectedChainId?: number
): Promise<VerifiedProtocolDeployment> {
  assertSimulationSafety();
  const chainId = await assertExpectedChain(client, expectedChainId);
  const { factory, quoterV2, swapRouter02 } = canonicalProtocols.uniswapV3;

  await Promise.all([
    assertContractHasCode(client, factory, blockNumber, "UniswapV3Factory"),
    assertContractHasCode(client, quoterV2, blockNumber, "UniswapV3 QuoterV2"),
    assertContractHasCode(client, swapRouter02, blockNumber, "UniswapV3 SwapRouter02")
  ]);

  const [quoterFactory, routerFactory, quoterWeth, routerWeth] = await Promise.all([
    client.readContract({
      address: quoterV2,
      abi: uniswapV3PeripheryStateAbi,
      functionName: "factory",
      blockNumber
    }),
    client.readContract({
      address: swapRouter02,
      abi: uniswapV3PeripheryStateAbi,
      functionName: "factory",
      blockNumber
    }),
    client.readContract({
      address: quoterV2,
      abi: uniswapV3PeripheryStateAbi,
      functionName: "WETH9",
      blockNumber
    }),
    client.readContract({
      address: swapRouter02,
      abi: uniswapV3PeripheryStateAbi,
      functionName: "WETH9",
      blockNumber
    })
  ]);

  if (!addressesEqual(quoterFactory, factory)) {
    throw new Error(`QuoterV2 factory mismatch: expected ${factory}, got ${quoterFactory}`);
  }
  if (!addressesEqual(routerFactory, factory)) {
    throw new Error(`SwapRouter02 factory mismatch: expected ${factory}, got ${routerFactory}`);
  }
  if (!addressesEqual(quoterWeth, canonicalProtocols.weth9)) {
    throw new Error(`QuoterV2 WETH9 mismatch: expected ${canonicalProtocols.weth9}, got ${quoterWeth}`);
  }
  if (!addressesEqual(routerWeth, canonicalProtocols.weth9)) {
    throw new Error(`SwapRouter02 WETH9 mismatch: expected ${canonicalProtocols.weth9}, got ${routerWeth}`);
  }

  return {
    chainId,
    blockNumber,
    dex: "uniswap-v3",
    factory,
    router: swapRouter02,
    quoter: quoterV2,
    verifiedAtMs: Date.now()
  };
}

/**
 * Discovers Uniswap V3 pools strictly via UniswapV3Factory.getPool and validates
 * pool bytecode, factory back-link, token pair, fee tier, and non-zero liquidity.
 */
export async function discoverUniswapV3Pools(
  client: PublicClient,
  tokenA: Address,
  tokenB: Address,
  blockNumber: bigint,
  feeTiers: readonly UniswapV3FeeTier[] = canonicalProtocols.uniswapV3.feeTiers
): Promise<VerifiedPool[]> {
  assertSimulationSafety();
  if (addressesEqual(tokenA, tokenB)) {
    throw new Error("tokenA and tokenB must be distinct");
  }

  const { factory, swapRouter02 } = canonicalProtocols.uniswapV3;
  const pools: VerifiedPool[] = [];

  for (const fee of feeTiers) {
    const poolAddress = await client.readContract({
      address: factory,
      abi: uniswapV3FactoryAbi,
      functionName: "getPool",
      args: [tokenA, tokenB, fee],
      blockNumber
    });

    if (isZeroAddress(poolAddress)) {
      continue;
    }

    await assertContractHasCode(client, poolAddress, blockNumber, `UniswapV3 pool (fee=${fee})`);

    const [poolFactory, token0, token1, poolFee, poolTickSpacing, liquidity, slot0] = await Promise.all([
      client.readContract({ address: poolAddress, abi: uniswapV3PoolAbi, functionName: "factory", blockNumber }),
      client.readContract({ address: poolAddress, abi: uniswapV3PoolAbi, functionName: "token0", blockNumber }),
      client.readContract({ address: poolAddress, abi: uniswapV3PoolAbi, functionName: "token1", blockNumber }),
      client.readContract({ address: poolAddress, abi: uniswapV3PoolAbi, functionName: "fee", blockNumber }),
      client.readContract({ address: poolAddress, abi: uniswapV3PoolAbi, functionName: "tickSpacing", blockNumber }),
      client.readContract({ address: poolAddress, abi: uniswapV3PoolAbi, functionName: "liquidity", blockNumber }),
      client.readContract({ address: poolAddress, abi: uniswapV3PoolAbi, functionName: "slot0", blockNumber })
    ]);

    if (!addressesEqual(poolFactory, factory)) {
      throw new Error(`Pool ${poolAddress} factory mismatch: expected ${factory}, got ${poolFactory}`);
    }
    if (Number(poolFee) !== fee) {
      throw new Error(`Pool ${poolAddress} fee mismatch: expected ${fee}, got ${poolFee}`);
    }
    if (!matchesTokenPair(tokenA, tokenB, token0, token1)) {
      throw new Error(`Pool ${poolAddress} token pair mismatch`);
    }
    const sqrtPriceX96 = slot0[0];
    const currentTick = Number(slot0[1]);
    const tickSpacing = Number(poolTickSpacing);
    if (liquidity <= 0n || sqrtPriceX96 <= 0n || tickSpacing <= 0) {
      continue;
    }

    const bitmapInspection = await inspectV3BitmapDepth(
      client,
      poolAddress,
      currentTick,
      tickSpacing,
      blockNumber
    );
    const metrics = computeV3ActiveRangeMetrics({
      liquidity,
      sqrtPriceX96,
      currentTick,
      tickSpacing,
      bitmapInspection
    });
    if (metrics.virtualReserve0 <= 0n || metrics.virtualReserve1 <= 0n) {
      continue;
    }

    const depthLabel =
      metrics.depthBasis === "bitmap-multi-tick"
        ? `Inspected ${metrics.initializedTicksInspected} initialized ticks via tickBitmap/liquidityNet`
        : "No initialized tick boundary found inside inspected bitmap window (approximation only)";

    pools.push({
      dex: "uniswap-v3",
      poolAddress,
      factory,
      routerAddress: swapRouter02,
      token0,
      token1,
      feeTierPpm: fee,
      feeBps: fee / 100,
      rawLiquidityMetricKind: "v3-active-liquidity",
      liquidityMetric0: liquidity,
      liquidityMetric1: sqrtPriceX96,
      effectiveReserve0: metrics.virtualReserve0,
      effectiveReserve1: metrics.virtualReserve1,
      v3VirtualReserve0: metrics.virtualReserve0,
      v3VirtualReserve1: metrics.virtualReserve1,
      v3Tick: currentTick,
      v3TickSpacing: tickSpacing,
      ...(metrics.initializedTickLower !== undefined
        ? { v3InitializedTickLower: metrics.initializedTickLower }
        : {}),
      ...(metrics.initializedTickUpper !== undefined
        ? { v3InitializedTickUpper: metrics.initializedTickUpper }
        : {}),
      v3ActiveRangeToken0Capacity: metrics.activeRangeToken0Capacity,
      v3ActiveRangeToken1Capacity: metrics.activeRangeToken1Capacity,
      ...(metrics.multiTickToken0Capacity !== undefined
        ? { v3MultiTickToken0Capacity: metrics.multiTickToken0Capacity }
        : {}),
      ...(metrics.multiTickToken1Capacity !== undefined
        ? { v3MultiTickToken1Capacity: metrics.multiTickToken1Capacity }
        : {}),
      v3DepthBasis: metrics.depthBasis,
      v3BitmapTicksInspected: metrics.initializedTicksInspected,
      isDepthApproximation: true,
      liquidityApproximationNote:
        `${depthLabel}; tickSpacing (${tickSpacing}) is not an initialized boundary; QuoterV2 remains authoritative.`,
      blockNumber
    });
  }

  return pools;
}

/**
 * Quotes exact-input single-hop output on Uniswap V3 QuoterV2 at a pinned block.
 * QuoterV2 outputs already include the Uniswap V3 pool fee.
 */
export async function quoteUniswapV3ExactInput(
  client: PublicClient,
  pool: VerifiedPool,
  request: QuoteRequest
): Promise<LegQuoteRecord> {
  assertSimulationSafety();
  if (pool.dex !== "uniswap-v3" || pool.feeTierPpm === undefined) {
    throw new Error("Expected a verified Uniswap V3 pool with feeTierPpm");
  }
  if (request.amountIn <= 0n) {
    throw new Error("amountIn must be positive");
  }
  if (addressesEqual(request.tokenIn, request.tokenOut)) {
    throw new Error("tokenIn and tokenOut must differ");
  }
  if (!matchesTokenPair(request.tokenIn, request.tokenOut, pool.token0, pool.token1)) {
    throw new Error(`Pool ${pool.poolAddress} does not match requested tokens`);
  }

  const chainId = await assertExpectedChain(client, request.expectedChainId);
  const { quoterV2, swapRouter02 } = canonicalProtocols.uniswapV3;

  const { result } = await client.simulateContract({
    address: quoterV2,
    abi: quoterV2Abi,
    functionName: "quoteExactInputSingle",
    args: [
      {
        tokenIn: request.tokenIn,
        tokenOut: request.tokenOut,
        amountIn: request.amountIn,
        fee: pool.feeTierPpm,
        sqrtPriceLimitX96: 0n
      }
    ],
    blockNumber: request.blockNumber
  });

  const [amountOut, sqrtPriceX96After, initializedTicksCrossed, gasEstimate] = result;
  if (amountOut <= 0n) {
    throw new Error(`Uniswap V3 quote returned non-positive amountOut for pool ${pool.poolAddress}`);
  }

  return {
    chainId,
    blockNumber: request.blockNumber,
    blockTimestampSec: request.blockTimestampSec,
    quotedAtMs: request.nowMs ?? Date.now(),
    routeId: request.routeId,
    legIndex: request.legIndex,
    dex: "uniswap-v3",
    poolAddress: pool.poolAddress,
    routerAddress: swapRouter02,
    tokenIn: request.tokenIn,
    tokenOut: request.tokenOut,
    amountIn: request.amountIn,
    amountOut,
    minAmountOut: computeMinAmountOut(amountOut, request.slippageBps),
    slippageBps: request.slippageBps,
    poolFeeIncludedInOutput: true,
    feeTierPpm: pool.feeTierPpm,
    feeBps: pool.feeBps,
    v3InitializedTicksCrossed: Number(initializedTicksCrossed),
    v3SqrtPriceX96After: sqrtPriceX96After,
    gasEstimate: gasEstimate > 0n ? gasEstimate : 150_000n
  };
}

export const uniswapV3Provider: DexQuoteProvider = {
  dexId: "uniswap-v3",
  verifyDeployment: verifyUniswapV3Deployment,
  discoverPools: discoverUniswapV3Pools,
  quoteExactInput: quoteUniswapV3ExactInput
};
