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
  decodeErrorResult,
  encodeDeployData,
  encodeFunctionData,
  http,
  parseAbi,
  parseEventLogs,
  type Abi,
  type Address,
  type Hex,
  type PublicClient
} from "viem";
import { mainnet } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ethereum } from "../../src/config/ethereum.js";
import { canonicalProtocols } from "../../src/config/protocols.js";
import { assertSimulationSafety } from "../../src/config/safety.js";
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

const anvilForkChain = {
  ...mainnet,
  id: ethereum.simulationChainId
} as const;

const erc20Abi = parseAbi([
  "function approve(address spender, uint256 value) external returns (bool)",
  "function allowance(address owner, address spender) external view returns (uint256)",
  "function transfer(address to, uint256 value) external returns (bool)",
  "function balanceOf(address account) external view returns (uint256)"
]);

const aaveFlashLoanEventAbi = parseAbi([
  "event FlashLoan(address indexed target, address initiator, address indexed asset, uint256 amount, uint8 interestRateMode, uint256 premium, uint16 indexed referralCode)"
]);

const uniswapV2RouterAbi = [
  {
    type: "function",
    name: "swapExactTokensForTokens",
    stateMutability: "nonpayable",
    inputs: [
      { name: "amountIn", type: "uint256" },
      { name: "amountOutMin", type: "uint256" },
      { name: "path", type: "address[]" },
      { name: "to", type: "address" },
      { name: "deadline", type: "uint256" }
    ],
    outputs: [{ name: "amounts", type: "uint256[]" }]
  }
] as const;

interface ManagedAnvil {
  process: ChildProcessWithoutNullStreams;
  rpcUrl: string;
  stderrLines: string[];
}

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

async function startAnvil(
  anvilBin: string,
  extraArgs: string[],
  expectedChainId: number,
  expectedBlock?: bigint
): Promise<ManagedAnvil> {
  const port = await getFreePort();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const stderrLines: string[] = [];
  let exitedCode: number | null = null;

  const proc = spawn(
    anvilBin,
    ["--host", "127.0.0.1", "--port", String(port), "--silent", ...extraArgs],
    { stdio: "pipe" }
  );

  proc.stderr.on("data", (chunk: Buffer) => {
    stderrLines.push(chunk.toString("utf8").trim());
    if (stderrLines.length > 25) stderrLines.shift();
  });
  proc.on("exit", (code) => {
    exitedCode = code;
  });

  const probeClient = createPublicClient({
    chain: expectedChainId === 1 ? mainnet : anvilForkChain,
    transport: http(rpcUrl, { timeout: 5_000 }),
    cacheTime: 0
  });

  for (let attempt = 0; attempt < 60; attempt++) {
    if (exitedCode !== null) {
      throw new Error(
        `Anvil exited early (code=${exitedCode}): ${stderrLines.join(" | ") || "no stderr"}`
      );
    }
    try {
      const chainId = await probeClient.getChainId();
      const block = await probeClient.getBlockNumber();
      if (chainId === expectedChainId && (expectedBlock === undefined || block === expectedBlock)) {
        return { process: proc, rpcUrl, stderrLines };
      }
    } catch {
      // Wait for Anvil RPC readiness
    }
    await delay(250);
  }

  await stopAnvil({ process: proc, rpcUrl, stderrLines });
  throw new Error(
    `Timed out waiting for Anvil (chainId=${expectedChainId}): ${stderrLines.join(" | ") || "no stderr"}`
  );
}

async function stopAnvil(managed: ManagedAnvil | undefined): Promise<void> {
  if (!managed) return;
  const { process: proc } = managed;
  if (proc.exitCode !== null || proc.killed) return;

  await new Promise<void>((resolve) => {
    const forceTimer = setTimeout(() => {
      if (proc.exitCode === null) proc.kill("SIGKILL");
      resolve();
    }, 2_000);
    proc.once("exit", () => {
      clearTimeout(forceTimer);
      resolve();
    });
    proc.kill("SIGTERM");
  });
}

function extractRevertHex(error: unknown): Hex | null {
  const visited = new Set<unknown>();
  const chain: Array<Record<string, unknown>> = [];
  let current: unknown = error;
  while (current && typeof current === "object" && !visited.has(current)) {
    visited.add(current);
    const obj = current as Record<string, unknown>;
    chain.push(obj);
    current = obj.cause;
  }

  // First pass: prefer full ABI-encoded `data` from the inner RPC error.
  for (const obj of chain) {
    if (typeof obj.data === "string" && obj.data.startsWith("0x") && obj.data.length >= 10) {
      return obj.data as Hex;
    }
  }

  // Second pass: reconstruct `custom error 0x<sel>: <args>` or raw hex from message strings.
  for (const obj of chain) {
    const text = `${typeof obj.details === "string" ? obj.details : ""} ${
      typeof obj.shortMessage === "string" ? obj.shortMessage : ""
    } ${typeof obj.message === "string" ? obj.message : ""}`;
    const customMatch = text.match(/0x([0-9a-fA-F]{8}):\s*([0-9a-fA-F]+)/);
    if (customMatch) {
      return `0x${customMatch[1]}${customMatch[2]}` as Hex;
    }
    const rawMatch = text.match(/0x[0-9a-fA-F]{8,}/);
    if (rawMatch) {
      return rawMatch[0] as Hex;
    }
  }

  return null;
}

async function expectCustomRevert(
  promise: Promise<unknown>,
  abi: Abi,
  expectedErrorNames: readonly string[]
): Promise<string> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  if (!caught) {
    throw new Error(`Expected revert (${expectedErrorNames.join(" | ")}), but call succeeded`);
  }
  const revertHex = extractRevertHex(caught);
  if (!revertHex) {
    throw new Error(
      `Call reverted without decodable custom error data: ${
        caught instanceof Error ? caught.message : String(caught)
      }`
    );
  }
  const decoded = decodeErrorResult({ abi, data: revertHex });
  expect(expectedErrorNames).toContain(decoded.errorName);
  return decoded.errorName;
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
  let forkAnvil: ManagedAnvil | undefined;
  let receiverAddress: Address;
  let ownerAddress: Address;

  beforeAll(async () => {
    assertSimulationSafety();

    forkAnvil = await startAnvil(
      ANVIL_BIN!,
      [
        "--fork-url",
        FORK_RPC_URL,
        "--fork-block-number",
        PINNED_FORK_BLOCK.toString(),
        "--chain-id",
        String(ethereum.simulationChainId)
      ],
      ethereum.simulationChainId,
      PINNED_FORK_BLOCK
    );

    const probeClient = createPublicClient({
      chain: anvilForkChain,
      transport: http(forkAnvil.rpcUrl, { timeout: 30_000 }),
      cacheTime: 0
    });
    const walletClient = createWalletClient({
      chain: anvilForkChain,
      transport: http(forkAnvil.rpcUrl, { timeout: 30_000 })
    });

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
    if (!receipt.contractAddress || receipt.status !== "success") {
      throw new Error("Receiver deployment failed on simulation chain");
    }
    receiverAddress = receipt.contractAddress;
  }, 60_000);

  afterAll(async () => {
    await stopAnvil(forkAnvil);
  });

  it("blocks receiver deployment and simulation calls on chainId 1 (Ethereum Mainnet)", async () => {
    let mainnetAnvil: ManagedAnvil | undefined;
    try {
      mainnetAnvil = await startAnvil(ANVIL_BIN!, ["--chain-id", "1"], 1);
      const pub = createPublicClient({
        chain: mainnet,
        transport: http(mainnetAnvil.rpcUrl, { timeout: 10_000 }),
        cacheTime: 0
      });
      expect(await pub.getChainId()).toBe(1);

      const wallet = createWalletClient({
        chain: mainnet,
        transport: http(mainnetAnvil.rpcUrl, { timeout: 10_000 })
      });
      const [acct] = await wallet.getAddresses();
      const compiled = compileSimulationReceiver();
      const deployArgs = [
        canonicalProtocols.aaveV3.pool,
        acct!,
        [canonicalProtocols.uniswapV3.swapRouter02],
        [ethereum.usdc, canonicalProtocols.weth9]
      ] as const;

      await expectCustomRevert(
        pub.call({
          account: acct!,
          data: encodeDeployData({
            abi: compiled.abi,
            bytecode: compiled.bytecode,
            args: [...deployArgs]
          })
        }),
        compiled.abi,
        ["MainnetExecutionForbidden"]
      );

      const deployTx = await wallet.deployContract({
        account: acct!,
        abi: compiled.abi,
        bytecode: compiled.bytecode,
        args: [...deployArgs]
      });
      const deployReceipt = await pub.waitForTransactionReceipt({ hash: deployTx });
      expect(deployReceipt.status).toBe("reverted");
    } finally {
      await stopAnvil(mainnetAnvil);
    }
  }, 30_000);

  it("enforces negative invariants and executes an unsubsidized profitable arbitrage on pinned fork", async () => {
    const publicClient: PublicClient = createPublicClient({
      chain: anvilForkChain,
      transport: http(forkAnvil!.rpcUrl, { timeout: 30_000 }),
      cacheTime: 0
    });
    const testClient = createTestClient({
      chain: anvilForkChain,
      mode: "anvil",
      transport: http(forkAnvil!.rpcUrl, { timeout: 30_000 })
    });
    const walletClient = createWalletClient({
      chain: anvilForkChain,
      transport: http(forkAnvil!.rpcUrl, { timeout: 30_000 })
    });
    const compiled = compileSimulationReceiver();

    // Confirm local simulation chain ID is 31337, never Mainnet (1).
    expect(await publicClient.getChainId()).toBe(ethereum.simulationChainId);
    expect(await publicClient.getChainId()).not.toBe(1);

    const borrowAmount = 10_000_000_000n; // 10,000 USDC (6 decimals)
    const deployBlock = await publicClient.getBlockNumber();
    const receiverCode = await publicClient.getCode({ address: receiverAddress, blockNumber: deployBlock });
    expect(receiverCode && receiverCode !== "0x").toBe(true);

    const baselineReport = await scanPinnedBlock(publicClient, {
      borrowAsset: ethereum.usdc,
      borrowAmount,
      blockNumber: PINNED_FORK_BLOCK,
      currentBlockNumber: PINNED_FORK_BLOCK,
      allowedChainId: ethereum.simulationChainId,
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

    expect(baselineReport.blockNumber).toBe(PINNED_FORK_BLOCK);
    expect(baselineReport.aaveSnapshot.isFlashLoanReady).toBe(true);
    expect(baselineReport.verifiedDeployments).toHaveLength(2);
    expect(baselineReport.verifiedPools.length).toBeGreaterThan(0);

    const expectedPremium =
      (borrowAmount * baselineReport.aaveSnapshot.flashLoanPremiumBps + 9_999n) / 10_000n;
    expect(expectedPremium).toBe(5_000_000n); // 5 bps of 10,000 USDC = 5 USDC

    const unsubsidizedQuote = baselineReport.evaluatedRoutes.find((r) => r.quote !== undefined)?.quote;
    expect(unsubsidizedQuote).toBeDefined();

    // 1. Unsubsidized spread fails with InsufficientRepayment / InsufficientProfit.
    const strictEncoded = encodeRouteSimulationCall({
      quote: unsubsidizedQuote!,
      minProfit: borrowAmount,
      receiverAbi: compiled.abi,
      maxQuoteAgeMs: 60_000
    });
    await expectCustomRevert(
      simulateEncodedRouteCall(publicClient, receiverAddress, ownerAddress, strictEncoded, deployBlock),
      compiled.abi,
      ["InsufficientRepayment", "InsufficientProfit"]
    );

    // 2. Rejects unauthorized executeOperation caller (CallerNotAavePool).
    const badCallerData = encodeFunctionData({
      abi: compiled.abi,
      functionName: "executeOperation",
      args: [ethereum.usdc, borrowAmount, expectedPremium, receiverAddress, "0x"]
    });
    await expectCustomRevert(
      publicClient.call({
        to: receiverAddress,
        account: ownerAddress,
        data: badCallerData,
        blockNumber: deployBlock
      }),
      compiled.abi,
      ["CallerNotAavePool"]
    );

    // 3. Rejects invalid initiator when impersonating Aave Pool (InvalidInitiator).
    await testClient.impersonateAccount({ address: canonicalProtocols.aaveV3.pool });
    await testClient.setBalance({
      address: canonicalProtocols.aaveV3.pool,
      value: 10n ** 18n
    });
    const badInitiatorData = encodeFunctionData({
      abi: compiled.abi,
      functionName: "executeOperation",
      args: [ethereum.usdc, borrowAmount, expectedPremium, ownerAddress, "0x"]
    });
    await expectCustomRevert(
      publicClient.call({
        to: receiverAddress,
        account: canonicalProtocols.aaveV3.pool,
        data: badInitiatorData,
        blockNumber: deployBlock
      }),
      compiled.abi,
      ["InvalidInitiator"]
    );
    await testClient.stopImpersonatingAccount({ address: canonicalProtocols.aaveV3.pool });

    // 4. Rejects unallowlisted router directly on contract (RouterNotAllowlisted).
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
    await expectCustomRevert(
      publicClient.call({
        to: receiverAddress,
        account: ownerAddress,
        data: badRouterCalldata,
        blockNumber: deployBlock
      }),
      compiled.abi,
      ["RouterNotAllowlisted"]
    );

    // 5. Rejects unallowlisted token directly on contract (TokenNotAllowlisted).
    const badTokenCalldata = encodeFunctionData({
      abi: compiled.abi,
      functionName: "simulateFlashLoanArbitrage",
      args: [
        "0x000000000000000000000000000000000000dEaD",
        borrowAmount,
        [
          {
            dexKind: 1,
            router: canonicalProtocols.uniswapV2.router02,
            tokenIn: "0x000000000000000000000000000000000000dEaD",
            tokenOut: canonicalProtocols.weth9,
            fee: 0,
            minAmountOut: 1n
          },
          {
            dexKind: 1,
            router: canonicalProtocols.uniswapV2.router02,
            tokenIn: canonicalProtocols.weth9,
            tokenOut: "0x000000000000000000000000000000000000dEaD",
            fee: 0,
            minAmountOut: 1n
          }
        ],
        0n
      ]
    });
    await expectCustomRevert(
      publicClient.call({
        to: receiverAddress,
        account: ownerAddress,
        data: badTokenCalldata,
        blockNumber: deployBlock
      }),
      compiled.abi,
      ["TokenNotAllowlisted"]
    );

    // 6. Genuine unsubsidized profitable arbitrage test:
    //    Verify receiver holds 0 USDC, execute an external trader swap on Uniswap V2 to create
    //    a real price discrepancy, then run the full Aave flashLoanSimple -> executeOperation -> swap -> repayment flow.
    const initialReceiverBalance = await publicClient.readContract({
      address: ethereum.usdc,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [receiverAddress],
      blockNumber: deployBlock
    });
    expect(initialReceiverBalance).toBe(0n);

    const aTokenUsdcHolder = baselineReport.aaveSnapshot.aToken;
    const marketMoveUsdc = 500_000_000_000n; // 500,000 USDC
    await testClient.impersonateAccount({ address: aTokenUsdcHolder });
    await testClient.setBalance({ address: aTokenUsdcHolder, value: 10n ** 18n });
    const whaleFundHash = await walletClient.writeContract({
      account: aTokenUsdcHolder,
      address: ethereum.usdc,
      abi: erc20Abi,
      functionName: "transfer",
      args: [ownerAddress, marketMoveUsdc]
    });
    const whaleFundReceipt = await publicClient.waitForTransactionReceipt({ hash: whaleFundHash });
    expect(whaleFundReceipt.status).toBe("success");
    await testClient.stopImpersonatingAccount({ address: aTokenUsdcHolder });

    const approveRouterHash = await walletClient.writeContract({
      account: ownerAddress,
      address: ethereum.usdc,
      abi: erc20Abi,
      functionName: "approve",
      args: [canonicalProtocols.uniswapV2.router02, marketMoveUsdc]
    });
    await publicClient.waitForTransactionReceipt({ hash: approveRouterHash });

    const latestForkBlock = await publicClient.getBlock();
    const dislocationSwapHash = await walletClient.writeContract({
      account: ownerAddress,
      address: canonicalProtocols.uniswapV2.router02,
      abi: uniswapV2RouterAbi,
      functionName: "swapExactTokensForTokens",
      args: [
        marketMoveUsdc,
        1n,
        [ethereum.usdc, canonicalProtocols.weth9],
        ownerAddress,
        latestForkBlock.timestamp + 300n
      ]
    });
    const dislocationReceipt = await publicClient.waitForTransactionReceipt({ hash: dislocationSwapHash });
    expect(dislocationReceipt.status).toBe("success");

    const dislocatedBlock = dislocationReceipt.blockNumber;
    const desiredMinProfit = 1_000_000n; // $1.00 USDC net profit after repayment

    // Confirm receiver still has 0 USDC before flash loan (zero subsidy).
    const balanceRightBeforeArb = await publicClient.readContract({
      address: ethereum.usdc,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [receiverAddress],
      blockNumber: dislocatedBlock
    });
    expect(balanceRightBeforeArb).toBe(0n);

    const aaveUsdcBeforeArb = await publicClient.readContract({
      address: ethereum.usdc,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [aTokenUsdcHolder],
      blockNumber: dislocatedBlock
    });

    const arbScan = await scanPinnedBlock(publicClient, {
      borrowAsset: ethereum.usdc,
      borrowAmount,
      blockNumber: dislocatedBlock,
      allowedChainId: ethereum.simulationChainId,
      tokens,
      discoveryBounds: {
        maxPoolsPerPair: 3,
        maxCrossDexRoutes: 12,
        maxTriangularRoutes: 0,
        requireDistinctDexForCrossDex: false
      },
      simulationTarget: {
        receiverAddress,
        ownerAddress,
        receiverAbi: compiled.abi,
        blockNumber: dislocatedBlock
      },
      slippageBps: 50n,
      minProfit: desiredMinProfit,
      maxQuoteAgeMs: 60_000
    });

    const winningRoute = arbScan.evaluatedRoutes
      .filter((r) => r.accepted && r.quote && r.profitability)
      .sort((a, b) => (b.profitability!.netProfit > a.profitability!.netProfit ? 1 : -1))[0];
    expect(winningRoute).toBeDefined();
    expect(winningRoute!.gasEstimationSource).toBe("eth_estimateGas");
    expect(winningRoute!.profitability!.flashLoanPremium).toBe(expectedPremium);
    expect(winningRoute!.profitability!.repaymentAmount).toBe(borrowAmount + expectedPremium);

    const winningEncoded = encodeRouteSimulationCall({
      quote: winningRoute!.quote!,
      minProfit: desiredMinProfit,
      receiverAbi: compiled.abi,
      maxQuoteAgeMs: 60_000
    });

    // Also verify InsufficientProfit triggers when minProfit exceeds actual trade profit.
    const impossibleProfitCall = encodeRouteSimulationCall({
      quote: winningRoute!.quote!,
      minProfit: winningRoute!.profitability!.grossAfterRepayment + 1_000_000n,
      receiverAbi: compiled.abi,
      maxQuoteAgeMs: 60_000
    });
    await expectCustomRevert(
      simulateEncodedRouteCall(
        publicClient,
        receiverAddress,
        ownerAddress,
        impossibleProfitCall,
        dislocatedBlock
      ),
      compiled.abi,
      ["InsufficientProfit"]
    );

    // Execute full flashLoanSimple -> executeOperation -> swap -> repayment transaction on local chain 31337.
    const execHash = await walletClient.sendTransaction({
      account: ownerAddress,
      to: receiverAddress,
      data: winningEncoded.calldata,
      gas: winningRoute!.quote!.totalGasEstimate
    });
    const execReceipt = await publicClient.waitForTransactionReceipt({ hash: execHash });
    expect(execReceipt.status).toBe("success");

    // Verify Aave V3 FlashLoan event emitted with exact principal, premium, and initiator.
    const flashLoanEvents = parseEventLogs({
      abi: aaveFlashLoanEventAbi,
      logs: execReceipt.logs,
      eventName: "FlashLoan"
    });
    expect(flashLoanEvents).toHaveLength(1);
    const flEvent = flashLoanEvents[0]!;
    expect(flEvent.args.target.toLowerCase()).toBe(receiverAddress.toLowerCase());
    expect(flEvent.args.initiator.toLowerCase()).toBe(receiverAddress.toLowerCase());
    expect(flEvent.args.asset.toLowerCase()).toBe(ethereum.usdc.toLowerCase());
    expect(flEvent.args.amount).toBe(borrowAmount);
    expect(flEvent.args.premium).toBe(expectedPremium);

    // Verify full-route gas estimate covered actual transaction gasUsed.
    expect(winningRoute!.quote!.totalGasEstimate).toBeGreaterThanOrEqual(execReceipt.gasUsed);

    // Verify Aave reserve received exact principal + premium repayment.
    const aaveUsdcAfterArb = await publicClient.readContract({
      address: ethereum.usdc,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [aTokenUsdcHolder],
      blockNumber: execReceipt.blockNumber
    });
    expect(aaveUsdcAfterArb - aaveUsdcBeforeArb).toBe(expectedPremium);

    // Verify receiver independently earned exact quoted gross profit after repayment with zero subsidy.
    const finalReceiverBalance = await publicClient.readContract({
      address: ethereum.usdc,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [receiverAddress],
      blockNumber: execReceipt.blockNumber
    });
    const actualBalanceGain = finalReceiverBalance - balanceRightBeforeArb;
    expect(actualBalanceGain).toBeGreaterThanOrEqual(desiredMinProfit);
    expect(actualBalanceGain).toBe(winningRoute!.profitability!.grossAfterRepayment);

    // Verify zero leftover intermediate WETH and zero lingering router allowances on receiver.
    const [receiverWethBalance, v3Allowance, v2Allowance] = await Promise.all([
      publicClient.readContract({
        address: canonicalProtocols.weth9,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [receiverAddress],
        blockNumber: execReceipt.blockNumber
      }),
      publicClient.readContract({
        address: ethereum.usdc,
        abi: erc20Abi,
        functionName: "allowance",
        args: [receiverAddress, canonicalProtocols.uniswapV3.swapRouter02],
        blockNumber: execReceipt.blockNumber
      }),
      publicClient.readContract({
        address: ethereum.usdc,
        abi: erc20Abi,
        functionName: "allowance",
        args: [receiverAddress, canonicalProtocols.uniswapV2.router02],
        blockNumber: execReceipt.blockNumber
      })
    ]);
    expect(receiverWethBalance).toBe(0n);
    expect(v3Allowance).toBe(0n);
    expect(v2Allowance).toBe(0n);
  }, 90_000);
});
