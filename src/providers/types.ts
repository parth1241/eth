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
  /** Identifies raw metric units so V2 reserves and V3 active liquidity are never compared directly. */
  rawLiquidityMetricKind?: "v3-active-liquidity" | "v2-reserves";
  /** Raw liquidity (V3 uint128) or reserve0 (V2). Never compare across different DEXes. */
  liquidityMetric0: bigint;
  /** Reserve1 (V2) or sqrtPriceX96 (V3). */
  liquidityMetric1: bigint;
  /** Effective token0 depth in token0 base units (V2 constant-product reserve0; V3 screening APPROXIMATION ONLY). */
  effectiveReserve0?: bigint;
  /** Effective token1 depth in token1 base units (V2 constant-product reserve1; V3 screening APPROXIMATION ONLY). */
  effectiveReserve1?: bigint;
  /** Mathematical single-tick V3 virtual reserve x_v = L * 2^96 / sqrtPriceX96 (NOT real token balance). */
  v3VirtualReserve0?: bigint;
  /** Mathematical single-tick V3 virtual reserve y_v = L * sqrtPriceX96 / 2^96 (NOT real token balance). */
  v3VirtualReserve1?: bigint;
  /** Uniswap V3 current tick from slot0(). */
  v3Tick?: number;
  /** Uniswap V3 pool tickSpacing grid parameter (NOT an initialized liquidity boundary). */
  v3TickSpacing?: number;
  /** Nearest initialized tick <= currentTick discovered via tickBitmap(), if any in inspected words. */
  v3InitializedTickLower?: number;
  /** Nearest initialized tick > currentTick discovered via tickBitmap(), if any in inspected words. */
  v3InitializedTickUpper?: number;
  /** Active band token0 capacity (bounded by initialized tick when bitmap read succeeds, else grid/window approximation). */
  v3ActiveRangeToken0Capacity?: bigint;
  /** Active band token1 capacity (bounded by initialized tick when bitmap read succeeds, else grid/window approximation). */
  v3ActiveRangeToken1Capacity?: bigint;
  /** Bounded multi-tick token0 capacity accumulated across initialized ticks via tickBitmap() + ticks.liquidityNet. */
  v3MultiTickToken0Capacity?: bigint;
  /** Bounded multi-tick token1 capacity accumulated across initialized ticks via tickBitmap() + ticks.liquidityNet. */
  v3MultiTickToken1Capacity?: bigint;
  /** Records exact source of V3 depth calculation so approximations are never confused with exact reserves. */
  v3DepthBasis?: "bitmap-multi-tick" | "bitmap-window-approximation" | "grid-spacing-approximation";
  /** Number of initialized ticks inspected via tickBitmap() + ticks() during pool discovery. */
  v3BitmapTicksInspected?: number;
  /** Explicitly flags whether reserve numbers are concentrated-liquidity approximations rather than constant-product depth. */
  liquidityApproximationNote?: string;
  /** True when normalized depth is an approximation (e.g. V3 concentrated liquidity), false for V2 exact reserves. */
  isDepthApproximation?: boolean;
  /** Exact normalized depth basis used during pool ranking. */
  normalizedDepthBasis?: "v2-reserves" | "v3-bitmap-multi-tick" | "v3-active-band" | "v3-virtual-reserves";
  /** Normalized approximate bottleneck USD depth scaled by 1e18 (screening hint only, never authoritative depth). */
  normalizedDepthUsdWad?: bigint;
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
  /** Number of initialized tick boundaries crossed during Uniswap V3 QuoterV2 simulation. */
  v3InitializedTicksCrossed?: number;
  /** Post-swap sqrtPriceX96 returned by Uniswap V3 QuoterV2. */
  v3SqrtPriceX96After?: bigint;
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
