import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ethereum } from "../src/config/ethereum.js";
import { canonicalProtocols } from "../src/config/protocols.js";
import { createDashboardServer } from "../src/dashboard/server.js";
import type { ScanReport } from "../src/scanner/scanner.js";
import { TelemetryStore } from "../src/telemetry/store.js";

function sampleScanReport(): ScanReport {
  return {
    chainId: 1,
    blockNumber: 21_000_000n,
    headBlockNumber: 21_000_000n,
    blockLag: 0n,
    blockTimestampSec: 1_730_000_000n,
    scannedAtMs: 1_730_000_000_000,
    borrowAsset: ethereum.usdc,
    borrowAmount: 100_000_000_000n,
    maxFeePerGasWei: 10_000_000_000n,
    ethPriceInQuoteWad: 3_000n * 10n ** 18n,
    ethPriceSource: "chainlink",
    aaveSnapshot: {
      chainId: 1,
      blockNumber: 21_000_000n,
      blockTimestampSec: 1_730_000_000n,
      addressesProvider: canonicalProtocols.aaveV3.poolAddressesProvider,
      pool: canonicalProtocols.aaveV3.pool,
      asset: ethereum.usdc,
      aToken: "0x98C23E9d8f34FEFb1B7BD6a91B7FF122F4e16F5c",
      availableLiquidity: 50_000_000_000_000n,
      flashLoanPremiumBps: 5n,
      reserveActive: true,
      reserveFrozen: false,
      reservePaused: false,
      flashLoanEnabled: true,
      requestedAmountAvailable: true,
      isFlashLoanReady: true
    },
    verifiedDeployments: [],
    verifiedPools: [],
    evaluatedRoutes: [
      {
        route: {
          id: "cross:USDC->WETH->USDC",
          kind: "cross-dex",
          enabled: true,
          legs: []
        },
        accepted: false,
        rejectionReasons: ["net profit does not exceed configured minimum"]
      }
    ],
    acceptedCount: 0,
    rejectedCount: 1,
    marketRejectedCount: 1,
    technicalFailureCount: 0,
    simulationOnly: true,
    executionEnabled: false
  };
}

describe("TelemetryStore and Dashboard HTTP server", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists bigint-safe scan telemetry and aggregates rejection counts", () => {
    const dir = mkdtempSync(join(tmpdir(), "eth-flash-telemetry-"));
    tempDirs.push(dir);
    const filePath = join(dir, "telemetry.json");

    const store = new TelemetryStore({ filePath, maxHistory: 5 });
    store.recordScan(sampleScanReport());

    const reloaded = new TelemetryStore({ filePath, maxHistory: 5 });
    expect(reloaded.getLatest()?.blockNumber).toBe("21000000");
    expect(reloaded.getRejectionBreakdown()).toEqual({
      "net profit does not exceed configured minimum": 1
    });
  });

  it("serves dashboard HTML, status, telemetry, and scan endpoints", async () => {
    const store = new TelemetryStore();
    const server = createDashboardServer({
      store,
      runScan: async () => sampleScanReport()
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Unexpected server address");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const htmlRes = await fetch(`${baseUrl}/`);
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain("SIMULATION_ONLY");
      expect(html).toContain("Out / MinOut (USD)");
      expect(html).toContain("Size Deterioration");
      expect(html).toContain("Trade-Size Comparison (1% / 10% / 100%)");
      expect(html).toContain("Individual Swap-Leg Diagnostics");
      expect(html).toContain("MARKET REJECTED");
      expect(html).toContain("TECH FAILURE");
      expect(html).toContain("AAVE LIQUIDITY");
      expect(html).toContain("Estimated DEX Trading Fees (Approx.,");
      expect(html).toContain("formatUsd");

      const statusBefore = (await (await fetch(`${baseUrl}/api/status`)).json()) as Record<string, unknown>;
      expect(statusBefore.simulationOnly).toBe(true);
      expect(statusBefore.executionEnabled).toBe(false);
      expect(statusBefore.scanCount).toBe(0);

      const scanRes = await fetch(`${baseUrl}/api/scan`, { method: "POST", body: "{}" });
      expect(scanRes.status).toBe(200);
      const scanned = (await scanRes.json()) as Record<string, unknown>;
      expect(scanned.blockNumber).toBe("21000000");

      const telemetryRes = (await (await fetch(`${baseUrl}/api/telemetry`)).json()) as {
        latest: { blockNumber: string };
        rejectionBreakdown: Record<string, number>;
      };
      expect(telemetryRes.latest.blockNumber).toBe("21000000");
      expect(telemetryRes.rejectionBreakdown["net profit does not exceed configured minimum"]).toBe(1);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
