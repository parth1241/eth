import "dotenv/config";
import { resolve } from "node:path";
import { assertSimulationSafety } from "../config/safety.js";
import { createDashboardServer } from "../dashboard/server.js";
import { TelemetryStore } from "../telemetry/store.js";

function main(): void {
  const safety = assertSimulationSafety();
  const port = Number(process.env.DASHBOARD_PORT ?? "4310");
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid DASHBOARD_PORT: ${process.env.DASHBOARD_PORT}`);
  }

  const store = new TelemetryStore({
    filePath: resolve(process.cwd(), "data/telemetry.json")
  });
  const borrowAmount = BigInt(process.env.SIMULATION_LOAN_USDC ?? "100000000000");
  const server = createDashboardServer({
    store,
    ...(process.env.ETHEREUM_RPC_URL ? { rpcUrl: process.env.ETHEREUM_RPC_URL } : {}),
    defaultBorrowAmount: borrowAmount
  });

  server.listen(port, "127.0.0.1", () => {
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    console.log(`Simulation dashboard listening at http://127.0.0.1:${actualPort}`);
    console.log(`SIMULATION_ONLY=${safety.simulationOnly} EXECUTION_ENABLED=${safety.executionEnabled}`);
  });
}

main();
