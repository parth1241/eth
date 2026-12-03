import "dotenv/config";
import { formatUnits } from "viem";
import { ethereum } from "../config/ethereum.js";
import { assertSimulationSafety } from "../config/safety.js";
import { createEthereumReadClient, inspectAaveReserve } from "../providers/aave.js";

async function main(): Promise<void> {
  assertSimulationSafety();
  const rpcUrl = process.env.ETHEREUM_RPC_URL;
  const client = createEthereumReadClient(rpcUrl ?? "");
  const amount = BigInt(process.env.SIMULATION_LOAN_USDC ?? "100000000000");
  const snapshot = await inspectAaveReserve(client, ethereum.usdc, amount);

  console.log("Aave V3 reserve preflight (read-only)");
  console.log(`Pinned block: ${snapshot.blockNumber} (timestamp ${snapshot.blockTimestampSec})`);
  console.log(`AddressesProvider verified: ${snapshot.addressesProvider} -> ${snapshot.pool}`);
  console.log(`Available USDC: ${formatUnits(snapshot.availableLiquidity, ethereum.usdcDecimals)}`);
  console.log(`Requested USDC: ${formatUnits(amount, ethereum.usdcDecimals)}`);
  console.log(`Flash-loan premium: ${snapshot.flashLoanPremiumBps} bps`);
  console.log(`Active: ${snapshot.reserveActive}`);
  console.log(`Frozen: ${snapshot.reserveFrozen}`);
  console.log(`Paused: ${snapshot.reservePaused}`);
  console.log(`Flash-loan enabled: ${snapshot.flashLoanEnabled}`);
  console.log(`Requested liquidity present: ${snapshot.requestedAmountAvailable}`);

  if (!snapshot.isFlashLoanReady) {
    throw new Error("Reserve failed flash-loan preflight; no opportunity should be considered executable");
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
