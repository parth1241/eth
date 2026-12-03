import type { Address } from "viem";
import type { TokenConfig } from "../config/tokens.js";
import type { VerifiedPool } from "../providers/types.js";

const WAD = 10n ** 18n;

export function integerSqrt(value: bigint): bigint {
  if (value < 0n) throw new Error("Square root of negative number");
  if (value < 2n) return value;
  let x = value;
  let y = (x + 1n) >> 1n;
  while (y < x) {
    x = y;
    y = (x + value / x) >> 1n;
  }
  return x;
}

/** Normalizes raw token base units into 18-decimal WAD units using pure bigint arithmetic. */
export function normalizeTokenAmountWad(amount: bigint, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new Error(`Invalid token decimals: ${decimals}`);
  }
  if (decimals === 18) return amount;
  return (amount * WAD) / 10n ** BigInt(decimals);
}

function resolveEffectiveReserves(pool: VerifiedPool): { r0: bigint; r1: bigint } {
  if (pool.effectiveReserve0 !== undefined && pool.effectiveReserve1 !== undefined) {
    return { r0: pool.effectiveReserve0, r1: pool.effectiveReserve1 };
  }
  // Fallback ONLY for legacy/mock V2 pools with explicit reserve0/reserve1;
  // for V3 without slot0 virtual reserves, return 0n rather than treating L as token0 units.
  if (pool.dex === "uniswap-v2" && pool.liquidityMetric1 > 0n) {
    return { r0: pool.liquidityMetric0, r1: pool.liquidityMetric1 };
  }
  return { r0: 0n, r1: 0n };
}

/**
 * Computes a dimensionally consistent depth score (USD WAD when Chainlink token prices are
 * supplied, or decimal-normalized geometric reserve depth otherwise).
 * Never compares raw Uniswap V2 reserves directly with raw Uniswap V3 liquidity values.
 */
export function computePoolNormalizedDepth(
  pool: VerifiedPool,
  tokensByAddress: ReadonlyMap<string, TokenConfig>,
  tokenUsdPricesWad?: ReadonlyMap<string, bigint>
): { depthUsdWad?: bigint; rankingScoreWad: bigint } {
  if (pool.normalizedDepthUsdWad !== undefined) {
    return {
      depthUsdWad: pool.normalizedDepthUsdWad,
      rankingScoreWad: pool.normalizedDepthUsdWad
    };
  }

  const t0 = tokensByAddress.get(pool.token0.toLowerCase());
  const t1 = tokensByAddress.get(pool.token1.toLowerCase());
  if (!t0 || !t1) {
    return { rankingScoreWad: 0n };
  }

  const { r0, r1 } = resolveEffectiveReserves(pool);
  if (r0 <= 0n || r1 <= 0n) {
    return { rankingScoreWad: 0n };
  }

  const usd0Price = tokenUsdPricesWad?.get(pool.token0.toLowerCase());
  const usd1Price = tokenUsdPricesWad?.get(pool.token1.toLowerCase());

  if (usd0Price !== undefined && usd1Price !== undefined && usd0Price > 0n && usd1Price > 0n) {
    const side0UsdWad = (r0 * usd0Price) / 10n ** BigInt(t0.decimals);
    const side1UsdWad = (r1 * usd1Price) / 10n ** BigInt(t1.decimals);
    const bottleneckUsdWad = 2n * (side0UsdWad < side1UsdWad ? side0UsdWad : side1UsdWad);
    return {
      depthUsdWad: bottleneckUsdWad,
      rankingScoreWad: bottleneckUsdWad
    };
  }

  // Fallback without USD feeds: geometric mean of decimal-normalized reserves in WAD.
  const norm0Wad = normalizeTokenAmountWad(r0, t0.decimals);
  const norm1Wad = normalizeTokenAmountWad(r1, t1.decimals);
  return {
    rankingScoreWad: integerSqrt(norm0Wad * norm1Wad)
  };
}

/**
 * Enriches verified pools with normalized depth and sorts pools descending by normalized depth.
 */
export function rankPoolsByNormalizedDepth(
  pools: readonly VerifiedPool[],
  tokens: readonly TokenConfig[],
  tokenUsdPricesWad?: ReadonlyMap<string, bigint>
): VerifiedPool[] {
  const tokensByAddress = new Map<string, TokenConfig>(
    tokens.map((t) => [t.address.toLowerCase(), t])
  );

  const scored = pools.map((pool) => {
    const { depthUsdWad, rankingScoreWad } = computePoolNormalizedDepth(
      pool,
      tokensByAddress,
      tokenUsdPricesWad
    );
    const enriched: VerifiedPool = {
      ...pool,
      ...(depthUsdWad !== undefined ? { normalizedDepthUsdWad: depthUsdWad } : {})
    };
    return { pool: enriched, score: rankingScoreWad };
  });

  scored.sort((a, b) => {
    if (a.score === b.score) {
      return a.pool.poolAddress.toLowerCase().localeCompare(b.pool.poolAddress.toLowerCase());
    }
    return b.score > a.score ? 1 : -1;
  });

  return scored.map((item) => item.pool);
}

export function buildTokenMap(tokens: readonly TokenConfig[]): Map<string, TokenConfig> {
  return new Map<string, TokenConfig>(
    tokens.map((t) => [t.address.toLowerCase() as Address, t])
  );
}
