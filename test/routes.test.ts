import { describe, expect, it } from "vitest";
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

describe("validateRoute", () => {
  it("accepts a valid triangular cycle", () => expect(validateRoute(triangular)).toEqual([]));
  it("rejects broken continuity", () => {
    const broken: CandidateRoute = { ...triangular, legs: [triangular.legs[0]!, { ...triangular.legs[1]!, tokenIn: "0x4444444444444444444444444444444444444444" }, triangular.legs[2]!] };
    expect(validateRoute(broken)).toContain("leg 0 output does not match next leg input");
  });
});
