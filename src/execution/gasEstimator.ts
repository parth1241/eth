import type { Abi, Address, Hex, PublicClient } from "viem";
import { assertSimulationSafety } from "../config/safety.js";
import type { LegQuoteRecord, RouteQuoteRecord } from "../providers/types.js";
import { encodeRouteSimulationCall } from "./routeEncoder.js";

export type GasEstimationSource = "eth_estimateGas" | "calibrated-route-model";

export interface SimulationGasTarget {
  receiverAddress: Address;
  ownerAddress: Address;
  receiverAbi: Abi;
  blockNumber?: bigint;
}

export interface RouteGasEstimate {
  gasUnits: bigint;
  source: GasEstimationSource;
  calibratedGas: bigint;
  measuredGas?: bigint;
  simulationError?: string;
}

const TX_INTRINSIC_GAS = 21_000n;
const AAVE_FLASH_LOAN_CALLBACK_GAS = 145_000n;
const RECEIVER_BASE_OVERHEAD_GAS = 15_000n;
const RECEIVER_PER_LEG_OVERHEAD_GAS = 6_000n;
const V3_LEG_EXECUTION_WRAPPER_GAS = 48_000n;
const V2_LEG_FULL_EXECUTION_GAS = 170_000n;
const CALIBRATED_SAFETY_BUFFER_BPS = 1_000n; // +10%
const MEASURED_GAS_BUFFER_BPS = 500n; // +5%

/** Computes exact EVM calldata gas (4 per zero byte, 16 per non-zero byte). */
export function computeCalldataGas(calldata: Hex): bigint {
  const hex = calldata.startsWith("0x") ? calldata.slice(2) : calldata;
  let gas = 0n;
  for (let i = 0; i + 1 < hex.length; i += 2) {
    gas += hex.slice(i, i + 2) === "00" ? 4n : 16n;
  }
  return gas;
}

function estimateCalldataGasFromStepCount(stepCount: number): bigint {
  // Selector (4B) + static header + dynamic SwapStep[stepCount] (~192B/step) at conservative ~12 gas/byte.
  const approxBytes = BigInt(164 + stepCount * 192);
  return approxBytes * 12n;
}

/**
 * Full-route EVM gas model accounting for intrinsic tx cost, calldata, Aave flashLoanSimple
 * callback/repayment, per-leg DEX swap + ERC20 approve/reset/balance checks, and a +10% buffer.
 */
export function estimateCalibratedRouteGas(
  legs: readonly LegQuoteRecord[],
  encodedCalldata?: Hex
): bigint {
  if (legs.length === 0) {
    throw new Error("Cannot estimate gas for an empty route");
  }

  let legExecutionGas = 0n;
  for (const leg of legs) {
    if (leg.dex === "uniswap-v3") {
      const swapCore = leg.gasEstimate > 0n ? leg.gasEstimate : 150_000n;
      legExecutionGas += swapCore + V3_LEG_EXECUTION_WRAPPER_GAS;
    } else {
      const minV2 = leg.gasEstimate + 45_000n;
      legExecutionGas += minV2 > V2_LEG_FULL_EXECUTION_GAS ? minV2 : V2_LEG_FULL_EXECUTION_GAS;
    }
  }

  const calldataGas = encodedCalldata
    ? computeCalldataGas(encodedCalldata)
    : estimateCalldataGasFromStepCount(legs.length);

  const subtotal =
    TX_INTRINSIC_GAS +
    calldataGas +
    AAVE_FLASH_LOAN_CALLBACK_GAS +
    RECEIVER_BASE_OVERHEAD_GAS +
    RECEIVER_PER_LEG_OVERHEAD_GAS * BigInt(legs.length) +
    legExecutionGas;

  return (subtotal * (10_000n + CALIBRATED_SAFETY_BUFFER_BPS) + 9_999n) / 10_000n;
}

/**
 * Estimates full-route transaction gas. When a simulation receiver target is supplied,
 * attempts live eth_estimateGas over the exact encoded flashLoanSimple -> executeOperation call
 * and falls back to the calibrated full-route EVM model if the unsubsidized call reverts.
 */
export async function estimateFullRouteSimulationGas(params: {
  routeQuote: RouteQuoteRecord;
  client?: PublicClient;
  simulationTarget?: SimulationGasTarget;
  nowMs?: number;
  maxQuoteAgeMs?: number;
}): Promise<RouteGasEstimate> {
  assertSimulationSafety();
  const { routeQuote, client, simulationTarget } = params;

  if (!client || !simulationTarget) {
    const calibratedGas = estimateCalibratedRouteGas(routeQuote.legs);
    return {
      gasUnits: calibratedGas,
      source: "calibrated-route-model",
      calibratedGas
    };
  }

  const encoded = encodeRouteSimulationCall({
    quote: routeQuote,
    minProfit: 0n,
    receiverAbi: simulationTarget.receiverAbi,
    ...(params.nowMs !== undefined ? { nowMs: params.nowMs } : {}),
    ...(params.maxQuoteAgeMs !== undefined ? { maxQuoteAgeMs: params.maxQuoteAgeMs } : {})
  });
  const calibratedGas = estimateCalibratedRouteGas(routeQuote.legs, encoded.calldata);

  try {
    const measuredGas = await client.estimateGas({
      to: simulationTarget.receiverAddress,
      account: simulationTarget.ownerAddress,
      data: encoded.calldata,
      blockNumber: simulationTarget.blockNumber ?? routeQuote.blockNumber
    });
    const gasWithMargin =
      (measuredGas * (10_000n + MEASURED_GAS_BUFFER_BPS) + 9_999n) / 10_000n;
    return {
      gasUnits: gasWithMargin,
      source: "eth_estimateGas",
      calibratedGas,
      measuredGas
    };
  } catch (error: unknown) {
    return {
      gasUnits: calibratedGas,
      source: "calibrated-route-model",
      calibratedGas,
      simulationError: error instanceof Error ? error.message : String(error)
    };
  }
}
