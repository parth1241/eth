import "dotenv/config";
import { resolve } from "node:path";
import { formatUnits } from "viem";
import { ethereum } from "../config/ethereum.js";
import { assertSimulationSafety } from "../config/safety.js";
import { createEthereumReadClient } from "../providers/aave.js";
import { scanPinnedBlock } from "../scanner/scanner.js";
import { TelemetryStore } from "../telemetry/store.js";

async function main(): Promise<void> {
  assertSimulationSafety();
  const rpcUrl = process.env.ETHEREUM_RPC_URL ?? "";
  const client = createEthereumReadClient(rpcUrl);
  const borrowAmount = BigInt(process.env.SIMULATION_LOAN_USDC ?? "100000000000");

  const report = await scanPinnedBlock(client, {
    borrowAsset: ethereum.usdc,
    borrowAmount
  });

  const store = new TelemetryStore({
    filePath: resolve(process.cwd(), "data/telemetry.json")
  });
  store.recordScan(report);

  console.log("Ethereum Flash Arbitrage — Read-Only Scan");
  console.log(`Pinned block: ${report.blockNumber} | Head block: ${report.headBlockNumber} (lag ${report.blockLag}, timestamp ${report.blockTimestampSec})`);
  console.log(`ETH oracle (${report.ethPriceSource}): $${formatUnits(report.ethPriceInQuoteWad, 18)}`);
  console.log(`Aave V3 ready: ${report.aaveSnapshot.isFlashLoanReady} (premium ${report.aaveSnapshot.flashLoanPremiumBps} bps)`);
  console.log(`Verified deployments: ${report.verifiedDeployments.map((d) => d.dex).join(", ")}`);
  console.log(`Verified pools (ranked by normalized depth): ${report.verifiedPools.length}`);
  console.log(`Evaluated routes: ${report.evaluatedRoutes.length} (accepted: ${report.acceptedCount}, rejected: ${report.rejectedCount})`);

  for (const item of report.evaluatedRoutes) {
    const out = item.quote ? `${formatUnits(item.quote.amountOut, ethereum.usdcDecimals)} USDC` : "n/a";
    const gas = item.profitability
      ? `${formatUnits(item.profitability.estimatedGasCostInQuote, ethereum.usdcDecimals)} USDC`
      : "n/a";
    const net = item.profitability ? `${formatUnits(item.profitability.netProfit, ethereum.usdcDecimals)} USDC` : "n/a";
    const diag = item.diagnostics;
    const impact = diag ? `${Number(diag.routePriceImpactBps) / 100}%` : "n/a";
    const causes = diag && diag.diagnosticCauses.length > 0 ? diag.diagnosticCauses.join(",") : "none";
    const spreadDelta = diag?.spreadAndFeesDelta !== undefined
      ? `${formatUnits(diag.spreadAndFeesDelta, ethereum.usdcDecimals)} USDC`
      : "n/a";
    const impactLoss = diag?.priceImpactLoss !== undefined
      ? `${formatUnits(diag.priceImpactLoss, ethereum.usdcDecimals)} USDC`
      : "n/a";

    console.log(
      `- [${item.accepted ? "ACCEPT" : "REJECT"}] ${item.route.id} | out=${out} | impact=${impact} | spread+fees=${spreadDelta} | impactLoss=${impactLoss} | gas=${gas} | net=${net} | causes=[${causes}]` +
        (item.rejectionReasons.length > 0 ? ` | reasons=${item.rejectionReasons.join("; ")}` : "")
    );
  }

  if (!report.aaveSnapshot.isFlashLoanReady) {
    throw new Error("Aave V3 reserve is not flash-loan ready at pinned block");
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
