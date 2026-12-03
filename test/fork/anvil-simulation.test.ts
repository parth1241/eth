import "dotenv/config";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeFunctionData,
  http,
  parseAbi,
  type Address
} from "viem";
import { mainnet } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ethereum } from "../../src/config/ethereum.js";
import { canonicalProtocols } from "../../src/config/protocols.js";
import { tokens } from "../../src/config/tokens.js";
import { compileSimulationReceiver } from "../../src/execution/compiler.js";
import {
  encodeRouteSimulationCall,
  simulateEncodedRouteCall
} from "../../src/execution/routeEncoder.js";
import { scanPinnedBlock } from "../../src/scanner/scanner.js";

const PINNED_FORK_BLOCK = 21_000_000n;
const FORK_RPC_URL = process.env.FORK_RPC_URL?.trim() ?? "";
const REQUIRE_FORK = process.env.RUN_FORK_TESTS === "true";

function resolveAnvilPath(): string | null {
  const candidates = ["anvil", join(homedir(), ".foundry/bin/anvil")];
  for (const candidate of candidates) {
    if (candidate !== "anvil" && !existsSync(candidate)) continue;
    try {
      execFileSync(candidate, ["--version"], { stdio: "ignore" });
      return candidate;
    } catch {
      // Try next candidate
    }
  }
  return null;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Could not allocate local port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

const ANVIL_BIN = resolveAnvilPath();
const CAN_RUN_FORK = Boolean(FORK_RPC_URL) && ANVIL_BIN !== null;

if (REQUIRE_FORK && !CAN_RUN_FORK) {
  throw new Error(
    `RUN_FORK_TESTS=true requires both FORK_RPC_URL and anvil binary (FORK_RPC_URL set=${Boolean(
      FORK_RPC_URL
    )}, anvil installed=${ANVIL_BIN !== null})`
  );
}

describe.skipIf(!CAN_RUN_FORK)("Anvil pinned fork simulation", () => {
  let anvilProcess: ChildProcessWithoutNullStreams | undefined;
  let localRpcUrl = "";
  let receiverAddress: Address;
  let ownerAddress: Address;

  beforeAll(async () => {
    const port = await getFreePort();
    localRpcUrl = `http://127.0.0.1:${port}`;

    anvilProcess = spawn(
      ANVIL_BIN!,
      [
        "--fork-url",
        FORK_RPC_URL,
        "--fork-block-number",
        PINNED_FORK_BLOCK.toString(),
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--silent"
      ],
      { stdio: "pipe" }
    );

    const probeClient = createPublicClient({ chain: mainnet, transport: http(localRpcUrl) });
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        const block = await probeClient.getBlockNumber();
        if (block === PINNED_FORK_BLOCK) break;
      } catch {
        // Wait for anvil startup
      }
      await delay(250);
    }

    const walletClient = createWalletClient({ chain: mainnet, transport: http(localRpcUrl) });
    const accounts = await walletClient.getAddresses();
    if (!accounts[0]) {
      throw new Error("Anvil returned no unlocked simulation accounts");
    }
    ownerAddress = accounts[0];

    const compiled = compileSimulationReceiver();
    const deployHash = await walletClient.deployContract({
      account: ownerAddress,
      abi: compiled.abi,
      bytecode: compiled.bytecode,
      args: [
        canonicalProtocols.aaveV3.pool,
        ownerAddress,
        [
          canonicalProtocols.uniswapV3.swapRouter02,
          canonicalProtocols.uniswapV2.router02
        ],
        tokens.filter((t) => t.enabledForScanning).map((t) => t.address)
      ]
    });

    const receipt = await probeClient.waitForTransactionReceipt({ hash: deployHash });
    if (!receipt.contractAddress) {
      throw new Error("Receiver deployment receipt missing contractAddress");
    }
    receiverAddress = receipt.contractAddress;
  }, 60_000);

  afterAll(() => {
    if (anvilProcess && !anvilProcess.killed) {
      anvilProcess.kill("SIGTERM");
    }
  });

  it("verifies live Aave/DEX state and enforces repayment, profit, caller, and allowlist invariants at pinned block", async () => {
    const publicClient = createPublicClient({
      chain: mainnet,
      transport: http(localRpcUrl),
      cacheTime: 0
    });
    const testClient = createTestClient({
      chain: mainnet,
      mode: "anvil",
      transport: http(localRpcUrl)
    });
    const compiled = compileSimulationReceiver();

    const borrowAmount = 10_000_000_000n; // 10,000 USDC
    const deployBlock = await publicClient.getBlockNumber();
    const receiverCode = await publicClient.getCode({ address: receiverAddress, blockNumber: deployBlock });
    expect(receiverCode && receiverCode !== "0x").toBe(true);

    const report = await scanPinnedBlock(publicClient, {
      borrowAsset: ethereum.usdc,
      borrowAmount,
      blockNumber: PINNED_FORK_BLOCK,
      tokens,
      discoveryBounds: {
        maxPoolsPerPair: 2,
        maxCrossDexRoutes: 2,
        maxTriangularRoutes: 2,
        requireDistinctDexForCrossDex: true
      },
      slippageBps: 50n,
      minProfit: 1_000_000n,
      maxQuoteAgeMs: 60_000
    });

    expect(report.blockNumber).toBe(PINNED_FORK_BLOCK);
    expect(report.aaveSnapshot.isFlashLoanReady).toBe(true);
    expect(report.verifiedDeployments.length).toBe(2);
    expect(report.verifiedPools.length).toBeGreaterThan(0);

    const quotedRoute = report.evaluatedRoutes.find((r) => r.quote !== undefined)?.quote;
    expect(quotedRoute).toBeDefined();

    // 1. Exact encoded call fails when repayment / minimum profit conditions are not met on unsubsidized spread.
    const strictEncoded = encodeRouteSimulationCall({
      quote: quotedRoute!,
      minProfit: borrowAmount,
      receiverAbi: compiled.abi,
      maxQuoteAgeMs: 60_000
    });
    await expect(
      simulateEncodedRouteCall(publicClient, receiverAddress, ownerAddress, strictEncoded, deployBlock)
    ).rejects.toThrow();

    // 2. Rejects unauthorized executeOperation caller (not Aave Pool).
    const badCallerData = encodeFunctionData({
      abi: compiled.abi,
      functionName: "executeOperation",
      args: [ethereum.usdc, borrowAmount, 5_000_000n, receiverAddress, "0x"]
    });
    await expect(
      publicClient.call({
        to: receiverAddress,
        account: ownerAddress,
        data: badCallerData,
        blockNumber: deployBlock
      })
    ).rejects.toThrow();

    // 3. Rejects invalid initiator when impersonating Aave Pool.
    await testClient.impersonateAccount({ address: canonicalProtocols.aaveV3.pool });
    await testClient.setBalance({
      address: canonicalProtocols.aaveV3.pool,
      value: 10n ** 18n
    });
    const badInitiatorData = encodeFunctionData({
      abi: compiled.abi,
      functionName: "executeOperation",
      args: [ethereum.usdc, borrowAmount, 5_000_000n, ownerAddress, "0x"]
    });
    await expect(
      publicClient.call({
        to: receiverAddress,
        account: canonicalProtocols.aaveV3.pool,
        data: badInitiatorData,
        blockNumber: deployBlock
      })
    ).rejects.toThrow();
    await testClient.stopImpersonatingAccount({ address: canonicalProtocols.aaveV3.pool });

    // 4. Rejects unallowlisted router directly on contract.
    const badRouterCalldata = encodeFunctionData({
      abi: compiled.abi,
      functionName: "simulateFlashLoanArbitrage",
      args: [
        ethereum.usdc,
        borrowAmount,
        [
          {
            dexKind: 1,
            router: "0x000000000000000000000000000000000000dEaD",
            tokenIn: ethereum.usdc,
            tokenOut: canonicalProtocols.weth9,
            fee: 0,
            minAmountOut: 1n
          },
          {
            dexKind: 1,
            router: canonicalProtocols.uniswapV2.router02,
            tokenIn: canonicalProtocols.weth9,
            tokenOut: ethereum.usdc,
            fee: 0,
            minAmountOut: 1n
          }
        ],
        0n
      ]
    });
    await expect(
      publicClient.call({
        to: receiverAddress,
        account: ownerAddress,
        data: badRouterCalldata,
        blockNumber: deployBlock
      })
    ).rejects.toThrow();

    // 5. Exercise full exact Aave flashLoanSimple -> executeOperation -> repayment success path
    //    when the receiver holds enough USDC buffer to cover swap fees + premium + minProfit.
    const aTokenUsdcHolder = report.aaveSnapshot.aToken;
    const erc20TransferAbi = parseAbi([
      "function transfer(address to, uint256 value) external returns (bool)",
      "function balanceOf(address account) external view returns (uint256)"
    ]);

    const premium = (borrowAmount * report.aaveSnapshot.flashLoanPremiumBps + 9_999n) / 10_000n;
    const shortfall =
      quotedRoute!.amountOut < borrowAmount + premium
        ? borrowAmount + premium - quotedRoute!.amountOut
        : 0n;
    const desiredMinProfit = 500_000n; // 0.5 USDC
    const topUpBuffer = shortfall + desiredMinProfit + 20_000_000n;

    await testClient.impersonateAccount({ address: aTokenUsdcHolder });
    await testClient.setBalance({ address: aTokenUsdcHolder, value: 10n ** 18n });
    const walletClient = createWalletClient({ chain: mainnet, transport: http(localRpcUrl) });
    const fundHash = await walletClient.writeContract({
      account: aTokenUsdcHolder,
      address: ethereum.usdc,
      abi: erc20TransferAbi,
      functionName: "transfer",
      args: [receiverAddress, topUpBuffer]
    });
    const fundReceipt = await publicClient.waitForTransactionReceipt({ hash: fundHash });
    expect(fundReceipt.status).toBe("success");
    await testClient.stopImpersonatingAccount({ address: aTokenUsdcHolder });

    const fundedEncoded = encodeRouteSimulationCall({
      quote: quotedRoute!,
      minProfit: desiredMinProfit,
      receiverAbi: compiled.abi,
      maxQuoteAgeMs: 60_000
    });
    const simResult = await simulateEncodedRouteCall(
      publicClient,
      receiverAddress,
      ownerAddress,
      fundedEncoded,
      fundReceipt.blockNumber
    );
    expect(simResult).toBeDefined();
  }, 60_000);
});
