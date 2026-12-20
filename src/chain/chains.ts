import { type Address, getAddress } from "viem";

/** Normalises to the EIP-55 checksum form, whatever case the literal uses. */
const addr = (a: string): Address => getAddress(a.toLowerCase());

export interface Asset {
  symbol: "USDT" | "USDC";
  token: Address;
  decimals: number;
}

export interface Chain {
  id: string;
  name: string;
  chainId: number;
  /** Blocks a transfer must be buried under before it counts. */
  confirmations: number;
  assets: Asset[];
  explorer: string;
}

/**
 * Supported networks. Only these exact token contracts count: a token that
 * merely calls itself "USDT" is ignored, which defeats fake-token payments.
 */
export const CHAINS: Record<string, Chain> = {
  ethereum: {
    id: "ethereum",
    name: "Ethereum",
    chainId: 1,
    confirmations: 12,
    explorer: "https://etherscan.io/tx/",
    assets: [
      { symbol: "USDT", token: addr("0xdAC17F958D2ee523a2206206994597C13D831ec7"), decimals: 6 },
      { symbol: "USDC", token: addr("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"), decimals: 6 },
    ],
  },
  polygon: {
    id: "polygon",
    name: "Polygon PoS",
    chainId: 137,
    confirmations: 64,
    explorer: "https://polygonscan.com/tx/",
    assets: [
      { symbol: "USDT", token: addr("0xc2132D05D31c914a87C6611C10748AEb04B58e8F"), decimals: 6 },
      { symbol: "USDC", token: addr("0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359"), decimals: 6 },
    ],
  },
  base: {
    id: "base",
    name: "Base",
    chainId: 8453,
    confirmations: 20,
    explorer: "https://basescan.org/tx/",
    assets: [{ symbol: "USDC", token: addr("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"), decimals: 6 }],
  },
};

export function findAsset(chains: Record<string, Chain>, chainId: string, symbol: string): { chain: Chain; asset: Asset } | null {
  const chain = chains[chainId];
  const asset = chain?.assets.find((a) => a.symbol === symbol);
  return chain && asset ? { chain, asset } : null;
}
