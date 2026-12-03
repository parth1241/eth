import type { Address, PublicClient } from "viem";
import { describe, expect, it } from "vitest";
import { canonicalProtocols } from "../src/config/protocols.js";
import { tokens } from "../src/config/tokens.js";
import {
  readChainlinkPriceFeed,
  resolveChainlinkEthPriceInQuoteWad
} from "../src/providers/chainlink.js";

function mockChainlinkClient(overrides: Partial<{
  chainId: number;
  ethAnswer: bigint;
  usdcAnswer: bigint;
  daiAnswer: bigint;
  ethUpdatedAt: bigint;
  roundId: bigint;
  answeredInRound: bigint;
  decimals: number;
  descriptionOverride: string;
  missingCodeFor: Address;
}> = {}): PublicClient {
  const nowSec = 1_730_000_000n;
  return {
    getChainId: async () => overrides.chainId ?? 1,
    getCode: async ({ address }: { address: Address }) => {
      if (overrides.missingCodeFor && address.toLowerCase() === overrides.missingCodeFor.toLowerCase()) {
        return "0x";
      }
      return "0x60806040";
    },
    readContract: async ({
      address,
      functionName
    }: {
      address: Address;
      functionName: string;
    }) => {
      const addr = address.toLowerCase();
      if (functionName === "decimals") return overrides.decimals ?? 8;
      if (functionName === "description") {
        if (overrides.descriptionOverride !== undefined) return overrides.descriptionOverride;
        if (addr === canonicalProtocols.chainlink.ethUsd.address.toLowerCase()) return "ETH / USD";
        if (addr === canonicalProtocols.chainlink.usdcUsd.address.toLowerCase()) return "USDC / USD";
        if (addr === canonicalProtocols.chainlink.daiUsd.address.toLowerCase()) return "DAI / USD";
        return "";
      }
      if (functionName === "latestRoundData") {
        const roundId = overrides.roundId ?? 100n;
        const answeredInRound = overrides.answeredInRound ?? roundId;
        if (addr === canonicalProtocols.chainlink.ethUsd.address.toLowerCase()) {
          return [
            roundId,
            overrides.ethAnswer ?? 3_200_00000000n,
            nowSec - 60n,
            overrides.ethUpdatedAt ?? nowSec - 30n,
            answeredInRound
          ];
        }
        if (addr === canonicalProtocols.chainlink.usdcUsd.address.toLowerCase()) {
          return [roundId, overrides.usdcAnswer ?? 1_00000000n, nowSec - 60n, nowSec - 30n, answeredInRound];
        }
        if (addr === canonicalProtocols.chainlink.daiUsd.address.toLowerCase()) {
          return [roundId, overrides.daiAnswer ?? 1_00000000n, nowSec - 60n, nowSec - 30n, answeredInRound];
        }
      }
      throw new Error(`Unexpected readContract: ${address} ${functionName}`);
    }
  } as unknown as PublicClient;
}

describe("Chainlink price feed validation and ETH/quote oracle", () => {
  const usdcToken = tokens.find((t) => t.symbol === "USDC")!;
  const wethToken = tokens.find((t) => t.symbol === "WETH")!;
  const daiToken = tokens.find((t) => t.symbol === "DAI")!;
  const blockNumber = 21_000_000n;
  const blockTimestampSec = 1_730_000_000n;

  it("computes WAD ETH/quote prices for USDC, DAI, WETH identity, and USDC depeg scenarios", async () => {
    const client = mockChainlinkClient({ ethAnswer: 3_200_00000000n, usdcAnswer: 1_00000000n });

    const usdcRes = await resolveChainlinkEthPriceInQuoteWad(
      client,
      usdcToken,
      blockNumber,
      blockTimestampSec
    );
    expect(usdcRes.source).toBe("chainlink");
    expect(usdcRes.ethPriceInQuoteWad).toBe(3_200n * 10n ** 18n);

    // USDC depeg to $0.95 -> 1 ETH ($3,000) is worth 3,000 / 0.95 = 3,157.8947... USDC
    const usdcDepegClient = mockChainlinkClient({
      ethAnswer: 3_000_00000000n,
      usdcAnswer: 95_000000n
    });
    const usdcDepegRes = await resolveChainlinkEthPriceInQuoteWad(
      usdcDepegClient,
      usdcToken,
      blockNumber,
      blockTimestampSec
    );
    expect(usdcDepegRes.ethPriceInQuoteWad).toBe((3_000_00000000n * 10n ** 18n) / 95_000000n);

    const wethRes = await resolveChainlinkEthPriceInQuoteWad(
      client,
      wethToken,
      blockNumber,
      blockTimestampSec
    );
    expect(wethRes.source).toBe("weth-identity");
    expect(wethRes.ethPriceInQuoteWad).toBe(10n ** 18n);

    // Accounts for DAI depeg when converting ETH -> DAI
    const depegClient = mockChainlinkClient({ ethAnswer: 3_000_00000000n, daiAnswer: 99_000_000n });
    const daiRes = await resolveChainlinkEthPriceInQuoteWad(
      depegClient,
      daiToken,
      blockNumber,
      blockTimestampSec
    );
    expect(daiRes.ethPriceInQuoteWad).toBe((3_000_00000000n * 10n ** 26n) / (99_000_000n * 10n ** 8n));
  });

  it("rejects unverified feeds, description/decimals mismatches, missing bytecode, future/stale updatedAt, non-positive answers, and incomplete rounds", async () => {
    const feedAddr = canonicalProtocols.chainlink.ethUsd.address;

    await expect(
      readChainlinkPriceFeed(
        mockChainlinkClient(),
        "0x000000000000000000000000000000000000dEaD",
        blockNumber,
        blockTimestampSec
      )
    ).rejects.toThrow("Unverified Chainlink feed");

    await expect(
      readChainlinkPriceFeed(
        mockChainlinkClient({ descriptionOverride: "BTC / USD" }),
        feedAddr,
        blockNumber,
        blockTimestampSec
      )
    ).rejects.toThrow("description mismatch");

    await expect(
      readChainlinkPriceFeed(
        mockChainlinkClient({ decimals: 6 }),
        feedAddr,
        blockNumber,
        blockTimestampSec
      )
    ).rejects.toThrow("expected 8");

    await expect(
      readChainlinkPriceFeed(
        mockChainlinkClient({ missingCodeFor: feedAddr }),
        feedAddr,
        blockNumber,
        blockTimestampSec
      )
    ).rejects.toThrow("no bytecode");

    await expect(
      readChainlinkPriceFeed(
        mockChainlinkClient({ ethUpdatedAt: blockTimestampSec + 1n }),
        feedAddr,
        blockNumber,
        blockTimestampSec
      )
    ).rejects.toThrow("in the future");

    await expect(
      readChainlinkPriceFeed(
        mockChainlinkClient({ ethUpdatedAt: blockTimestampSec - 10_000n }),
        feedAddr,
        blockNumber,
        blockTimestampSec
      )
    ).rejects.toThrow("stale");

    await expect(
      readChainlinkPriceFeed(
        mockChainlinkClient({ ethAnswer: 0n }),
        feedAddr,
        blockNumber,
        blockTimestampSec
      )
    ).rejects.toThrow("non-positive answer");

    await expect(
      readChainlinkPriceFeed(
        mockChainlinkClient({ ethAnswer: -100n }),
        feedAddr,
        blockNumber,
        blockTimestampSec
      )
    ).rejects.toThrow("non-positive answer");

    await expect(
      readChainlinkPriceFeed(
        mockChainlinkClient({ roundId: 50n, answeredInRound: 49n }),
        feedAddr,
        blockNumber,
        blockTimestampSec
      )
    ).rejects.toThrow("round incomplete");
  });
});
