import type { Address, PublicClient } from "viem";
import type { RouteKind } from "../scanner/routes.js";

export type DexId = "uniswap-v3" | "uniswap-v2";

export interface VerifiedProtocolDeployment {
  chainId: number;
  blockNumber: bigint;
  dex: DexId;
  factory: Address;
  router: Address;
  quoter?: Address;
  verifiedAtMs: number;
}

export interface VerifiedPool {
  dex: DexId;
  poolAddress: Address;
  factory: Address;
  routerAddress: Address;
  token0: Address;
  token1: Address;
  /** Uniswap V3 fee tier in parts-per-million (e.g. 500, 3000), if applicable. */
  feeTierPpm?: number;
  /** Fee in basis points (e.g. 30 for Uniswap V2 0.30%). */
  feeBps: number;
  /** Liquidity (V3) or reserve0 (V2) observed at discovery block. */
  liquidityMetric0: bigint;
  /** Reserve1 (V2) or 0n (V3). */
  liquidityMetric1: bigint;
  blockNumber: bigint;
}

export interface QuoteRequest {
  routeId: string;
  legIndex: number;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  blockNumber: bigint;
  blockTimestampSec: bigint;
  slippageBps: bigint;
  expectedChainId?: number;
  nowMs?: number;
}

export interface LegQuoteRecord {
  chainId: number;
  blockNumber: bigint;
  blockTimestampSec: bigint;
  quotedAtMs: number;
  routeId: string;
  legIndex: number;
  dex: DexId;
  poolAddress: Address;
  routerAddress: Address;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  amountOut: bigint;
  minAmountOut: bigint;
  slippageBps: bigint;
  /** Explicitly records whether amountOut already reflects the DEX pool swap fee. */
  poolFeeIncludedInOutput: boolean;
  feeTierPpm?: number;
  feeBps: number;
  gasEstimate: bigint;
}

export interface RouteQuoteRecord {
  chainId: number;
  blockNumber: bigint;
  blockTimestampSec: bigint;
  quotedAtMs: number;
  routeId: string;
  routeKind: RouteKind;
  borrowAsset: Address;
  amountIn: bigint;
  amountOut: bigint;
  minAmountOut: bigint;
  slippageBps: bigint;
  poolFeeIncludedInOutput: boolean;
  totalGasEstimate: bigint;
  legs: readonly LegQuoteRecord[];
}

export interface DexQuoteProvider {
  readonly dexId: DexId;
  verifyDeployment(
    client: PublicClient,
    blockNumber: bigint,
    expectedChainId?: number
  ): Promise<VerifiedProtocolDeployment>;
  discoverPools(
    client: PublicClient,
    tokenA: Address,
    tokenB: Address,
    blockNumber: bigint
  ): Promise<VerifiedPool[]>;
  quoteExactInput(
    client: PublicClient,
    pool: VerifiedPool,
    request: QuoteRequest
  ): Promise<LegQuoteRecord>;
}
