import { describe, expect, it } from "vitest";
import { ethereum } from "../src/config/ethereum.js";
import { canonicalProtocols } from "../src/config/protocols.js";
import { tokens } from "../src/config/tokens.js";
import type { VerifiedPool } from "../src/providers/types.js";
import { discoverCandidateRoutes } from "../src/scanner/discovery.js";
import { validateRoute, type CandidateRoute } from "../src/scanner/routes.js";

const triangular: CandidateRoute = {
  id: "usdc-weth-dai-usdc",
  kind: "triangular",
  enabled: true,
  legs: [
    { dex: "uniswap-v3", tokenIn: "0x1111111111111111111111111111111111111111", tokenOut: "0x2222222222222222222222222222222222222222", poolOrRouteId: "pool-a" },
    { dex: "curve", tokenIn: "0x2222222222222222222222222222222222222222", tokenOut: "0x3333333333333333333333333333333333333333", poolOrRouteId: "pool-b" },
    { dex: "uniswap-v3", tokenIn: "0x3333333333333333333333333333333333333333", tokenOut: "0x1111111111111111111111111111111111111111", poolOrRouteId: "pool-c" }
  ]
};

const dai = tokens.find((t) => t.symbol === "DAI")!.address;

const samplePools: VerifiedPool[] = [
  {
    dex: "uniswap-v3",
    poolAddress: "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640",
    factory: canonicalProtocols.uniswapV3.factory,
    routerAddress: canonicalProtocols.uniswapV3.swapRouter02,
    token0: ethereum.usdc,
    token1: canonicalProtocols.weth9,
    feeTierPpm: 500,
    feeBps: 5,
    rawLiquidityMetricKind: "v3-active-liquidity",
    liquidityMetric0: 1_000_000n,
    liquidityMetric1: 1n,
    effectiveReserve0: 5_000_000_000_000n,
    effectiveReserve1: 1_666n * 10n ** 18n,
    blockNumber: 21_000_000n
  },
  {
    dex: "uniswap-v2",
    poolAddress: "0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc",
    factory: canonicalProtocols.uniswapV2.factory,
    routerAddress: canonicalProtocols.uniswapV2.router02,
    token0: ethereum.usdc,
    token1: canonicalProtocols.weth9,
    feeBps: 30,
    rawLiquidityMetricKind: "v2-reserves",
    liquidityMetric0: 900_000_000_000n,
    liquidityMetric1: 300n * 10n ** 18n,
    effectiveReserve0: 900_000_000_000n,
    effectiveReserve1: 300n * 10n ** 18n,
    blockNumber: 21_000_000n
  },
  {
    dex: "uniswap-v3",
    poolAddress: "0xC2e9F25Be6257c210d7Adf0D4Cd6E3E881ba25f8",
    factory: canonicalProtocols.uniswapV3.factory,
    routerAddress: canonicalProtocols.uniswapV3.swapRouter02,
    token0: dai,
    token1: canonicalProtocols.weth9,
    feeTierPpm: 3000,
    feeBps: 30,
    rawLiquidityMetricKind: "v3-active-liquidity",
    liquidityMetric0: 800_000n,
    liquidityMetric1: 1n,
    effectiveReserve0: 800_000n * 10n ** 18n,
    effectiveReserve1: 266n * 10n ** 18n,
    blockNumber: 21_000_000n
  },
  {
    dex: "uniswap-v3",
    poolAddress: "0x5777d92f208679DB4b9778590Fa3CAB3aC9e2168",
    factory: canonicalProtocols.uniswapV3.factory,
    routerAddress: canonicalProtocols.uniswapV3.swapRouter02,
    token0: dai,
    token1: ethereum.usdc,
    feeTierPpm: 100,
    feeBps: 1,
    rawLiquidityMetricKind: "v3-active-liquidity",
    liquidityMetric0: 700_000n,
    liquidityMetric1: 1n,
    effectiveReserve0: 700_000n * 10n ** 18n,
    effectiveReserve1: 700_000_000_000n,
    blockNumber: 21_000_000n
  }
];

describe("validateRoute & bounded discovery", () => {
  it("accepts a valid triangular cycle", () => expect(validateRoute(triangular)).toEqual([]));

  it("rejects broken continuity", () => {
    const broken: CandidateRoute = { ...triangular, legs: [triangular.legs[0]!, { ...triangular.legs[1]!, tokenIn: "0x4444444444444444444444444444444444444444" }, triangular.legs[2]!] };
    expect(validateRoute(broken)).toContain("leg 0 output does not match next leg input");
  });

  it("discovers bounded cross-DEX and 3-leg triangular routes from verified pools", () => {
    const routes = discoverCandidateRoutes({
      borrowAsset: ethereum.usdc,
      tokens,
      verifiedPools: samplePools,
      bounds: {
        maxPoolsPerPair: 4,
        maxCrossDexRoutes: 2,
        maxTriangularRoutes: 2,
        requireDistinctDexForCrossDex: true
      }
    });

    const cross = routes.filter((r) => r.kind === "cross-dex");
    const tri = routes.filter((r) => r.kind === "triangular");
    expect(cross).toHaveLength(2);
    expect(tri).toHaveLength(2);
    for (const r of routes) {
      expect(validateRoute(r)).toEqual([]);
    }
  });

  it("considers all four Uniswap V3 fee tiers without prematurely dropping lower-liquidity tiers", () => {
    const allFourV3Pools: VerifiedPool[] = [
      ...samplePools,
      {
        dex: "uniswap-v3",
        poolAddress: "0xE0554a476A092703abdB3Ef35c80e0D76d32939F",
        factory: canonicalProtocols.uniswapV3.factory,
        routerAddress: canonicalProtocols.uniswapV3.swapRouter02,
        token0: ethereum.usdc,
        token1: canonicalProtocols.weth9,
        feeTierPpm: 100,
        feeBps: 1,
        rawLiquidityMetricKind: "v3-active-liquidity",
        liquidityMetric0: 100n,
        liquidityMetric1: 1n,
        effectiveReserve0: 50_000_000_000n,
        effectiveReserve1: 16n * 10n ** 18n,
        blockNumber: 21_000_000n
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
        rawLiquidityMetricKind: "v3-active-liquidity",
        liquidityMetric0: 900_000n,
        liquidityMetric1: 1n,
        effectiveReserve0: 4_000_000_000_000n,
        effectiveReserve1: 1_333n * 10n ** 18n,
        blockNumber: 21_000_000n
      },
      {
        dex: "uniswap-v3",
        poolAddress: "0x7BeA39867e4169DBe237d55C8242a8f2fcDcc387",
        factory: canonicalProtocols.uniswapV3.factory,
        routerAddress: canonicalProtocols.uniswapV3.swapRouter02,
        token0: ethereum.usdc,
        token1: canonicalProtocols.weth9,
        feeTierPpm: 10000,
        feeBps: 100,
        rawLiquidityMetricKind: "v3-active-liquidity",
        liquidityMetric0: 50n,
        liquidityMetric1: 1n,
        effectiveReserve0: 10_000_000_000n,
        effectiveReserve1: 3n * 10n ** 18n,
        blockNumber: 21_000_000n
      }
    ];

    const routes = discoverCandidateRoutes({
      borrowAsset: ethereum.usdc,
      tokens,
      verifiedPools: allFourV3Pools
    });

    const wethCrossRoutes = routes.filter((r) => r.kind === "cross-dex" && r.id.includes("WETH"));
    expect(wethCrossRoutes.some((r) => r.id.includes("uniswap-v3:100"))).toBe(true);
    expect(wethCrossRoutes.some((r) => r.id.includes("uniswap-v3:500"))).toBe(true);
    expect(wethCrossRoutes.some((r) => r.id.includes("uniswap-v3:3000"))).toBe(true);
    expect(wethCrossRoutes.some((r) => r.id.includes("uniswap-v3:10000"))).toBe(true);
    expect(wethCrossRoutes.some((r) => r.id.includes("uniswap-v2"))).toBe(true);
  });
});
