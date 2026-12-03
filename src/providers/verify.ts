import type { Address, PublicClient } from "viem";
import { ethereum } from "../config/ethereum.js";

export const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";

export function addressesEqual(a: Address, b: Address): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export function isZeroAddress(address: Address): boolean {
  return addressesEqual(address, ZERO_ADDRESS);
}

/** Ensures the connected RPC matches Ethereum Mainnet (chainId 1). */
export async function assertExpectedChain(client: PublicClient): Promise<number> {
  const chainId = await client.getChainId();
  if (chainId !== ethereum.chainId) {
    throw new Error(`Wrong chain: expected ${ethereum.chainId}, received ${chainId}`);
  }
  return chainId;
}

/** Verifies that an address holds deployed contract bytecode at the pinned block. */
export async function assertContractHasCode(
  client: PublicClient,
  address: Address,
  blockNumber: bigint,
  label: string
): Promise<void> {
  if (isZeroAddress(address)) {
    throw new Error(`${label} cannot be the zero address`);
  }
  const code = await client.getCode({ address, blockNumber });
  if (!code || code === "0x") {
    throw new Error(`${label} (${address}) has no bytecode at block ${blockNumber}`);
  }
}

/** Computes minimum acceptable output after slippage using integer arithmetic. */
export function computeMinAmountOut(amountOut: bigint, slippageBps: bigint): bigint {
  if (amountOut < 0n) {
    throw new Error("amountOut cannot be negative");
  }
  if (slippageBps < 0n || slippageBps > 10_000n) {
    throw new Error("slippageBps must be between 0 and 10000");
  }
  return (amountOut * (10_000n - slippageBps)) / 10_000n;
}
