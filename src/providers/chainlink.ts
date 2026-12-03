import type { Address, PublicClient } from "viem";
import { ethereum } from "../config/ethereum.js";
import { canonicalProtocols } from "../config/protocols.js";
import { assertSimulationSafety } from "../config/safety.js";
import type { TokenConfig } from "../config/tokens.js";
import { addressesEqual, assertContractHasCode, assertExpectedChain } from "./verify.js";

const aggregatorV3Abi = [
  {
    type: "function",
    name: "decimals",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint8" }]
  },
  {
    type: "function",
    name: "description",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "string" }]
  },
  {
    type: "function",
    name: "latestRoundData",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "roundId", type: "uint80" },
      { name: "answer", type: "int256" },
      { name: "startedAt", type: "uint256" },
      { name: "updatedAt", type: "uint256" },
      { name: "answeredInRound", type: "uint80" }
    ]
  }
] as const;

export interface ChainlinkPriceReading {
  feedAddress: Address;
  description: string;
  decimals: number;
  roundId: bigint;
  answer: bigint;
  updatedAtSec: bigint;
  blockNumber: bigint;
  blockTimestampSec: bigint;
}

export interface ChainlinkFeedRegistryEntry {
  symbol: string;
  tokenAddress: Address;
  feedAddress: Address;
  expectedDescription: string;
  expectedDecimals: number;
  maxStalenessSec: bigint;
}

const CANONICAL_TOKEN_USD_FEEDS: readonly ChainlinkFeedRegistryEntry[] = [
  {
    symbol: "WETH",
    tokenAddress: canonicalProtocols.weth9,
    feedAddress: canonicalProtocols.chainlink.ethUsd.address,
    expectedDescription: canonicalProtocols.chainlink.ethUsd.description,
    expectedDecimals: canonicalProtocols.chainlink.ethUsd.decimals,
    maxStalenessSec: canonicalProtocols.chainlink.ethUsd.maxStalenessSec
  },
  {
    symbol: "USDC",
    tokenAddress: ethereum.usdc,
    feedAddress: canonicalProtocols.chainlink.usdcUsd.address,
    expectedDescription: canonicalProtocols.chainlink.usdcUsd.description,
    expectedDecimals: canonicalProtocols.chainlink.usdcUsd.decimals,
    maxStalenessSec: canonicalProtocols.chainlink.usdcUsd.maxStalenessSec
  },
  {
    symbol: "DAI",
    tokenAddress: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
    feedAddress: canonicalProtocols.chainlink.daiUsd.address,
    expectedDescription: canonicalProtocols.chainlink.daiUsd.description,
    expectedDecimals: canonicalProtocols.chainlink.daiUsd.decimals,
    maxStalenessSec: canonicalProtocols.chainlink.daiUsd.maxStalenessSec
  }
];

function findCanonicalFeedConfig(feedAddress: Address): ChainlinkFeedRegistryEntry {
  const entry = CANONICAL_TOKEN_USD_FEEDS.find((f) => addressesEqual(f.feedAddress, feedAddress));
  if (!entry) {
    throw new Error(`Unverified Chainlink feed address: ${feedAddress}`);
  }
  return entry;
}

export function findTokenUsdFeedConfig(tokenAddress: Address): ChainlinkFeedRegistryEntry | undefined {
  return CANONICAL_TOKEN_USD_FEEDS.find((f) => addressesEqual(f.tokenAddress, tokenAddress));
}

/**
 * Reads and strictly validates a canonical Chainlink AggregatorV3 price feed at a pinned block.
 * Verifies canonical feed registration, deployed bytecode, decimals, positive answer,
 * round completeness, and staleness against blockTimestampSec.
 */
export async function readChainlinkPriceFeed(
  client: PublicClient,
  feedAddress: Address,
  blockNumber: bigint,
  blockTimestampSec: bigint,
  options: {
    expectedChainId?: number;
    maxStalenessSec?: bigint;
  } = {}
): Promise<ChainlinkPriceReading> {
  assertSimulationSafety();
  await assertExpectedChain(client, options.expectedChainId);

  const registered = findCanonicalFeedConfig(feedAddress);
  const maxStalenessSec = options.maxStalenessSec ?? registered.maxStalenessSec;
  if (maxStalenessSec <= 0n) {
    throw new Error("Chainlink maxStalenessSec must be positive");
  }

  await assertContractHasCode(
    client,
    registered.feedAddress,
    blockNumber,
    `Chainlink ${registered.symbol}/USD feed`
  );

  const [decimalsRaw, description, roundData] = await Promise.all([
    client.readContract({
      address: registered.feedAddress,
      abi: aggregatorV3Abi,
      functionName: "decimals",
      blockNumber
    }),
    client.readContract({
      address: registered.feedAddress,
      abi: aggregatorV3Abi,
      functionName: "description",
      blockNumber
    }),
    client.readContract({
      address: registered.feedAddress,
      abi: aggregatorV3Abi,
      functionName: "latestRoundData",
      blockNumber
    })
  ]);

  const decimals = Number(decimalsRaw);
  if (!Number.isInteger(decimals) || decimals !== registered.expectedDecimals) {
    throw new Error(
      `Invalid Chainlink feed decimals (${decimals}) for ${registered.feedAddress}; expected ${registered.expectedDecimals}`
    );
  }
  const normalizedDescription = description.trim();
  if (normalizedDescription !== registered.expectedDescription) {
    throw new Error(
      `Chainlink feed ${registered.feedAddress} description mismatch: expected "${registered.expectedDescription}", got "${normalizedDescription}"`
    );
  }

  const [roundId, answer, , updatedAt, answeredInRound] = roundData;
  if (roundId <= 0n) {
    throw new Error(`Chainlink feed ${registered.feedAddress} returned invalid roundId ${roundId}`);
  }
  if (answeredInRound < roundId) {
    throw new Error(
      `Chainlink feed ${registered.feedAddress} round incomplete: answeredInRound=${answeredInRound} < roundId=${roundId}`
    );
  }
  if (answer <= 0n) {
    throw new Error(`Chainlink feed ${registered.feedAddress} returned non-positive answer ${answer}`);
  }
  if (updatedAt <= 0n) {
    throw new Error(`Chainlink feed ${registered.feedAddress} returned non-positive updatedAt`);
  }
  if (updatedAt > blockTimestampSec) {
    throw new Error(
      `Chainlink feed ${registered.feedAddress} updatedAt (${updatedAt}) is in the future relative to block timestamp (${blockTimestampSec})`
    );
  }
  if (blockTimestampSec - updatedAt > maxStalenessSec) {
    throw new Error(
      `Chainlink feed ${registered.feedAddress} is stale: age ${blockTimestampSec - updatedAt}s > max ${maxStalenessSec}s`
    );
  }

  return {
    feedAddress: registered.feedAddress,
    description,
    decimals,
    roundId,
    answer,
    updatedAtSec: updatedAt,
    blockNumber,
    blockTimestampSec
  };
}

/**
 * Resolves verified USD price (scaled by 1e18 WAD) for each enabled token from Chainlink feeds.
 */
export async function resolveTokenUsdPricesWad(
  client: PublicClient,
  tokens: readonly TokenConfig[],
  blockNumber: bigint,
  blockTimestampSec: bigint,
  expectedChainId?: number
): Promise<Map<string, bigint>> {
  const prices = new Map<string, bigint>();
  const seenFeeds = new Set<string>();

  for (const token of tokens) {
    if (!token.enabledForScanning) continue;
    const feedCfg = findTokenUsdFeedConfig(token.address);
    if (!feedCfg) continue;
    const key = feedCfg.feedAddress.toLowerCase();
    if (seenFeeds.has(key)) continue;
    seenFeeds.add(key);

    const reading = await readChainlinkPriceFeed(
      client,
      feedCfg.feedAddress,
      blockNumber,
      blockTimestampSec,
      expectedChainId !== undefined ? { expectedChainId } : {}
    );
    const usdWad = (reading.answer * 10n ** 18n) / 10n ** BigInt(reading.decimals);
    prices.set(token.address.toLowerCase(), usdWad);
  }

  return prices;
}

export interface EthQuoteOracleResolution {
  ethPriceInQuoteWad: bigint;
  source: "weth-identity" | "chainlink";
  ethUsdReading?: ChainlinkPriceReading;
  quoteUsdReading?: ChainlinkPriceReading;
}

/**
 * Computes ETH price denominated in the borrow/quote token (scaled by 1e18 WAD)
 * from verified Chainlink ETH/USD and QUOTE/USD feeds—never by sorting DEX pools.
 */
export async function resolveChainlinkEthPriceInQuoteWad(
  client: PublicClient,
  borrowToken: TokenConfig,
  blockNumber: bigint,
  blockTimestampSec: bigint,
  expectedChainId?: number
): Promise<EthQuoteOracleResolution> {
  assertSimulationSafety();

  if (addressesEqual(borrowToken.address, canonicalProtocols.weth9)) {
    return {
      ethPriceInQuoteWad: 10n ** 18n,
      source: "weth-identity"
    };
  }

  const quoteFeedCfg = findTokenUsdFeedConfig(borrowToken.address);
  if (!quoteFeedCfg) {
    throw new Error(
      `No verified Chainlink USD price feed configured for borrow token ${borrowToken.symbol} (${borrowToken.address})`
    );
  }

  const [ethUsdReading, quoteUsdReading] = await Promise.all([
    readChainlinkPriceFeed(
      client,
      canonicalProtocols.chainlink.ethUsd.address,
      blockNumber,
      blockTimestampSec,
      expectedChainId !== undefined ? { expectedChainId } : {}
    ),
    readChainlinkPriceFeed(
      client,
      quoteFeedCfg.feedAddress,
      blockNumber,
      blockTimestampSec,
      expectedChainId !== undefined ? { expectedChainId } : {}
    )
  ]);

  // ethPriceInQuoteWad = (ETH/USD) / (QUOTE/USD) * 1e18
  const ethPriceInQuoteWad =
    (ethUsdReading.answer * 10n ** (18n + BigInt(quoteUsdReading.decimals))) /
    (quoteUsdReading.answer * 10n ** BigInt(ethUsdReading.decimals));

  if (ethPriceInQuoteWad <= 0n) {
    throw new Error("Resolved ETH price in quote token must be positive");
  }

  return {
    ethPriceInQuoteWad,
    source: "chainlink",
    ethUsdReading,
    quoteUsdReading
  };
}
