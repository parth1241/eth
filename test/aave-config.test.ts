import type { Address, PublicClient } from "viem";
import { afterEach, describe, expect, it } from "vitest";
import { ethereum } from "../src/config/ethereum.js";
import { canonicalProtocols } from "../src/config/protocols.js";
import { assertSimulationSafety } from "../src/config/safety.js";
import { decodeAaveReserveFlags, inspectAaveReserve } from "../src/providers/aave.js";

const ATOKEN: Address = "0x98C23E9d8f34FEFb1B7BD6a91B7FF122F4e16F5c";

function createMockAaveClient(overrides: Partial<{
  chainId: number;
  resolvedPool: Address;
  aTokenAddress: Address;
  underlyingAsset: Address;
  premium: bigint;
  availableLiquidity: bigint;
  bitmap: bigint;
  missingCodeFor: Address;
}> = {}): PublicClient {
  const resolvedPool = overrides.resolvedPool ?? canonicalProtocols.aaveV3.pool;
  const aTokenAddress = overrides.aTokenAddress ?? ATOKEN;
  const underlyingAsset = overrides.underlyingAsset ?? ethereum.usdc;
  const bitmap = overrides.bitmap ?? ((1n << 56n) | (1n << 63n));

  return {
    getChainId: async () => overrides.chainId ?? 1,
    getBlockNumber: async () => 21_000_000n,
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({
      number: blockNumber,
      timestamp: 1_730_000_000n
    }),
    getCode: async ({ address }: { address: Address }) => {
      if (overrides.missingCodeFor && address.toLowerCase() === overrides.missingCodeFor.toLowerCase()) {
        return "0x";
      }
      return "0x60806040";
    },
    readContract: async ({
      address,
      functionName
    }: {
      address: Address;
      functionName: string;
    }) => {
      if (functionName === "getPool") return resolvedPool;
      if (functionName === "FLASHLOAN_PREMIUM_TOTAL") return overrides.premium ?? 5n;
      if (functionName === "getReserveData") {
        return {
          configuration: { data: bitmap },
          aTokenAddress
        };
      }
      if (functionName === "UNDERLYING_ASSET_ADDRESS") return underlyingAsset;
      if (functionName === "balanceOf" && address.toLowerCase() === ethereum.usdc.toLowerCase()) {
        return overrides.availableLiquidity ?? 50_000_000_000_000n;
      }
      throw new Error(`Unexpected readContract call: ${functionName}`);
    }
  } as unknown as PublicClient;
}

describe("Aave V3 reserve reader and safety guards", () => {
  const originalSim = process.env.SIMULATION_ONLY;
  const originalExec = process.env.EXECUTION_ENABLED;

  afterEach(() => {
    if (originalSim === undefined) delete process.env.SIMULATION_ONLY;
    else process.env.SIMULATION_ONLY = originalSim;
    if (originalExec === undefined) delete process.env.EXECUTION_ENABLED;
    else process.env.EXECUTION_ENABLED = originalExec;
  });

  it("decodes active, frozen, paused and flash-loan flags", () => {
    const flags = decodeAaveReserveFlags((1n << 56n) | (1n << 63n));
    expect(flags.reserveActive).toBe(true);
    expect(flags.reserveFrozen).toBe(false);
    expect(flags.reservePaused).toBe(false);
    expect(flags.flashLoanEnabled).toBe(true);
  });

  it("reads pinned Aave V3 reserve state and validates AddressesProvider + aToken underlying", async () => {
    const client = createMockAaveClient();
    const snapshot = await inspectAaveReserve(client, ethereum.usdc, 100_000_000_000n);
    expect(snapshot.chainId).toBe(1);
    expect(snapshot.blockNumber).toBe(21_000_000n);
    expect(snapshot.blockTimestampSec).toBe(1_730_000_000n);
    expect(snapshot.flashLoanPremiumBps).toBe(5n);
    expect(snapshot.isFlashLoanReady).toBe(true);
  });

  it("fails closed on wrong chain, provider mismatch, missing bytecode, or underlying mismatch", async () => {
    await expect(
      inspectAaveReserve(createMockAaveClient({ chainId: 11155111 }), ethereum.usdc, 1_000_000n)
    ).rejects.toThrow("Wrong chain");

    await expect(
      inspectAaveReserve(
        createMockAaveClient({ resolvedPool: "0x000000000000000000000000000000000000dead" }),
        ethereum.usdc,
        1_000_000n
      )
    ).rejects.toThrow("PoolAddressesProvider mismatch");

    await expect(
      inspectAaveReserve(
        createMockAaveClient({ missingCodeFor: canonicalProtocols.aaveV3.pool }),
        ethereum.usdc,
        1_000_000n
      )
    ).rejects.toThrow("no bytecode");

    await expect(
      inspectAaveReserve(
        createMockAaveClient({ underlyingAsset: canonicalProtocols.weth9 }),
        ethereum.usdc,
        1_000_000n
      )
    ).rejects.toThrow("aToken underlying mismatch");
  });

  it("fails closed when SIMULATION_ONLY or EXECUTION_ENABLED contradicts safety boundary", () => {
    process.env.SIMULATION_ONLY = "false";
    expect(() => assertSimulationSafety()).toThrow("SIMULATION_ONLY");
    delete process.env.SIMULATION_ONLY;

    process.env.EXECUTION_ENABLED = "true";
    expect(() => assertSimulationSafety()).toThrow("EXECUTION_ENABLED");
  });
});
