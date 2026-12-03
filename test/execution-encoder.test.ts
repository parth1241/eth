import { describe, expect, it } from "vitest";
import type { PublicClient } from "viem";
import { ethereum } from "../src/config/ethereum.js";
import { canonicalProtocols } from "../src/config/protocols.js";
import { compileSimulationReceiver } from "../src/execution/compiler.js";
import {
  estimateCalibratedRouteGas,
  estimateFullRouteSimulationGas
} from "../src/execution/gasEstimator.js";
import {
  encodeRouteSimulationCall,
  simulateEncodedRouteCall
} from "../src/execution/routeEncoder.js";
import type { RouteQuoteRecord } from "../src/providers/types.js";

const sampleQuote: RouteQuoteRecord = {
  chainId: 1,
  blockNumber: 21_000_000n,
  blockTimestampSec: 1_730_000_000n,
  quotedAtMs: 100_000,
  routeId: "cross:USDC->WETH->USDC",
  routeKind: "cross-dex",
  borrowAsset: ethereum.usdc,
  amountIn: 100_000_000n,
  amountOut: 101_000_000n,
  minAmountOut: 100_500_000n,
  slippageBps: 50n,
  poolFeeIncludedInOutput: true,
  totalGasEstimate: 350_000n,
  legs: [
    {
      chainId: 1,
      blockNumber: 21_000_000n,
      blockTimestampSec: 1_730_000_000n,
      quotedAtMs: 100_000,
      routeId: "cross:USDC->WETH->USDC",
      legIndex: 0,
      dex: "uniswap-v3",
      poolAddress: "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640",
      routerAddress: canonicalProtocols.uniswapV3.swapRouter02,
      tokenIn: ethereum.usdc,
      tokenOut: canonicalProtocols.weth9,
      amountIn: 100_000_000n,
      amountOut: 33_000_000_000_000_000n,
      minAmountOut: 32_835_000_000_000_000n,
      slippageBps: 50n,
      poolFeeIncludedInOutput: true,
      feeTierPpm: 500,
      feeBps: 5,
      gasEstimate: 140_000n
    },
    {
      chainId: 1,
      blockNumber: 21_000_000n,
      blockTimestampSec: 1_730_000_000n,
      quotedAtMs: 100_000,
      routeId: "cross:USDC->WETH->USDC",
      legIndex: 1,
      dex: "uniswap-v2",
      poolAddress: "0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc",
      routerAddress: canonicalProtocols.uniswapV2.router02,
      tokenIn: canonicalProtocols.weth9,
      tokenOut: ethereum.usdc,
      amountIn: 33_000_000_000_000_000n,
      amountOut: 101_000_000n,
      minAmountOut: 100_495_000n,
      slippageBps: 50n,
      poolFeeIncludedInOutput: true,
      feeBps: 30,
      gasEstimate: 110_000n
    }
  ]
};

describe("Solidity receiver compiler & typed route encoder", () => {
  it("compiles FlashArbSimulationReceiver.sol with non-arbitrary typed entrypoints", () => {
    const compiled = compileSimulationReceiver();
    expect(compiled.bytecode.startsWith("0x")).toBe(true);
    expect(compiled.bytecode.length).toBeGreaterThan(200);
    const fnNames = compiled.abi
      .filter((entry) => entry.type === "function")
      .map((entry) => entry.name);
    expect(fnNames).toContain("simulateFlashLoanArbitrage");
    expect(fnNames).toContain("executeOperation");
  });

  it("encodes valid typed simulation calldata and rejects stale or unallowlisted inputs", () => {
    const { abi } = compileSimulationReceiver();
    const encoded = encodeRouteSimulationCall({
      quote: sampleQuote,
      minProfit: 100_000n,
      receiverAbi: abi,
      nowMs: 105_000,
      maxQuoteAgeMs: 15_000
    });

    expect(encoded.steps).toHaveLength(2);
    expect(encoded.steps[0]!.dexKind).toBe(0);
    expect(encoded.steps[1]!.dexKind).toBe(1);
    expect(encoded.calldata.startsWith("0x")).toBe(true);

    expect(() =>
      encodeRouteSimulationCall({
        quote: sampleQuote,
        minProfit: 100_000n,
        receiverAbi: abi,
        nowMs: 200_000,
        maxQuoteAgeMs: 15_000
      })
    ).toThrow("stale");

    expect(() =>
      encodeRouteSimulationCall({
        quote: {
          ...sampleQuote,
          legs: [
            {
              ...sampleQuote.legs[0]!,
              routerAddress: "0x000000000000000000000000000000000000dEaD"
            },
            sampleQuote.legs[1]!
          ]
        },
        minProfit: 100_000n,
        receiverAbi: abi,
        nowMs: 105_000
      })
    ).toThrow("Unverified Uniswap V3 router");
  });

  it("refuses receiver simulation on chainId 1 and supports calibrated vs eth_estimateGas gas estimation", async () => {
    const { abi } = compileSimulationReceiver();
    const encoded = encodeRouteSimulationCall({
      quote: sampleQuote,
      minProfit: 100_000n,
      receiverAbi: abi,
      nowMs: 105_000
    });

    const mainnetClient = {
      getChainId: async () => 1,
      call: async () => ({ data: "0x" })
    } as unknown as PublicClient;

    await expect(
      simulateEncodedRouteCall(
        mainnetClient,
        "0x1111111111111111111111111111111111111111",
        "0x2222222222222222222222222222222222222222",
        encoded
      )
    ).rejects.toThrow("Wrong chain: expected 31337, received 1");

    const calibrated = estimateCalibratedRouteGas(sampleQuote.legs, encoded.calldata);
    expect(calibrated).toBeGreaterThan(500_000n);

    const mockSimClient = {
      estimateGas: async () => 420_000n
    } as unknown as PublicClient;

    const measured = await estimateFullRouteSimulationGas({
      routeQuote: sampleQuote,
      client: mockSimClient,
      simulationTarget: {
        receiverAddress: "0x1111111111111111111111111111111111111111",
        ownerAddress: "0x2222222222222222222222222222222222222222",
        receiverAbi: abi
      },
      nowMs: 105_000
    });
    expect(measured.source).toBe("eth_estimateGas");
    expect(measured.measuredGas).toBe(420_000n);
    expect(measured.gasUnits).toBe(441_000n);
  });
});
