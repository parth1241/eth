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

/**
 * Approximates active-tick virtual reserves and active tick-spacing band capacities for a V3 pool.
 * Concentrated liquidity is NOT equivalent to constant-product reserves; QuoterV2 remains authoritative.
 */
export function computeV3ActiveRangeMetrics(params: {
  liquidity: bigint;
  sqrtPriceX96: bigint;
  currentTick: number;
  tickSpacing: number;
}): {
  approxVirtualReserve0: bigint;
  approxVirtualReserve1: bigint;
  activeRangeToken0Capacity: bigint;
  activeRangeToken1Capacity: bigint;
} {
  const { liquidity, sqrtPriceX96, currentTick, tickSpacing } = params;
  if (liquidity <= 0n || sqrtPriceX96 <= 0n || tickSpacing <= 0) {
    return {
      approxVirtualReserve0: 0n,
      approxVirtualReserve1: 0n,
      activeRangeToken0Capacity: 0n,
      activeRangeToken1Capacity: 0n
    };
  }

  const approxVirtualReserve0 = (liquidity << 96n) / sqrtPriceX96;
  const approxVirtualReserve1 = (liquidity * sqrtPriceX96) >> 96n;

  const tickLower = Math.max(MIN_TICK, Math.floor(currentTick / tickSpacing) * tickSpacing);
  const tickUpper = Math.min(MAX_TICK, tickLower + tickSpacing);
  const sqrtLower = getSqrtRatioAtTick(tickLower);
  const sqrtUpper = getSqrtRatioAtTick(tickUpper);

  const activeRangeToken0Capacity =
    sqrtPriceX96 > sqrtLower && sqrtLower > 0n
      ? ((liquidity * (sqrtPriceX96 - sqrtLower)) << 96n) / (sqrtPriceX96 * sqrtLower)
      : 0n;
  const activeRangeToken1Capacity =
    sqrtUpper > sqrtPriceX96 ? (liquidity * (sqrtUpper - sqrtPriceX96)) >> 96n : 0n;

  return {
    approxVirtualReserve0,
    approxVirtualReserve1,
    activeRangeToken0Capacity,
    activeRangeToken1Capacity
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

    const metrics = computeV3ActiveRangeMetrics({
      liquidity,
      sqrtPriceX96,
      currentTick,
      tickSpacing
    });
    if (metrics.approxVirtualReserve0 <= 0n || metrics.approxVirtualReserve1 <= 0n) {
      continue;
    }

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
      effectiveReserve0: metrics.approxVirtualReserve0,
      effectiveReserve1: metrics.approxVirtualReserve1,
      v3Tick: currentTick,
      v3TickSpacing: tickSpacing,
      v3ActiveRangeToken0Capacity: metrics.activeRangeToken0Capacity,
      v3ActiveRangeToken1Capacity: metrics.activeRangeToken1Capacity,
      liquidityApproximationNote:
        "Concentrated liquidity active-tick approximation; not guaranteed constant-product depth (QuoterV2 authoritative).",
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
