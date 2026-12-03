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

    const [poolFactory, token0, token1, poolFee, liquidity, slot0] = await Promise.all([
      client.readContract({ address: poolAddress, abi: uniswapV3PoolAbi, functionName: "factory", blockNumber }),
      client.readContract({ address: poolAddress, abi: uniswapV3PoolAbi, functionName: "token0", blockNumber }),
      client.readContract({ address: poolAddress, abi: uniswapV3PoolAbi, functionName: "token1", blockNumber }),
      client.readContract({ address: poolAddress, abi: uniswapV3PoolAbi, functionName: "fee", blockNumber }),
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
    if (liquidity <= 0n || sqrtPriceX96 <= 0n) {
      continue;
    }

    // Virtual active-tick reserves in token0 and token1 base units: x = L*2^96/sqrtP, y = L*sqrtP/2^96.
    const effectiveReserve0 = (liquidity << 96n) / sqrtPriceX96;
    const effectiveReserve1 = (liquidity * sqrtPriceX96) >> 96n;
    if (effectiveReserve0 <= 0n || effectiveReserve1 <= 0n) {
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
      effectiveReserve0,
      effectiveReserve1,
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

  const [amountOut, , , gasEstimate] = result;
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
    gasEstimate: gasEstimate > 0n ? gasEstimate : 150_000n
  };
}

export const uniswapV3Provider: DexQuoteProvider = {
  dexId: "uniswap-v3",
  verifyDeployment: verifyUniswapV3Deployment,
  discoverPools: discoverUniswapV3Pools,
  quoteExactInput: quoteUniswapV3ExactInput
};
