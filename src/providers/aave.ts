import {
  createPublicClient,
  http,
  type Address,
  type PublicClient
} from "viem";
import { mainnet } from "viem/chains";
import { canonicalProtocols } from "../config/protocols.js";
import { assertSimulationSafety } from "../config/safety.js";
import {
  addressesEqual,
  assertContractHasCode,
  assertExpectedChain,
  isZeroAddress
} from "./verify.js";

const addressesProviderAbi = [
  {
    type: "function",
    name: "getPool",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }]
  }
] as const;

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
        { name: "currentStableBorrowRate", type: "uint128" },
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

const aTokenAbi = [
  {
    type: "function",
    name: "UNDERLYING_ASSET_ADDRESS",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }]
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
  blockTimestampSec: bigint;
  addressesProvider: Address;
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
  isFlashLoanReady: boolean;
}

export interface InspectAaveReserveOptions {
  blockNumber?: bigint;
  expectedChainId?: number;
}

/** Decodes Aave V3 ReserveConfigurationMap bitmap flags (56=active, 57=frozen, 60=paused, 63=flashLoanEnabled). */
export function decodeAaveReserveFlags(bitmap: bigint): {
  reserveActive: boolean;
  reserveFrozen: boolean;
  reservePaused: boolean;
  flashLoanEnabled: boolean;
} {
  const bit = (position: bigint) => ((bitmap >> position) & 1n) === 1n;
  return {
    reserveActive: bit(56n),
    reserveFrozen: bit(57n),
    reservePaused: bit(60n),
    flashLoanEnabled: bit(63n)
  };
}

/** Read-only Aave V3 reserve snapshot. All reads are pinned to one block and fail closed on inconsistency. */
export async function inspectAaveReserve(
  client: PublicClient,
  asset: Address,
  requestedAmount: bigint,
  options: InspectAaveReserveOptions = {}
): Promise<AaveReserveSnapshot> {
  assertSimulationSafety();
  if (requestedAmount <= 0n) throw new Error("requestedAmount must be positive");

  const chainId = await assertExpectedChain(client, options.expectedChainId);
  const blockNumber = options.blockNumber ?? await client.getBlockNumber();
  const block = await client.getBlock({ blockNumber });
  if (!block || block.timestamp <= 0n) {
    throw new Error(`Missing or invalid block metadata at pinned block ${blockNumber}`);
  }

  const addressesProvider = canonicalProtocols.aaveV3.poolAddressesProvider;
  const pool = canonicalProtocols.aaveV3.pool;

  await Promise.all([
    assertContractHasCode(client, addressesProvider, blockNumber, "Aave PoolAddressesProvider"),
    assertContractHasCode(client, pool, blockNumber, "Aave V3 Pool"),
    assertContractHasCode(client, asset, blockNumber, "Reserve asset")
  ]);

  const resolvedPool = await client.readContract({
    address: addressesProvider,
    abi: addressesProviderAbi,
    functionName: "getPool",
    blockNumber
  });
  if (!addressesEqual(resolvedPool, pool)) {
    throw new Error(
      `Aave PoolAddressesProvider mismatch: expected ${pool}, resolved ${resolvedPool}`
    );
  }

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

  if (premium < 0n || premium > 10_000n) {
    throw new Error(`Unexpected Aave flash-loan premium bps: ${premium}`);
  }

  const reserve = reserveRaw as unknown as ReserveData;
  if (!reserve?.aTokenAddress || isZeroAddress(reserve.aTokenAddress)) {
    throw new Error("Aave reserve is not initialized for requested asset");
  }

  await assertContractHasCode(client, reserve.aTokenAddress, blockNumber, "Reserve aToken");

  const [underlyingAsset, availableLiquidity] = await Promise.all([
    client.readContract({
      address: reserve.aTokenAddress,
      abi: aTokenAbi,
      functionName: "UNDERLYING_ASSET_ADDRESS",
      blockNumber
    }),
    client.readContract({
      address: asset,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [reserve.aTokenAddress],
      blockNumber
    })
  ]);

  if (!addressesEqual(underlyingAsset, asset)) {
    throw new Error(
      `Aave aToken underlying mismatch: expected ${asset}, got ${underlyingAsset}`
    );
  }

  const flags = decodeAaveReserveFlags(reserve.configuration.data);
  const requestedAmountAvailable = availableLiquidity >= requestedAmount;
  const isFlashLoanReady =
    flags.reserveActive &&
    !flags.reserveFrozen &&
    !flags.reservePaused &&
    flags.flashLoanEnabled &&
    requestedAmountAvailable;

  return {
    chainId,
    blockNumber,
    blockTimestampSec: block.timestamp,
    addressesProvider,
    pool,
    asset,
    aToken: reserve.aTokenAddress,
    availableLiquidity,
    flashLoanPremiumBps: premium,
    ...flags,
    requestedAmountAvailable,
    isFlashLoanReady
  };
}

export function createEthereumReadClient(rpcUrl: string): PublicClient {
  assertSimulationSafety();
  if (!rpcUrl.trim()) throw new Error("ETHEREUM_RPC_URL is required");
  return createPublicClient({ chain: mainnet, transport: http(rpcUrl), cacheTime: 0 });
}
