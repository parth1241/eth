import "dotenv/config";
import { ethereum } from "../config/ethereum.js";
import { tokens } from "../config/tokens.js";

const executionEnabled = process.env.EXECUTION_ENABLED === "true";
const simulationOnly = process.env.SIMULATION_ONLY !== "false";

console.log("Ethereum flash-arbitrage configuration");
console.log(`Network: ${ethereum.name} (chain ${ethereum.chainId})`);
console.log(`Aave V3 Pool: ${ethereum.aaveV3Pool}`);
console.log(`Tokens: ${tokens.filter((t) => t.enabledForScanning).map((t) => t.symbol).join(", ")}`);
console.log(`Simulation-only: ${simulationOnly}`);
console.log(`Execution enabled: ${executionEnabled}`);

if (!simulationOnly || executionEnabled) {
  console.error("Unsafe configuration detected. This scaffold must remain simulation-only.");
  process.exitCode = 1;
}
