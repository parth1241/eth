import "dotenv/config";
import { ethereum } from "../config/ethereum.js";
import { assertSimulationSafety } from "../config/safety.js";
import { tokens } from "../config/tokens.js";

try {
  const safety = assertSimulationSafety();
  console.log("Ethereum flash-arbitrage configuration");
  console.log(`Network: ${ethereum.name} (chain ${ethereum.chainId})`);
  console.log(`Aave V3 Pool: ${ethereum.aaveV3Pool}`);
  console.log(`Tokens: ${tokens.filter((t) => t.enabledForScanning).map((t) => t.symbol).join(", ")}`);
  console.log(`Simulation-only: ${safety.simulationOnly}`);
  console.log(`Execution enabled: ${safety.executionEnabled}`);
} catch (error: unknown) {
  console.error(error instanceof Error ? error.message : error);
  console.error("Unsafe configuration detected. This scaffold must remain simulation-only.");
  process.exitCode = 1;
}
