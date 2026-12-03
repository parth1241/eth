import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ScanReport } from "../scanner/scanner.js";

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface SerializedScanReport {
  chainId: number;
  blockNumber: string;
  headBlockNumber: string;
  blockLag: string;
  blockTimestampSec: string;
  scannedAtMs: number;
  borrowAsset: string;
  borrowAmount: string;
  maxFeePerGasWei: string;
  ethPriceInQuoteWad: string;
  ethPriceSource?: string;
  aaveSnapshot: Record<string, JsonValue>;
  verifiedDeployments: Array<Record<string, JsonValue>>;
  verifiedPools: Array<Record<string, JsonValue>>;
  evaluatedRoutes: Array<{
    route: Record<string, JsonValue>;
    quote?: Record<string, JsonValue>;
    profitability?: Record<string, JsonValue>;
    gasEstimationSource?: string;
    legDiagnostics?: Array<Record<string, JsonValue>>;
    sizeEvaluations?: Array<Record<string, JsonValue>>;
    diagnostics?: Record<string, JsonValue>;
    accepted: boolean;
    rejectionReasons: string[];
  }>;
  acceptedCount: number;
  rejectedCount: number;
  marketRejectedCount?: number;
  technicalFailureCount?: number;
  simulationOnly: true;
  executionEnabled: false;
}

/** Converts bigint values to base-10 strings so token amounts never lose precision in JSON. */
export function serializeWithBigInts<T>(value: T): JsonValue {
  return JSON.parse(
    JSON.stringify(value, (_key, v: unknown) => (typeof v === "bigint" ? v.toString() : v))
  ) as JsonValue;
}

export function serializeScanReport(report: ScanReport): SerializedScanReport {
  return serializeWithBigInts(report) as unknown as SerializedScanReport;
}

export interface TelemetryStoreOptions {
  filePath?: string;
  maxHistory?: number;
}

/**
 * Stores read-only scan snapshots, quotes, and rejection telemetry for the dashboard.
 */
export class TelemetryStore {
  private readonly filePath: string | undefined;
  private readonly maxHistory: number;
  private history: SerializedScanReport[] = [];

  constructor(options: TelemetryStoreOptions = {}) {
    this.filePath = options.filePath;
    this.maxHistory = options.maxHistory ?? 50;

    if (this.filePath && existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
        if (Array.isArray(parsed)) {
          this.history = parsed.slice(-this.maxHistory) as SerializedScanReport[];
        }
      } catch {
        this.history = [];
      }
    }
  }

  recordScan(report: ScanReport): SerializedScanReport {
    const serialized = serializeScanReport(report);
    this.history.push(serialized);
    if (this.history.length > this.maxHistory) {
      this.history = this.history.slice(-this.maxHistory);
    }
    this.persist();
    return serialized;
  }

  getLatest(): SerializedScanReport | undefined {
    return this.history[this.history.length - 1];
  }

  listScans(limit = 20): readonly SerializedScanReport[] {
    if (limit <= 0) return [];
    return this.history.slice(-limit).reverse();
  }

  getRejectionBreakdown(): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const scan of this.history) {
      for (const evaluated of scan.evaluatedRoutes) {
        for (const reason of evaluated.rejectionReasons) {
          counts[reason] = (counts[reason] ?? 0) + 1;
        }
      }
    }
    return counts;
  }

  private persist(): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, JSON.stringify(this.history, null, 2), "utf8");
  }
}
