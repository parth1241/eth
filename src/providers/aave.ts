import {
  createPublicClient,
  http,
  type Address,
  type PublicClient
} from "viem";
import { mainnet } from "viem/chains";
import { ethereum } from "../config/ethereum.js";

const poolAbi = [
  {
    type: "function",
    name: "FLASHLOAN_PREMIUM_TOTAL",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint128" }]
  },
  {
    type: "function",
    name: "getReserveData",
    stateMutability: "view",
    inputs: [{ name: "asset", type: "address" }],
    outputs: [{
      name: "",
      type: "tuple",
      components: [
        { name: "configuration", type: "tuple", components: [{ name: "data", type: "uint256" }] },
        { name: "liquidityIndex", type: "uint128" },
        { name: "currentLiquidityRate", type: "uint128" },
        { name: "variableBorrowIndex", type: "uint128" },
        { name: "currentVariableBorrowRate", type: "uint128" },
        { name: "lastUpdateTimestamp", type: "uint40" },
        { name: "id", type: "uint16" },
        { name: "aTokenAddress", type: "address" },
        { name: "stableDebtTokenAddress", type: "address" },
        { name: "variableDebtTokenAddress", type: "address" },
        { name: "interestRateStrategyAddress", type: "address" },
        { name: "accruedToTreasury", type: "uint128" },
        { name: "unbacked", type: "uint128" },
        { name: "isolationModeTotalDebt", type: "uint128" }
      ]
    }]
  }
] as const;

const erc20Abi = [{
  type: "function",
  name: "balanceOf",
  stateMutability: "view",
  inputs: [{ name: "account", type: "address" }],
  outputs: [{ name: "", type: "uint256" }]
}] as const;

interface ReserveData {
  configuration: { data: bigint };
  aTokenAddress: Address;
}

export interface AaveReserveSnapshot {
  chainId: number;
  blockNumber: bigint;
  pool: Address;
  asset: Address;
  aToken: Address;
  availableLiquidity: bigint;
  flashLoanPremiumBps: bigint;
  reserveActive: boolean;
  reserveFrozen: boolean;
  reservePaused: boolean;
  flashLoanEnabled: boolean;
  requestedAmountAvailable: boolean;
}

/** Read-only Aave reserve snapshot. All reads are pinned to one block. */
export async function inspectAaveReserve(
  client: PublicClient,
  asset: Address,
  requestedAmount: bigint
): Promise<AaveReserveSnapshot> {
  if (requestedAmount <= 0n) throw new Error("requestedAmount must be positive");

  const chainId = await client.getChainId();
  if (chainId !== ethereum.chainId) {
    throw new Error(`Wrong chain: expected ${ethereum.chainId}, received ${chainId}`);
  }

  const blockNumber = await client.getBlockNumber();
  const pool = ethereum.aaveV3Pool as Address;
  const poolCode = await client.getCode({ address: pool, blockNumber });
  if (!poolCode || poolCode === "0x") throw new Error("Aave Pool address has no code at pinned block");

  const [reserveRaw, premium] = await Promise.all([
    client.readContract({
      address: pool,
      abi: poolAbi,
      functionName: "getReserveData",
      args: [asset],
      blockNumber
    }),
    client.readContract({
      address: pool,
      abi: poolAbi,
      functionName: "FLASHLOAN_PREMIUM_TOTAL",
      blockNumber
    })
  ]);

  const reserve = reserveRaw as unknown as ReserveData;
  if (!reserve.aTokenAddress || reserve.aTokenAddress === "0x0000000000000000000000000000000000000000") {
    throw new Error("Aave reserve is not initialized for requested asset");
  }

  const aTokenCode = await client.getCode({ address: reserve.aTokenAddress, blockNumber });
  if (!aTokenCode || aTokenCode === "0x") throw new Error("Reserve aToken address has no code");

  // Aave reserve configuration bitmap (V3): active=56, frozen=57, paused=60, flashloan-enabled=63.
  const flags = reserve.configuration.data;
  const bit = (position: bigint) => ((flags >> position) & 1n) === 1n;
  const availableLiquidity = await client.readContract({
    address: asset,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [reserve.aTokenAddress],
    blockNumber
  });

  return {
    chainId,
    blockNumber,
    pool,
    asset,
    aToken: reserve.aTokenAddress,
    availableLiquidity,
    flashLoanPremiumBps: premium,
    reserveActive: bit(56n),
    reserveFrozen: bit(57n),
    reservePaused: bit(60n),
    flashLoanEnabled: bit(63n),
    requestedAmountAvailable: availableLiquidity >= requestedAmount
  };
}

export function createEthereumReadClient(rpcUrl: string): PublicClient {
  if (!rpcUrl.trim()) throw new Error("ETHEREUM_RPC_URL is required");
  return createPublicClient({ chain: mainnet, transport: http(rpcUrl) });
}
