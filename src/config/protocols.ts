import type { Address } from "viem";
import { ethereum } from "./ethereum.js";

export const UNISWAP_V3_FEE_TIERS = [100, 500, 3000, 10000] as const;
export type UniswapV3FeeTier = (typeof UNISWAP_V3_FEE_TIERS)[number];

export interface CanonicalProtocolAddresses {
  readonly chainId: number;
  readonly weth9: Address;
  readonly aaveV3: {
    readonly poolAddressesProvider: Address;
    readonly pool: Address;
    readonly protocolDataProvider: Address;
  };
  readonly uniswapV3: {
    readonly factory: Address;
    readonly quoterV2: Address;
    readonly swapRouter02: Address;
    readonly feeTiers: readonly UniswapV3FeeTier[];
  };
  readonly uniswapV2: {
    readonly factory: Address;
    readonly router02: Address;
    readonly feeBps: number;
  };
  readonly chainlink: {
    readonly ethUsd: {
      readonly address: Address;
      readonly description: string;
      readonly decimals: number;
      readonly maxStalenessSec: bigint;
    };
    readonly usdcUsd: {
      readonly address: Address;
      readonly description: string;
      readonly decimals: number;
      readonly maxStalenessSec: bigint;
    };
    readonly daiUsd: {
      readonly address: Address;
      readonly description: string;
      readonly decimals: number;
      readonly maxStalenessSec: bigint;
    };
  };
}

/**
 * Canonical Ethereum Mainnet (chainId 1) protocol addresses.
 * Every address is verified at runtime against on-chain registries and bytecode before use.
 */
export const canonicalProtocols: CanonicalProtocolAddresses = {
  chainId: ethereum.chainId,
  weth9: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
  aaveV3: {
    poolAddressesProvider: "0x2f39d218133AFaB8F2B819B1066c7E434Ad94E9e",
    pool: ethereum.aaveV3Pool,
    protocolDataProvider: "0x7B4EB56E7CD4b454BA8ff71E4518426369a138a3"
  },
  uniswapV3: {
    factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
    quoterV2: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
    swapRouter02: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
    feeTiers: UNISWAP_V3_FEE_TIERS
  },
  uniswapV2: {
    factory: "0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f",
    router02: "0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D",
    feeBps: 30
  },
  chainlink: {
    ethUsd: {
      address: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419",
      description: "ETH / USD",
      decimals: 8,
      maxStalenessSec: 3_600n
    },
    usdcUsd: {
      address: "0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6",
      description: "USDC / USD",
      decimals: 8,
      maxStalenessSec: 86_400n
    },
    daiUsd: {
      address: "0xAed0c38402a5d19df6E4c03F4E2DceD6e29c1ee9",
      description: "DAI / USD",
      decimals: 8,
      maxStalenessSec: 3_600n
    }
  }
} as const;
