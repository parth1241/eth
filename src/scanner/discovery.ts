import type { Address } from "viem";
import type { TokenConfig } from "../config/tokens.js";
import type { VerifiedPool } from "../providers/types.js";
import { addressesEqual } from "../providers/verify.js";
import { validateRoute, type CandidateRoute, type SwapLeg } from "./routes.js";
import { rankPoolsByNormalizedDepth } from "./poolRanking.js";

export interface RouteDiscoveryBounds {
  maxPoolsPerPair: number;
  maxCrossDexRoutes: number;
  maxTriangularRoutes: number;
  requireDistinctDexForCrossDex: boolean;
}

export const DEFAULT_DISCOVERY_BOUNDS: RouteDiscoveryBounds = {
  maxPoolsPerPair: 4,
  maxCrossDexRoutes: 32,
  maxTriangularRoutes: 24,
  requireDistinctDexForCrossDex: true
};

export interface RouteDiscoveryParams {
  borrowAsset: Address;
  tokens: readonly TokenConfig[];
  verifiedPools: readonly VerifiedPool[];
  tokenUsdPricesWad?: ReadonlyMap<string, bigint>;
  bounds?: Partial<RouteDiscoveryBounds>;
}

function pairKey(tokenA: Address, tokenB: Address): string {
  const a = tokenA.toLowerCase();
  const b = tokenB.toLowerCase();
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

function poolMatchesTokens(pool: VerifiedPool, tokenA: Address, tokenB: Address): boolean {
  return (
    (addressesEqual(pool.token0, tokenA) && addressesEqual(pool.token1, tokenB)) ||
    (addressesEqual(pool.token0, tokenB) && addressesEqual(pool.token1, tokenA))
  );
}

function toSwapLeg(pool: VerifiedPool, tokenIn: Address, tokenOut: Address): SwapLeg {
  const leg: SwapLeg = {
    dex: pool.dex,
    tokenIn,
    tokenOut,
    poolOrRouteId: pool.poolAddress,
    routerAddress: pool.routerAddress
  };
  if (pool.feeTierPpm !== undefined) {
    leg.feeTierPpm = pool.feeTierPpm;
  }
  return leg;
}

function poolTag(pool: VerifiedPool): string {
  return pool.feeTierPpm !== undefined ? `${pool.dex}:${pool.feeTierPpm}` : pool.dex;
}

/**
 * Discovers bounded 2-leg cross-DEX and 3-leg triangular candidate routes
 * strictly from verified on-chain pools.
 */
export function discoverCandidateRoutes(params: RouteDiscoveryParams): CandidateRoute[] {
  const bounds: RouteDiscoveryBounds = {
    ...DEFAULT_DISCOVERY_BOUNDS,
    ...params.bounds
  };
  if (bounds.maxPoolsPerPair <= 0 || bounds.maxCrossDexRoutes < 0 || bounds.maxTriangularRoutes < 0) {
    throw new Error("Invalid route discovery bounds");
  }

  const enabledTokens = params.tokens.filter((t) => t.enabledForScanning);
  const symbolByAddress = new Map<string, string>(
    enabledTokens.map((t) => [t.address.toLowerCase(), t.symbol])
  );
  const sym = (addr: Address) => symbolByAddress.get(addr.toLowerCase()) ?? addr.slice(0, 8);

  const borrowToken = enabledTokens.find((t) => addressesEqual(t.address, params.borrowAsset));
  if (!borrowToken) {
    throw new Error(`Borrow asset ${params.borrowAsset} is not enabled for scanning`);
  }

  // Group verified pools by canonical pair key, keeping top maxPoolsPerPair PER DEX
  // ranked by normalized token/USD depth (never raw V2 reserves vs V3 active liquidity).
  const poolsByPairAndDex = new Map<string, Map<string, VerifiedPool[]>>();
  for (const pool of params.verifiedPools) {
    const key = pairKey(pool.token0, pool.token1);
    let byDex = poolsByPairAndDex.get(key);
    if (!byDex) {
      byDex = new Map<string, VerifiedPool[]>();
      poolsByPairAndDex.set(key, byDex);
    }
    const dexList = byDex.get(pool.dex) ?? [];
    dexList.push(pool);
    byDex.set(pool.dex, dexList);
  }

  const poolsByPair = new Map<string, VerifiedPool[]>();
  for (const [key, byDex] of poolsByPairAndDex.entries()) {
    const selected: VerifiedPool[] = [];
    for (const dexList of byDex.values()) {
      const ranked = rankPoolsByNormalizedDepth(
        dexList,
        enabledTokens,
        params.tokenUsdPricesWad
      );
      selected.push(...ranked.slice(0, bounds.maxPoolsPerPair));
    }
    poolsByPair.set(
      key,
      rankPoolsByNormalizedDepth(selected, enabledTokens, params.tokenUsdPricesWad)
    );
  }

  const getPools = (a: Address, b: Address): VerifiedPool[] =>
    (poolsByPair.get(pairKey(a, b)) ?? []).filter((p) => poolMatchesTokens(p, a, b));

  const routes: CandidateRoute[] = [];
  const intermediateTokens = enabledTokens.filter((t) => !addressesEqual(t.address, borrowToken.address));

  // 1. Bounded 2-leg cross-DEX routes: borrow -> mid -> borrow
  let crossCount = 0;
  outerCross: for (const mid of intermediateTokens) {
    const leg0Pools = getPools(borrowToken.address, mid.address);
    const leg1Pools = getPools(mid.address, borrowToken.address);
    for (const p0 of leg0Pools) {
      for (const p1 of leg1Pools) {
        if (crossCount >= bounds.maxCrossDexRoutes) break outerCross;
        if (addressesEqual(p0.poolAddress, p1.poolAddress)) continue;
        if (bounds.requireDistinctDexForCrossDex && p0.dex === p1.dex) continue;

        const candidate: CandidateRoute = {
          id: `cross:${sym(borrowToken.address)}->${mid.symbol}(${poolTag(p0)})->${sym(borrowToken.address)}(${poolTag(p1)})`,
          kind: "cross-dex",
          enabled: true,
          legs: [
            toSwapLeg(p0, borrowToken.address, mid.address),
            toSwapLeg(p1, mid.address, borrowToken.address)
          ]
        };
        if (validateRoute(candidate).length === 0) {
          routes.push(candidate);
          crossCount++;
        }
      }
    }
  }

  // 2. Bounded 3-leg triangular routes: borrow -> mid1 -> mid2 -> borrow.
  //    Order index combinations by minimal combined rank sum so all fee tiers / DEXes get represented
  //    within maxTriangularRoutes instead of exhausting the cap on a single leg-0 pool.
  let triCount = 0;
  const triCandidates: Array<{ rankSum: number; route: CandidateRoute }> = [];
  for (const mid1 of intermediateTokens) {
    for (const mid2 of intermediateTokens) {
      if (addressesEqual(mid1.address, mid2.address)) continue;
      const pools0 = getPools(borrowToken.address, mid1.address);
      const pools1 = getPools(mid1.address, mid2.address);
      const pools2 = getPools(mid2.address, borrowToken.address);

      for (let i0 = 0; i0 < pools0.length; i0++) {
        for (let i1 = 0; i1 < pools1.length; i1++) {
          for (let i2 = 0; i2 < pools2.length; i2++) {
            const p0 = pools0[i0]!;
            const p1 = pools1[i1]!;
            const p2 = pools2[i2]!;
            const candidate: CandidateRoute = {
              id: `tri:${sym(borrowToken.address)}->${mid1.symbol}(${poolTag(p0)})->${mid2.symbol}(${poolTag(p1)})->${sym(borrowToken.address)}(${poolTag(p2)})`,
              kind: "triangular",
              enabled: true,
              legs: [
                toSwapLeg(p0, borrowToken.address, mid1.address),
                toSwapLeg(p1, mid1.address, mid2.address),
                toSwapLeg(p2, mid2.address, borrowToken.address)
              ]
            };
            if (validateRoute(candidate).length === 0) {
              triCandidates.push({ rankSum: i0 + i1 + i2, route: candidate });
            }
          }
        }
      }
    }
  }
  triCandidates.sort((a, b) => a.rankSum - b.rankSum);
  for (const item of triCandidates) {
    if (triCount >= bounds.maxTriangularRoutes) break;
    routes.push(item.route);
    triCount++;
  }

  return routes;
}
