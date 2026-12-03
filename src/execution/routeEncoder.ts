import {
  encodeFunctionData,
  type Abi,
  type Address,
  type Hex,
  type PublicClient
} from "viem";
import { ethereum } from "../config/ethereum.js";
import { canonicalProtocols } from "../config/protocols.js";
import { assertSimulationSafety } from "../config/safety.js";
import type { RouteQuoteRecord } from "../providers/types.js";
import { addressesEqual, assertExpectedChain } from "../providers/verify.js";

export interface EncodedSwapStep {
  dexKind: 0 | 1;
  router: Address;
  tokenIn: Address;
  tokenOut: Address;
  fee: number;
  minAmountOut: bigint;
}

export interface EncodeRouteSimulationInput {
  quote: RouteQuoteRecord;
  minProfit: bigint;
  receiverAbi: Abi;
  nowMs?: number;
  maxQuoteAgeMs?: number;
}

export interface EncodedRouteSimulationCall {
  routeId: string;
  blockNumber: bigint;
  asset: Address;
  amount: bigint;
  minProfit: bigint;
  steps: readonly EncodedSwapStep[];
  calldata: Hex;
}

function resolveAllowedRouterAndKind(dex: string, routerAddress: Address): 0 | 1 {
  if (dex === "uniswap-v3") {
    if (!addressesEqual(routerAddress, canonicalProtocols.uniswapV3.swapRouter02)) {
      throw new Error(`Unverified Uniswap V3 router address: ${routerAddress}`);
    }
    return 0;
  }
  if (dex === "uniswap-v2") {
    if (!addressesEqual(routerAddress, canonicalProtocols.uniswapV2.router02)) {
      throw new Error(`Unverified Uniswap V2 router address: ${routerAddress}`);
    }
    return 1;
  }
  throw new Error(`Unsupported DEX for typed simulation encoding: ${dex}`);
}

/**
 * Encodes a fresh, allowlisted RouteQuoteRecord into typed simulation calldata
 * for FlashArbSimulationReceiver.simulateFlashLoanArbitrage.
 * Never produces arbitrary-call payloads or mainnet-signed transactions.
 */
export function encodeRouteSimulationCall(
  input: EncodeRouteSimulationInput
): EncodedRouteSimulationCall {
  assertSimulationSafety();

  const { quote, minProfit, receiverAbi } = input;
  const nowMs = input.nowMs ?? Date.now();
  const maxQuoteAgeMs = input.maxQuoteAgeMs ?? 15_000;

  if (nowMs - quote.quotedAtMs > maxQuoteAgeMs) {
    throw new Error("Refusing to encode stale route quote");
  }
  if (quote.quotedAtMs > nowMs + 5_000) {
    throw new Error("Refusing to encode future-dated route quote");
  }
  if (!quote.poolFeeIncludedInOutput) {
    throw new Error("Refusing to encode quote without verified pool-fee inclusion");
  }
  if (quote.legs.length < 2) {
    throw new Error("Route quote must contain at least two legs");
  }
  if (quote.amountIn <= 0n) {
    throw new Error("Borrow amount must be positive");
  }
  if (minProfit < 0n) {
    throw new Error("minProfit cannot be negative");
  }

  const steps: EncodedSwapStep[] = quote.legs.map((leg, idx) => {
    if (idx === 0 && !addressesEqual(leg.tokenIn, quote.borrowAsset)) {
      throw new Error("Leg 0 tokenIn must match borrowAsset");
    }
    if (idx + 1 < quote.legs.length && !addressesEqual(leg.tokenOut, quote.legs[idx + 1]!.tokenIn)) {
      throw new Error(`Leg ${idx} continuity mismatch`);
    }
    if (idx === quote.legs.length - 1 && !addressesEqual(leg.tokenOut, quote.borrowAsset)) {
      throw new Error("Final leg tokenOut must return borrowAsset");
    }

    const dexKind = resolveAllowedRouterAndKind(leg.dex, leg.routerAddress);
    const fee = dexKind === 0 ? (leg.feeTierPpm ?? 0) : 0;
    if (dexKind === 0 && fee <= 0) {
      throw new Error(`Leg ${idx} Uniswap V3 step requires positive fee tier`);
    }

    return {
      dexKind,
      router: leg.routerAddress,
      tokenIn: leg.tokenIn,
      tokenOut: leg.tokenOut,
      fee,
      minAmountOut: leg.minAmountOut
    };
  });

  const calldata = encodeFunctionData({
    abi: receiverAbi,
    functionName: "simulateFlashLoanArbitrage",
    args: [quote.borrowAsset, quote.amountIn, steps, minProfit]
  });

  return {
    routeId: quote.routeId,
    blockNumber: quote.blockNumber,
    asset: quote.borrowAsset,
    amount: quote.amountIn,
    minProfit,
    steps,
    calldata
  };
}

/**
 * Executes a read-only eth_call simulation of the encoded route against the local simulation chain (31337).
 * Refuses to execute on Ethereum Mainnet (chainId 1) and throws if the contract reverts.
 */
export async function simulateEncodedRouteCall(
  client: PublicClient,
  receiverAddress: Address,
  ownerAddress: Address,
  encoded: EncodedRouteSimulationCall,
  blockNumber?: bigint
): Promise<Hex> {
  assertSimulationSafety();
  await assertExpectedChain(client, ethereum.simulationChainId);
  const { data } = await client.call({
    to: receiverAddress,
    account: ownerAddress,
    data: encoded.calldata,
    blockNumber: blockNumber ?? encoded.blockNumber
  });
  return data ?? "0x";
}
