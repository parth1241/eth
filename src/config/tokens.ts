export interface TokenConfig {
  symbol: string;
  address: `0x${string}`;
  decimals: number;
  enabledForScanning: boolean;
}

// Expand only after verifying token contracts and market liquidity.
export const tokens: readonly TokenConfig[] = [
  { symbol: "USDC", address: "0xA0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", decimals: 6, enabledForScanning: true },
  { symbol: "WETH", address: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", decimals: 18, enabledForScanning: true },
  { symbol: "DAI", address: "0x6B175474E89094C44Da98b954EedeAC495271d0F", decimals: 18, enabledForScanning: true }
] as const;
