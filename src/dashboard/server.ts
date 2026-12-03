import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { PublicClient } from "viem";
import { ethereum } from "../config/ethereum.js";
import { assertSimulationSafety } from "../config/safety.js";
import { createEthereumReadClient } from "../providers/aave.js";
import { scanPinnedBlock, type ScanReport } from "../scanner/scanner.js";
import type { TelemetryStore } from "../telemetry/store.js";

export interface DashboardServerOptions {
  store: TelemetryStore;
  rpcUrl?: string;
  defaultBorrowAmount?: bigint;
  runScan?: (borrowAmount: bigint) => Promise<ScanReport>;
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(html);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > 16_384) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected JSON object");
  }
  return parsed as Record<string, unknown>;
}

function renderDashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ETH Flash Arbitrage — Simulation Telemetry</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b0f17;
      --panel: #131a26;
      --border: #243044;
      --text: #e6edf7;
      --muted: #8ea0b8;
      --ok: #22c55e;
      --warn: #f59e0b;
      --bad: #ef4444;
      --accent: #38bdf8;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      background: var(--bg);
      color: var(--text);
      padding: 24px;
      line-height: 1.45;
    }
    header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      border-bottom: 1px solid var(--border);
      padding-bottom: 16px;
      margin-bottom: 20px;
    }
    h1 { font-size: 18px; margin: 0; }
    .badges { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .badge {
      padding: 4px 10px;
      border-radius: 6px;
      font-size: 12px;
      border: 1px solid var(--border);
      background: var(--panel);
    }
    .badge.ok { border-color: rgba(34,197,94,0.4); color: var(--ok); }
    .badge.info { border-color: rgba(56,189,248,0.4); color: var(--accent); }
    .badge.warn { border-color: rgba(245,158,11,0.4); color: var(--warn); }
    .badge.bad { border-color: rgba(239,68,68,0.4); color: var(--bad); }
    details.route-details { margin-top: 6px; }
    details.route-details summary {
      cursor: pointer;
      color: var(--accent);
      font-size: 11px;
      user-select: none;
    }
    .detail-box {
      margin-top: 8px;
      padding: 10px;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: #0e1420;
    }
    .detail-box h3 {
      margin: 10px 0 6px 0;
      font-size: 11px;
      color: var(--muted);
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .detail-box h3:first-child { margin-top: 0; }
    .note { color: var(--muted); font-size: 11px; margin-bottom: 10px; }
    button {
      background: var(--accent);
      color: #071019;
      border: none;
      border-radius: 6px;
      padding: 8px 14px;
      font-weight: 700;
      font-family: inherit;
      cursor: pointer;
    }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
      gap: 16px;
      margin-bottom: 20px;
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 16px;
    }
    .card h2 {
      font-size: 13px;
      color: var(--muted);
      margin: 0 0 10px 0;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    .kv { display: flex; justify-content: space-between; gap: 10px; padding: 4px 0; font-size: 13px; }
    .kv span:first-child { color: var(--muted); }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td {
      text-align: left;
      padding: 8px 10px;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    th { color: var(--muted); font-weight: 600; }
    .empty { color: var(--muted); font-size: 13px; padding: 12px 0; }
    .error-msg { color: var(--warn); font-size: 12px; margin-top: 8px; }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>Ethereum Flash Arbitrage — Simulation Telemetry</h1>
      <div id="subtitle" style="color: var(--muted); font-size: 12px; margin-top: 4px;">Loading status...</div>
    </div>
    <div class="badges">
      <span id="sim-badge" class="badge ok">SIMULATION_ONLY: true</span>
      <span id="exec-badge" class="badge ok">EXECUTION_ENABLED: false</span>
      <span id="rpc-badge" class="badge info">RPC: checking</span>
      <button id="scan-btn" disabled>Run Read-Only Scan</button>
    </div>
  </header>

  <div id="scan-error" class="error-msg"></div>

  <div class="grid">
    <div class="card">
      <h2>Aave V3 Reserve State</h2>
      <div id="aave-panel" class="empty">No scan recorded yet.</div>
    </div>
    <div class="card">
      <h2>Scan &amp; Gas Summary</h2>
      <div id="summary-panel" class="empty">No scan recorded yet.</div>
    </div>
    <div class="card">
      <h2>Rejection Telemetry</h2>
      <div id="rejections-panel" class="empty">No rejections recorded yet.</div>
    </div>
  </div>

  <div class="card" style="margin-bottom: 20px;">
    <h2>Verified DEX Pools</h2>
    <div id="pools-panel" class="empty">No pools discovered yet.</div>
  </div>

  <div class="card">
    <h2>Evaluated Candidate Routes</h2>
    <div class="note">
      Methodology: Size deterioration (bps) compares the 1% probe executable rate against the 100% full-size executable rate
      (measuring marginal size impact beyond fees/slippage already present at 1% probe size).
      Accepted routes remain profitable after Aave premium, gas, and worst-case slippage.
    </div>
    <div id="routes-panel" class="empty">No routes evaluated yet.</div>
  </div>

  <script>
    const el = (id) => document.getElementById(id);

    function kvRow(k, v) {
      return '<div class="kv"><span>' + escapeHtml(k) + '</span><span>' + escapeHtml(String(v)) + '</span></div>';
    }
    function escapeHtml(s) {
      return String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }
    function formatUsd(rawUnits, decimals, fullPrecision) {
      try {
        const neg = String(rawUnits).startsWith('-');
        const abs = BigInt(rawUnits) * (neg ? -1n : 1n);
        const scale = 10n ** BigInt(decimals);
        const whole = abs / scale;
        const fracFull = (abs % scale).toString().padStart(decimals, '0');
        let fracDisplay;
        if (fullPrecision) {
          const trimmed = fracFull.replace(/0+$/, '') || '00';
          fracDisplay = trimmed.length === 1 ? trimmed + '0' : trimmed;
        } else {
          const frac2 = fracFull.slice(0, 2);
          fracDisplay = (whole === 0n && abs > 0n && frac2 === '00')
            ? fracFull.slice(0, Math.min(decimals, 4))
            : frac2;
        }
        const wholeFormatted = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
        return (neg ? '-$' : '$') + wholeFormatted + '.' + fracDisplay;
      } catch {
        return String(rawUnits);
      }
    }

    function formatDecimal(rawUnits, decimals, maxFrac) {
      try {
        const neg = String(rawUnits).startsWith('-');
        const abs = BigInt(rawUnits) * (neg ? -1n : 1n);
        const scale = 10n ** BigInt(decimals);
        const whole = abs / scale;
        const fracFull = (abs % scale).toString().padStart(decimals, '0');
        const trimmed = fracFull.slice(0, maxFrac ?? 6).replace(/0+$/, '') || '0';
        return (neg ? '-' : '') + whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + trimmed;
      } catch {
        return String(rawUnits);
      }
    }
    function formatBpsPct(bps) {
      if (bps === undefined || bps === null) return '-';
      return (Number(bps) / 100).toFixed(2) + '% (' + String(bps) + ' bps)';
    }

    async function refresh() {
      const [statusRes, telemetryRes] = await Promise.all([
        fetch('/api/status'),
        fetch('/api/telemetry')
      ]);
      const status = await statusRes.json();
      const telemetry = await telemetryRes.json();

      el('rpc-badge').textContent = status.rpcConfigured ? 'RPC: configured' : 'RPC: unset';
      el('rpc-badge').className = 'badge ' + (status.rpcConfigured ? 'ok' : 'info');
      el('scan-btn').disabled = !status.rpcConfigured;
      el('subtitle').textContent = 'Chain ' + status.chainId + ' | Recorded scans: ' + status.scanCount +
        (status.latestBlockNumber ? ' | Latest pinned block: #' + status.latestBlockNumber : '');

      const latest = telemetry.latest;
      if (!latest) return;

      const a = latest.aaveSnapshot;
      el('aave-panel').innerHTML =
        kvRow('Pinned Block', '#' + latest.blockNumber) +
        kvRow('Block Timestamp', latest.blockTimestampSec) +
        kvRow('Available Liquidity', formatUsd(a.availableLiquidity, 6)) +
        kvRow('Flash-Loan Premium', a.flashLoanPremiumBps + ' bps') +
        kvRow('Active / Frozen / Paused', a.reserveActive + ' / ' + a.reserveFrozen + ' / ' + a.reservePaused) +
        kvRow('Flash-Loan Ready', a.isFlashLoanReady);

      const mktRej = latest.marketRejectedCount !== undefined ? latest.marketRejectedCount : latest.rejectedCount;
      const techFail = latest.technicalFailureCount !== undefined ? latest.technicalFailureCount : 0;
      el('summary-panel').innerHTML =
        kvRow('Borrow Amount', formatUsd(latest.borrowAmount, 6)) +
        kvRow('ETH Price (' + (latest.ethPriceSource || 'oracle') + ')', formatUsd(latest.ethPriceInQuoteWad, 18)) +
        kvRow('Head Block / Lag', '#' + (latest.headBlockNumber || latest.blockNumber) + ' (lag ' + (latest.blockLag ?? '0') + ')') +
        kvRow('Gas Price (wei)', latest.maxFeePerGasWei) +
        kvRow('Verified Deployments', latest.verifiedDeployments.length) +
        kvRow('Verified Pools', latest.verifiedPools.length) +
        kvRow('Accepted / Market Rejected / Tech Failures', latest.acceptedCount + ' / ' + mktRej + ' / ' + techFail);

      const rejEntries = Object.entries(telemetry.rejectionBreakdown || {});
      el('rejections-panel').innerHTML = rejEntries.length === 0
        ? '<div class="empty">No rejections recorded.</div>'
        : rejEntries.map(([reason, count]) => kvRow(reason, count)).join('');

      el('pools-panel').innerHTML = latest.verifiedPools.length === 0
        ? '<div class="empty">No verified pools found.</div>'
        : '<table><thead><tr><th>DEX</th><th>Pool</th><th>Fee</th><th>Approx. Depth (USD)</th><th>Raw / Range Info</th></tr></thead><tbody>' +
          latest.verifiedPools.map((p) => {
            const feeTxt = p.feeTierPpm !== undefined ? p.feeTierPpm + ' ppm (' + p.feeBps + ' bps)' : p.feeBps + ' bps';
            const depthTxt = p.normalizedDepthUsdWad
              ? formatUsd(p.normalizedDepthUsdWad, 18)
              : String(p.liquidityMetric0);
            const approxTxt = (p.normalizedDepthBasis || p.rawLiquidityMetricKind || p.dex) +
              (p.v3DepthBasis ? ' [' + p.v3DepthBasis + ']' : '') +
              (p.v3TickSpacing !== undefined ? ' | gridSpacing=' + p.v3TickSpacing : '') +
              (p.v3InitializedTickLower !== undefined && p.v3InitializedTickUpper !== undefined
                ? ' | initBand=[' + p.v3InitializedTickLower + '..' + p.v3InitializedTickUpper + ']'
                : '') +
              (p.liquidityApproximationNote ? ' — ' + p.liquidityApproximationNote : '');
            return '<tr><td>' + escapeHtml(p.dex) + '</td><td>' + escapeHtml(p.poolAddress) + '</td><td>' +
              escapeHtml(feeTxt) + '</td><td>' + escapeHtml(depthTxt) + '</td><td>' + escapeHtml(approxTxt) + '</td></tr>';
          }).join('') + '</tbody></table>';

      function renderRouteDetails(r) {
        const q = r.quote;
        const p = r.profitability;
        const d = r.diagnostics;
        const sizes = Array.isArray(r.sizeEvaluations) ? r.sizeEvaluations : [];
        const legs = Array.isArray(r.legDiagnostics) ? r.legDiagnostics : [];

        let html = '<details class="route-details"><summary>Inspect Trade Sizes (' + sizes.length + '), Legs (' + legs.length + ') &amp; Cost Breakdown</summary><div class="detail-box">';

        if (d) {
          html += '<h3>Expected Profit, Probe vs Full-Size &amp; Cost Breakdown</h3>';
          html += '<div class="note">' + escapeHtml(d.methodologyNote || '') + '</div>';
          if (d.dexFeeApproximationNote) {
            html += '<div class="note">' + escapeHtml(d.dexFeeApproximationNote) + '</div>';
          }
          html += kvRow('Diagnostic Summary', d.diagnosticSummary || '-');
          if (d.probeQuotedReturn !== undefined) {
            html += kvRow('Probe Output (' + formatUsd(d.probeAmountIn || '0', 6) + ' in)', formatUsd(d.probeQuotedReturn, 6, true));
            html += kvRow('Linearly Extrapolated Probe Return', formatUsd(d.probeExtrapolatedReturn || '0', 6, true));
          }
          if (q) {
            html += kvRow('Full-Size Quoted Output', formatUsd(q.amountOut, 6, true));
            html += kvRow('Minimum Output After Slippage', formatUsd(q.minAmountOut, 6, true));
          }
          if (d.rawSpreadEstimate !== undefined) {
            html += kvRow('Estimated Raw Pre-Fee Spread', formatUsd(d.rawSpreadEstimate, 6, true));
          }
          html += kvRow('Estimated DEX Trading Fees (Approx., ' + (d.dexFeeAttributionBasis || 'estimate') + ')', formatUsd(d.dexFeesEstimate || '0', 6, true));
          if (d.sizeDeteriorationLoss !== undefined) {
            html += kvRow('Size-Induced Deterioration Loss', formatUsd(d.sizeDeteriorationLoss, 6, true) + ' (' + formatBpsPct(d.sizeDeteriorationBps) + ')');
          }
          html += kvRow('Aave Flash-Loan Premium', formatUsd(d.aavePremium || '0', 6, true));
          html += kvRow('Estimated Gas Cost (' + (r.gasEstimationSource || 'n/a') + ')', formatUsd(d.gasCostInQuote || '0', 6, true));
          html += kvRow('Slippage Buffer Loss', formatUsd(d.slippageBufferLoss || '0', 6, true));
          if (p) {
            html += kvRow('Expected Net Profit', formatUsd(p.netProfit, 6, true));
            if (p.worstCaseNetProfit !== undefined) {
              html += kvRow('Worst-Case Net Profit (After Slippage)', formatUsd(p.worstCaseNetProfit, 6, true));
            }
          }
        }

        if (sizes.length > 0) {
          html += '<h3>Trade-Size Comparison (1% / 10% / 100%)</h3>';
          html += '<table><thead><tr><th>Size</th><th>Borrow Amount</th><th>Quoted Out</th><th>Min Out (Slippage)</th><th>Size Deterioration</th><th>Gas Source</th><th>Net Profit</th><th>Worst-Case Net</th><th>Outcome</th></tr></thead><tbody>';
          html += sizes.map((s) => {
            const outcome = s.isProfitable
              ? '<span class="badge ok">PROFITABLE</span>'
              : s.quoteFailedReason
                ? '<span class="badge warn">' + escapeHtml(s.quoteFailureKind || 'tech-error') + '</span>'
                : (s.aaveLiquidityAvailable === false)
                  ? '<span class="badge warn">AAVE LIQUIDITY</span>'
                  : '<span class="badge bad">REJECTED</span>';
            const marketHint = (!s.isProfitable && s.aaveLiquidityAvailable === false && s.marketProfitable === true)
              ? 'Market quotes profitable at this size; blocked by Aave reserve liquidity. '
              : '';
            const reasonTxt = marketHint + (s.quoteFailedReason || (Array.isArray(s.rejectionReasons) ? s.rejectionReasons.join('; ') : ''));
            return '<tr><td>' + escapeHtml(s.sizeLabel) + '</td><td>' +
              escapeHtml(formatUsd(s.tradeSizeAmount, 6)) + '</td><td>' +
              (s.quotedReturn !== undefined ? escapeHtml(formatUsd(s.quotedReturn, 6, true)) : '-') + '</td><td>' +
              (s.minQuotedReturn !== undefined ? escapeHtml(formatUsd(s.minQuotedReturn, 6, true)) : '-') + '</td><td>' +
              escapeHtml(formatBpsPct(s.sizeDeteriorationBps)) + '</td><td>' +
              escapeHtml(s.gasEstimationSource || '-') + '</td><td>' +
              (s.netProfit !== undefined ? escapeHtml(formatUsd(s.netProfit, 6, true)) : '-') + '</td><td>' +
              (s.worstCaseNetProfit !== undefined ? escapeHtml(formatUsd(s.worstCaseNetProfit, 6, true)) : '-') + '</td><td>' +
              outcome + (reasonTxt ? '<div class="note" style="margin:4px 0 0 0">' + escapeHtml(reasonTxt) + '</div>' : '') + '</td></tr>';
          }).join('');
          html += '</tbody></table>';
        }

        if (legs.length > 0) {
          html += '<h3>Individual Swap-Leg Diagnostics</h3>';
          html += '<table><thead><tr><th>Leg</th><th>DEX / Fee Tier</th><th>Pool Address</th><th>Tokens</th><th>Normalized In -&gt; Out</th><th>Effective Rate (Out/In)</th><th>Size Deterioration</th><th>V3 Ticks Crossed</th></tr></thead><tbody>';
          html += legs.map((l) =>
            '<tr><td>#' + escapeHtml(l.legIndex) + '</td><td>' +
            escapeHtml(l.dex + ' | ' + l.feeTierLabel) + '</td><td>' +
            escapeHtml(l.poolAddress) + '</td><td>' +
            escapeHtml(l.tokenInSymbol + ' -> ' + l.tokenOutSymbol) + '</td><td>' +
            escapeHtml(formatDecimal(l.amountInNormalizedWad, 18, 4) + ' ' + l.tokenInSymbol + ' -> ' + formatDecimal(l.amountOutNormalizedWad, 18, 4) + ' ' + l.tokenOutSymbol) + '</td><td>' +
            escapeHtml(formatDecimal(l.effectiveRateWad, 18, 6) + ' ' + l.tokenOutSymbol + '/' + l.tokenInSymbol) + '</td><td>' +
            escapeHtml(formatBpsPct(l.sizeDeteriorationBps)) + '</td><td>' +
            escapeHtml(l.v3InitializedTicksCrossed !== undefined ? String(l.v3InitializedTicksCrossed) : '-') + '</td></tr>'
          ).join('');
          html += '</tbody></table>';
        }

        html += '</div></details>';
        return html;
      }

      el('routes-panel').innerHTML = latest.evaluatedRoutes.length === 0
        ? '<div class="empty">No candidate routes generated.</div>'
        : '<table><thead><tr><th>Route</th><th>Kind</th><th>Out / MinOut (USD)</th><th>Size Deterioration</th><th>Gas Cost (Source)</th><th>Pool Fee Incl.</th><th>Net / Worst-Case (USD)</th><th>Status &amp; Diagnostics</th></tr></thead><tbody>' +
          latest.evaluatedRoutes.map((r) => {
            const q = r.quote;
            const p = r.profitability;
            const d = r.diagnostics;
            const statusTag = r.accepted
              ? '<span class="badge ok">ACCEPTED</span>'
              : (d && d.outcomeKind === 'technical-failure')
                ? '<span class="badge warn">TECH FAILURE</span>'
                : '<span class="badge bad">MARKET REJECTED</span>';
            const reasons = (r.rejectionReasons || []).join('; ');
            const causes = d && Array.isArray(d.diagnosticCauses) && d.diagnosticCauses.length > 0
              ? 'Causes: ' + d.diagnosticCauses.join(', ')
              : '';
            const detPct = d && d.sizeDeteriorationBps !== undefined
              ? formatBpsPct(d.sizeDeteriorationBps)
              : '-';
            const outCell = q
              ? '<span title="' + escapeHtml(formatUsd(q.amountOut, 6, true) + ' / ' + formatUsd(q.minAmountOut, 6, true)) + '">' +
                escapeHtml(formatUsd(q.amountOut, 6) + ' / ' + formatUsd(q.minAmountOut, 6)) + '</span>'
              : '-';
            const gasCell = p
              ? '<span title="' + escapeHtml(formatUsd(p.estimatedGasCostInQuote, 6, true)) + '">' +
                escapeHtml(formatUsd(p.estimatedGasCostInQuote, 6) + ' (' + (r.gasEstimationSource || '-') + ')') + '</span>'
              : '-';
            const netCell = p
              ? '<span title="Expected: ' + escapeHtml(formatUsd(p.netProfit, 6, true)) + ' | Worst: ' + escapeHtml(formatUsd(p.worstCaseNetProfit ?? p.netProfit, 6, true)) + '">' +
                escapeHtml(formatUsd(p.netProfit, 6) + ' / ' + formatUsd(p.worstCaseNetProfit ?? p.netProfit, 6)) + '</span>'
              : '-';
            return '<tr><td>' + escapeHtml(r.route.id) + renderRouteDetails(r) + '</td><td>' + escapeHtml(r.route.kind) + '</td><td>' +
              outCell + '</td><td>' + escapeHtml(detPct) + '</td><td>' + gasCell + '</td><td>' +
              (q ? escapeHtml(String(q.poolFeeIncludedInOutput)) : '-') + '</td><td>' +
              netCell + '</td><td>' + statusTag +
              (causes ? '<div style="color:var(--accent);margin-top:4px">' + escapeHtml(causes) + '</div>' : '') +
              (reasons ? '<div style="color:var(--muted);margin-top:4px">' + escapeHtml(reasons) + '</div>' : '') +
              '</td></tr>';
          }).join('') + '</tbody></table>';
    }

    el('scan-btn').addEventListener('click', async () => {
      el('scan-error').textContent = '';
      el('scan-btn').disabled = true;
      try {
        const res = await fetch('/api/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        const body = await res.json();
        if (!res.ok) {
          el('scan-error').textContent = body.error || 'Scan failed';
        }
      } catch (err) {
        el('scan-error').textContent = err instanceof Error ? err.message : String(err);
      } finally {
        await refresh();
      }
    });

    refresh();
  </script>
</body>
</html>`;
}

/**
 * Creates the simulation-only HTTP dashboard and telemetry API server.
 */
export function createDashboardServer(options: DashboardServerOptions): Server {
  assertSimulationSafety();

  const defaultBorrowAmount = options.defaultBorrowAmount ?? 100_000_000_000n;
  const rpcUrl = options.rpcUrl?.trim() ?? "";
  let cachedClient: PublicClient | undefined;

  const executeScan = async (borrowAmount: bigint): Promise<ScanReport> => {
    if (options.runScan) {
      return options.runScan(borrowAmount);
    }
    if (!rpcUrl) {
      throw new Error("ETHEREUM_RPC_URL is not configured; read-only live scan unavailable");
    }
    cachedClient ??= createEthereumReadClient(rpcUrl);
    return scanPinnedBlock(cachedClient, {
      borrowAsset: ethereum.usdc,
      borrowAmount
    });
  };

  return createServer(async (req, res) => {
    try {
      const safety = assertSimulationSafety();
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (req.method === "GET" && url.pathname === "/") {
        sendHtml(res, renderDashboardHtml());
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/status") {
        const latest = options.store.getLatest();
        sendJson(res, 200, {
          chainId: ethereum.chainId,
          simulationOnly: safety.simulationOnly,
          executionEnabled: safety.executionEnabled,
          rpcConfigured: Boolean(rpcUrl || options.runScan),
          scanCount: options.store.listScans(1000).length,
          latestBlockNumber: latest?.blockNumber ?? null
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/telemetry") {
        sendJson(res, 200, {
          latest: options.store.getLatest() ?? null,
          history: options.store.listScans(20),
          rejectionBreakdown: options.store.getRejectionBreakdown()
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/scan") {
        const body = await readJsonBody(req);
        const borrowAmount =
          typeof body.borrowAmount === "string" && body.borrowAmount.trim() !== ""
            ? BigInt(body.borrowAmount)
            : defaultBorrowAmount;

        if (borrowAmount <= 0n) {
          sendJson(res, 400, { error: "borrowAmount must be positive" });
          return;
        }
        if (!rpcUrl && !options.runScan) {
          sendJson(res, 400, { error: "ETHEREUM_RPC_URL is not configured; cannot run live scan" });
          return;
        }

        const report = await executeScan(borrowAmount);
        const serialized = options.store.recordScan(report);
        sendJson(res, 200, serialized);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(res, 500, { error: message });
    }
  });
}
