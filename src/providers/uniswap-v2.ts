import type { Address, PublicClient } from "viem";
import { canonicalProtocols } from "../config/protocols.js";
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

const uniswapV2FactoryAbi = [
  {
    type: "function",
    name: "getPair",
    stateMutability: "view",
    inputs: [
      { name: "tokenA", type: "address" },
      { name: "tokenB", type: "address" }
    ],
    outputs: [{ name: "pair", type: "address" }]
  }
] as const;

const uniswapV2RouterAbi = [
  {
    type: "function",
    name: "factory",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }]
  },
  {
    type: "function",
    name: "WETH",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }]
  },
  {
    type: "function",
    name: "getAmountsOut",
    stateMutability: "view",
    inputs: [
      { name: "amountIn", type: "uint256" },
      { name: "path", type: "address[]" }
    ],
    outputs: [{ name: "amounts", type: "uint256[]" }]
  }
] as const;

const uniswapV2PairAbi = [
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
    name: "getReserves",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "reserve0", type: "uint112" },
      { name: "reserve1", type: "uint112" },
      { name: "blockTimestampLast", type: "uint32" }
    ]
  }
] as const;

const DEFAULT_UNISWAP_V2_SWAP_GAS = 110_000n;

function matchesTokenPair(tokenA: Address, tokenB: Address, token0: Address, token1: Address): boolean {
  return (
    (addressesEqual(tokenA, token0) && addressesEqual(tokenB, token1)) ||
    (addressesEqual(tokenA, token1) && addressesEqual(tokenB, token0))
  );
}

/**
 * Verifies canonical Uniswap V2 Factory and Router02 deployments against
 * on-chain bytecode and immutable factory/WETH state at a pinned block.
 */
export async function verifyUniswapV2Deployment(
  client: PublicClient,
  blockNumber: bigint,
  expectedChainId?: number
): Promise<VerifiedProtocolDeployment> {
  assertSimulationSafety();
  const chainId = await assertExpectedChain(client, expectedChainId);
  const { factory, router02 } = canonicalProtocols.uniswapV2;

  await Promise.all([
    assertContractHasCode(client, factory, blockNumber, "UniswapV2Factory"),
    assertContractHasCode(client, router02, blockNumber, "UniswapV2Router02")
  ]);

  const [routerFactory, routerWeth] = await Promise.all([
    client.readContract({
      address: router02,
      abi: uniswapV2RouterAbi,
      functionName: "factory",
      blockNumber
    }),
    client.readContract({
      address: router02,
      abi: uniswapV2RouterAbi,
      functionName: "WETH",
      blockNumber
    })
  ]);

  if (!addressesEqual(routerFactory, factory)) {
    throw new Error(`UniswapV2Router02 factory mismatch: expected ${factory}, got ${routerFactory}`);
  }
  if (!addressesEqual(routerWeth, canonicalProtocols.weth9)) {
    throw new Error(`UniswapV2Router02 WETH mismatch: expected ${canonicalProtocols.weth9}, got ${routerWeth}`);
  }

  return {
    chainId,
    blockNumber,
    dex: "uniswap-v2",
    factory,
    router: router02,
    verifiedAtMs: Date.now()
  };
}

/**
 * Discovers Uniswap V2 pairs strictly via UniswapV2Factory.getPair and validates
 * pair bytecode, factory back-link, token pair, and non-zero reserves.
 */
export async function discoverUniswapV2Pools(
  client: PublicClient,
  tokenA: Address,
  tokenB: Address,
  blockNumber: bigint
): Promise<VerifiedPool[]> {
  assertSimulationSafety();
  if (addressesEqual(tokenA, tokenB)) {
    throw new Error("tokenA and tokenB must be distinct");
  }

  const { factory, router02, feeBps } = canonicalProtocols.uniswapV2;
  const pairAddress = await client.readContract({
    address: factory,
    abi: uniswapV2FactoryAbi,
    functionName: "getPair",
    args: [tokenA, tokenB],
    blockNumber
  });

  if (isZeroAddress(pairAddress)) {
    return [];
  }

  await assertContractHasCode(client, pairAddress, blockNumber, "UniswapV2Pair");

  const [pairFactory, token0, token1, reserves] = await Promise.all([
    client.readContract({ address: pairAddress, abi: uniswapV2PairAbi, functionName: "factory", blockNumber }),
    client.readContract({ address: pairAddress, abi: uniswapV2PairAbi, functionName: "token0", blockNumber }),
    client.readContract({ address: pairAddress, abi: uniswapV2PairAbi, functionName: "token1", blockNumber }),
    client.readContract({ address: pairAddress, abi: uniswapV2PairAbi, functionName: "getReserves", blockNumber })
  ]);

  if (!addressesEqual(pairFactory, factory)) {
    throw new Error(`Pair ${pairAddress} factory mismatch: expected ${factory}, got ${pairFactory}`);
  }
  if (!matchesTokenPair(tokenA, tokenB, token0, token1)) {
    throw new Error(`Pair ${pairAddress} token pair mismatch`);
  }

  const [reserve0, reserve1] = reserves;
  if (reserve0 <= 0n || reserve1 <= 0n) {
    return [];
  }

  return [
    {
      dex: "uniswap-v2",
      poolAddress: pairAddress,
      factory,
      routerAddress: router02,
      token0,
      token1,
      feeBps,
      rawLiquidityMetricKind: "v2-reserves",
      liquidityMetric0: reserve0,
      liquidityMetric1: reserve1,
      effectiveReserve0: reserve0,
      effectiveReserve1: reserve1,
      isDepthApproximation: false,
      normalizedDepthBasis: "v2-reserves",
      liquidityApproximationNote: "Constant-product pool reserves (reserve0 / reserve1).",
      blockNumber
    }
  ];
}

/**
 * Quotes exact-input single-hop output via UniswapV2Router02.getAmountsOut at a pinned block.
 * Router02 outputs already reflect the 0.30% (30 bps) Uniswap V2 pool fee.
 */
export async function quoteUniswapV2ExactInput(
  client: PublicClient,
  pool: VerifiedPool,
  request: QuoteRequest
): Promise<LegQuoteRecord> {
  assertSimulationSafety();
  if (pool.dex !== "uniswap-v2") {
    throw new Error("Expected a verified Uniswap V2 pool");
  }
  if (request.amountIn <= 0n) {
    throw new Error("amountIn must be positive");
  }
  if (addressesEqual(request.tokenIn, request.tokenOut)) {
    throw new Error("tokenIn and tokenOut must differ");
  }
  if (!matchesTokenPair(request.tokenIn, request.tokenOut, pool.token0, pool.token1)) {
    throw new Error(`Pair ${pool.poolAddress} does not match requested tokens`);
  }

  const chainId = await assertExpectedChain(client, request.expectedChainId);
  const { router02, feeBps } = canonicalProtocols.uniswapV2;

  const amounts = await client.readContract({
    address: router02,
    abi: uniswapV2RouterAbi,
    functionName: "getAmountsOut",
    args: [request.amountIn, [request.tokenIn, request.tokenOut]],
    blockNumber: request.blockNumber
  });

  const amountOut = amounts[1];
  if (amounts.length !== 2 || amountOut === undefined || amountOut <= 0n) {
    throw new Error(`Uniswap V2 quote returned invalid amounts for pair ${pool.poolAddress}`);
  }

  return {
    chainId,
    blockNumber: request.blockNumber,
    blockTimestampSec: request.blockTimestampSec,
    quotedAtMs: request.nowMs ?? Date.now(),
    routeId: request.routeId,
    legIndex: request.legIndex,
    dex: "uniswap-v2",
    poolAddress: pool.poolAddress,
    routerAddress: router02,
    tokenIn: request.tokenIn,
    tokenOut: request.tokenOut,
    amountIn: request.amountIn,
    amountOut,
    minAmountOut: computeMinAmountOut(amountOut, request.slippageBps),
    slippageBps: request.slippageBps,
    poolFeeIncludedInOutput: true,
    feeBps,
    gasEstimate: DEFAULT_UNISWAP_V2_SWAP_GAS
  };
}

export const uniswapV2Provider: DexQuoteProvider = {
  dexId: "uniswap-v2",
  verifyDeployment: verifyUniswapV2Deployment,
  discoverPools: discoverUniswapV2Pools,
  quoteExactInput: quoteUniswapV2ExactInput
};
