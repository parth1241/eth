import type { Address, PublicClient } from "viem";
import { describe, expect, it } from "vitest";
import { ethereum } from "../src/config/ethereum.js";
import { canonicalProtocols } from "../src/config/protocols.js";
import { uniswapV2Provider } from "../src/providers/uniswap-v2.js";
import { uniswapV3Provider } from "../src/providers/uniswap-v3.js";
import { ZERO_ADDRESS } from "../src/providers/verify.js";

const V3_POOL_500: Address = "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640";
const V2_PAIR: Address = "0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc";

function createMockDexClient(overrides: Partial<{
  v3QuoterFactory: Address;
  v2RouterFactory: Address;
  v3Liquidity: bigint;
  v3QuoteOut: bigint;
  v2QuoteOut: bigint;
}> = {}): PublicClient {
  return {
    getChainId: async () => 1,
    getCode: async () => "0x60806040",
    readContract: async ({
      address,
      functionName,
      args
    }: {
      address: Address;
      functionName: string;
      args?: readonly unknown[];
    }) => {
      if (address.toLowerCase() === canonicalProtocols.uniswapV3.quoterV2.toLowerCase()) {
        if (functionName === "factory") return overrides.v3QuoterFactory ?? canonicalProtocols.uniswapV3.factory;
        if (functionName === "WETH9") return canonicalProtocols.weth9;
      }
      if (address.toLowerCase() === canonicalProtocols.uniswapV3.swapRouter02.toLowerCase()) {
        if (functionName === "factory") return canonicalProtocols.uniswapV3.factory;
        if (functionName === "WETH9") return canonicalProtocols.weth9;
      }
      if (address.toLowerCase() === canonicalProtocols.uniswapV3.factory.toLowerCase() && functionName === "getPool") {
        const fee = Number(args?.[2]);
        return fee === 500 ? V3_POOL_500 : ZERO_ADDRESS;
      }
      if (address.toLowerCase() === V3_POOL_500.toLowerCase()) {
        if (functionName === "factory") return canonicalProtocols.uniswapV3.factory;
        if (functionName === "token0") return ethereum.usdc;
        if (functionName === "token1") return canonicalProtocols.weth9;
        if (functionName === "fee") return 500;
        if (functionName === "liquidity") return overrides.v3Liquidity ?? 1_000_000_000_000_000_000n;
        if (functionName === "slot0") {
          // sqrtPriceX96 corresponding to ~3000 USDC/WETH (roughly 2^96 * 1e6 / sqrt(3000e18))
          return [1_446_000_000_000_000_000_000_000n, 196_000, 0, 1, 1, 0, true];
        }
      }

      if (address.toLowerCase() === canonicalProtocols.uniswapV2.router02.toLowerCase()) {
        if (functionName === "factory") return overrides.v2RouterFactory ?? canonicalProtocols.uniswapV2.factory;
        if (functionName === "WETH") return canonicalProtocols.weth9;
        if (functionName === "getAmountsOut") {
          const amountIn = args?.[0] as bigint;
          return [amountIn, overrides.v2QuoteOut ?? 99_900_000n];
        }
      }
      if (address.toLowerCase() === canonicalProtocols.uniswapV2.factory.toLowerCase() && functionName === "getPair") {
        return V2_PAIR;
      }
      if (address.toLowerCase() === V2_PAIR.toLowerCase()) {
        if (functionName === "factory") return canonicalProtocols.uniswapV2.factory;
        if (functionName === "token0") return ethereum.usdc;
        if (functionName === "token1") return canonicalProtocols.weth9;
        if (functionName === "getReserves") return [10_000_000_000_000n, 3_000n * 10n ** 18n, 1_730_000_000];
      }
      throw new Error(`Unexpected readContract ${address} ${functionName}`);
    },
    simulateContract: async () => ({
      result: [overrides.v3QuoteOut ?? 30n * 10n ** 18n, 0n, 1, 142_000n]
    })
  } as unknown as PublicClient;
}

describe("DEX adapters (Uniswap V3 & V2)", () => {
  it("verifies canonical Uniswap V3 and V2 deployments and rejects mismatches", async () => {
    const client = createMockDexClient();
    const v3Dep = await uniswapV3Provider.verifyDeployment(client, 21_000_000n);
    const v2Dep = await uniswapV2Provider.verifyDeployment(client, 21_000_000n);
    expect(v3Dep.router).toBe(canonicalProtocols.uniswapV3.swapRouter02);
    expect(v2Dep.router).toBe(canonicalProtocols.uniswapV2.router02);

    await expect(
      uniswapV3Provider.verifyDeployment(
        createMockDexClient({ v3QuoterFactory: "0x000000000000000000000000000000000000dead" }),
        21_000_000n
      )
    ).rejects.toThrow("QuoterV2 factory mismatch");

    await expect(
      uniswapV2Provider.verifyDeployment(
        createMockDexClient({ v2RouterFactory: "0x000000000000000000000000000000000000dead" }),
        21_000_000n
      )
    ).rejects.toThrow("UniswapV2Router02 factory mismatch");
  });

  it("discovers only verified non-empty pools and produces fee-inclusive quote records", async () => {
    const client = createMockDexClient();
    const v3Pools = await uniswapV3Provider.discoverPools(client, ethereum.usdc, canonicalProtocols.weth9, 21_000_000n);
    expect(v3Pools).toHaveLength(1);
    expect(v3Pools[0]!.poolAddress).toBe(V3_POOL_500);

    const zeroLiqPools = await uniswapV3Provider.discoverPools(
      createMockDexClient({ v3Liquidity: 0n }),
      ethereum.usdc,
      canonicalProtocols.weth9,
      21_000_000n
    );
    expect(zeroLiqPools).toHaveLength(0);

    const v3Quote = await uniswapV3Provider.quoteExactInput(client, v3Pools[0]!, {
      routeId: "test-route",
      legIndex: 0,
      tokenIn: ethereum.usdc,
      tokenOut: canonicalProtocols.weth9,
      amountIn: 100_000_000_000n,
      blockNumber: 21_000_000n,
      blockTimestampSec: 1_730_000_000n,
      slippageBps: 50n,
      nowMs: 1_730_000_000_000
    });

    expect(v3Quote.poolFeeIncludedInOutput).toBe(true);
    expect(v3Quote.blockNumber).toBe(21_000_000n);
    expect(v3Quote.minAmountOut).toBe((v3Quote.amountOut * 9_950n) / 10_000n);
    expect(v3Quote.gasEstimate).toBe(142_000n);

    const v2Pools = await uniswapV2Provider.discoverPools(client, ethereum.usdc, canonicalProtocols.weth9, 21_000_000n);
    expect(v2Pools).toHaveLength(1);
    const v2Quote = await uniswapV2Provider.quoteExactInput(client, v2Pools[0]!, {
      routeId: "test-route",
      legIndex: 1,
      tokenIn: canonicalProtocols.weth9,
      tokenOut: ethereum.usdc,
      amountIn: 30n * 10n ** 18n,
      blockNumber: 21_000_000n,
      blockTimestampSec: 1_730_000_000n,
      slippageBps: 50n,
      nowMs: 1_730_000_000_000
    });
    expect(v2Quote.poolFeeIncludedInOutput).toBe(true);
    expect(v2Quote.feeBps).toBe(30);
  });
});
