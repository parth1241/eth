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
  encodeDeployData,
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

const anvilForkChain = {
  ...mainnet,
  id: ethereum.simulationChainId
} as const;

const erc20Abi = parseAbi([
  "function approve(address spender, uint256 value) external returns (bool)",
  "function transfer(address to, uint256 value) external returns (bool)",
  "function balanceOf(address account) external view returns (uint256)"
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
        "--chain-id",
        String(ethereum.simulationChainId),
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--silent"
      ],
      { stdio: "pipe" }
    );

    const probeClient = createPublicClient({
      chain: anvilForkChain,
      transport: http(localRpcUrl),
      cacheTime: 0
    });
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        const block = await probeClient.getBlockNumber();
        if (block === PINNED_FORK_BLOCK) break;
      } catch {
        // Wait for anvil startup
      }
      await delay(250);
    }

    const walletClient = createWalletClient({
      chain: anvilForkChain,
      transport: http(localRpcUrl)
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

  afterAll(() => {
    if (anvilProcess && !anvilProcess.killed) {
      anvilProcess.kill("SIGTERM");
    }
  });

  it("blocks receiver deployment on chainId 1 (Ethereum Mainnet)", async () => {
    const port = await getFreePort();
    const mainnetSimUrl = `http://127.0.0.1:${port}`;
    const mainnetChainAnvil = spawn(
      ANVIL_BIN!,
      ["--chain-id", "1", "--host", "127.0.0.1", "--port", String(port), "--silent"],
      { stdio: "pipe" }
    );

    try {
      const pub = createPublicClient({ chain: mainnet, transport: http(mainnetSimUrl), cacheTime: 0 });
      for (let attempt = 0; attempt < 30; attempt++) {
        try {
          await pub.getChainId();
          break;
        } catch {
          await delay(100);
        }
      }

      const wallet = createWalletClient({ chain: mainnet, transport: http(mainnetSimUrl) });
      const [acct] = await wallet.getAddresses();
      const compiled = compileSimulationReceiver();
      const deployArgs = [
        canonicalProtocols.aaveV3.pool,
        acct!,
        [canonicalProtocols.uniswapV3.swapRouter02],
        [ethereum.usdc, canonicalProtocols.weth9]
      ] as const;

      await expect(
        pub.call({
          account: acct!,
          data: encodeDeployData({
            abi: compiled.abi,
            bytecode: compiled.bytecode,
            args: [...deployArgs]
          })
        })
      ).rejects.toThrow();

      const deployTx = await wallet.deployContract({
        account: acct!,
        abi: compiled.abi,
        bytecode: compiled.bytecode,
        args: [...deployArgs]
      });
      const deployReceipt = await pub.waitForTransactionReceipt({ hash: deployTx });
      expect(deployReceipt.status).toBe("reverted");
    } finally {
      if (!mainnetChainAnvil.killed) {
        mainnetChainAnvil.kill("SIGTERM");
      }
    }
  }, 30_000);

  it("enforces negative invariants and executes an unsubsidized profitable arbitrage on pinned fork", async () => {
    const publicClient = createPublicClient({
      chain: anvilForkChain,
      transport: http(localRpcUrl, { timeout: 30_000 }),
      cacheTime: 0
    });
    const testClient = createTestClient({
      chain: anvilForkChain,
      mode: "anvil",
      transport: http(localRpcUrl, { timeout: 30_000 })
    });
    const walletClient = createWalletClient({
      chain: anvilForkChain,
      transport: http(localRpcUrl, { timeout: 30_000 })
    });
    const compiled = compileSimulationReceiver();

    const borrowAmount = 10_000_000_000n; // 10,000 USDC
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
    expect(baselineReport.verifiedDeployments.length).toBe(2);
    expect(baselineReport.verifiedPools.length).toBeGreaterThan(0);

    const unsubsidizedQuote = baselineReport.evaluatedRoutes.find((r) => r.quote !== undefined)?.quote;
    expect(unsubsidizedQuote).toBeDefined();

    // 1. Exact encoded call fails when repayment / minimum profit conditions are not met on unsubsidized spread.
    const strictEncoded = encodeRouteSimulationCall({
      quote: unsubsidizedQuote!,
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

    // 5. Genuine unsubsidized profitable arbitrage test:
    //    Confirm receiver starts with ZERO USDC, move an external pool price via a separate trader swap,
    //    and prove the swaps independently repay principal + premium + minProfit with zero subsidy.
    const initialReceiverBalance = await publicClient.readContract({
      address: ethereum.usdc,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [receiverAddress],
      blockNumber: deployBlock
    });
    expect(initialReceiverBalance).toBe(0n);

    // An external trader (ownerAddress, NOT the receiver) buys WETH on Uniswap V2,
    // creating a real price discrepancy relative to Uniswap V3 without subsidizing the receiver.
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

    // Verify receiver still holds 0 USDC before executing the flash-loan arbitrage.
    const balanceRightBeforeArb = await publicClient.readContract({
      address: ethereum.usdc,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [receiverAddress],
      blockNumber: dislocatedBlock
    });
    expect(balanceRightBeforeArb).toBe(0n);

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

    const winningEncoded = encodeRouteSimulationCall({
      quote: winningRoute!.quote!,
      minProfit: desiredMinProfit,
      receiverAbi: compiled.abi,
      maxQuoteAgeMs: 60_000
    });

    // Verify eth_call succeeds at dislocatedBlock with minProfit enforced, then execute on fork.
    await simulateEncodedRouteCall(
      publicClient,
      receiverAddress,
      ownerAddress,
      winningEncoded,
      dislocatedBlock
    );

    // Execute full flashLoanSimple -> executeOperation -> swap -> repayment transaction on the local simulation chain.
    const execHash = await walletClient.sendTransaction({
      account: ownerAddress,
      to: receiverAddress,
      data: winningEncoded.calldata,
      gas: winningRoute!.quote!.totalGasEstimate
    });
    const execReceipt = await publicClient.waitForTransactionReceipt({ hash: execHash });
    expect(execReceipt.status).toBe("success");

    // Verify full-route gas estimate covered actual transaction gasUsed.
    expect(winningRoute!.quote!.totalGasEstimate).toBeGreaterThanOrEqual(execReceipt.gasUsed);

    // Verify receiver independently earned >= desiredMinProfit from swaps with zero subsidy.
    const finalReceiverBalance = await publicClient.readContract({
      address: ethereum.usdc,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [receiverAddress],
      blockNumber: execReceipt.blockNumber
    });
    const actualBalanceGain = finalReceiverBalance - balanceRightBeforeArb;
    expect(actualBalanceGain).toBeGreaterThanOrEqual(desiredMinProfit);
  }, 90_000);
});
