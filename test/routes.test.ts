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
    liquidityMetric0: 1_000_000n,
    liquidityMetric1: 0n,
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
    liquidityMetric0: 900_000n,
    liquidityMetric1: 300n,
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
    liquidityMetric0: 800_000n,
    liquidityMetric1: 0n,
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
    liquidityMetric0: 700_000n,
    liquidityMetric1: 0n,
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
        maxPoolsPerPair: 2,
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

  it("keeps pools per DEX so high V3 liquidity metrics never crowd out V2 pairs", () => {
    const poolsWithMultipleV3: VerifiedPool[] = [
      ...samplePools,
      {
        dex: "uniswap-v3",
        poolAddress: "0x8ad599c3A0ff1De082011EFDDc58f1908eb6e6D8",
        factory: canonicalProtocols.uniswapV3.factory,
        routerAddress: canonicalProtocols.uniswapV3.swapRouter02,
        token0: ethereum.usdc,
        token1: canonicalProtocols.weth9,
        feeTierPpm: 3000,
        feeBps: 30,
        liquidityMetric0: 1_500_000n,
        liquidityMetric1: 0n,
        blockNumber: 21_000_000n
      }
    ];
    const routes = discoverCandidateRoutes({
      borrowAsset: ethereum.usdc,
      tokens,
      verifiedPools: poolsWithMultipleV3,
      bounds: {
        maxPoolsPerPair: 2,
        maxCrossDexRoutes: 8,
        maxTriangularRoutes: 0,
        requireDistinctDexForCrossDex: true
      }
    });
    expect(routes.some((r) => r.id.includes("WETH") && r.id.includes("uniswap-v2"))).toBe(true);
  });
});
