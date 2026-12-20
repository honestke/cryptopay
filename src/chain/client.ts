import { type Address, createPublicClient, type Hex, http, parseAbiItem } from "viem";

export interface Transfer {
  token: Address;
  from: Address;
  to: Address;
  amount: bigint;
  txHash: Hex;
  logIndex: number;
  blockNumber: bigint;
}

/** What the watcher needs from a chain. Real chains use viem; tests use a fake. */
export interface ChainClient {
  head(): Promise<bigint>;
  /** ERC-20 transfers of `token` to any of `to` within [fromBlock, toBlock]. */
  transfers(token: Address, to: Address[], fromBlock: bigint, toBlock: bigint): Promise<Transfer[]>;
}

const transferEvent = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

/** RPC errors without the URL: provider URLs often embed an API key, which must not reach logs. */
export class RpcError extends Error {}

const redacted = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (err) {
    const short = (err as { shortMessage?: string }).shortMessage ?? "request failed";
    const details = (err as { details?: string }).details;
    throw new RpcError(`${name}: ${short}${details ? ` (${details})` : ""}`);
  }
};

export function rpcClient(url: string, name = "rpc"): ChainClient {
  const client = createPublicClient({ transport: http(url, { timeout: 15_000, retryCount: 2 }) });
  return {
    head: () => redacted(name, () => client.getBlockNumber({ cacheTime: 0 })),
    transfers: (token, to, fromBlock, toBlock) => redacted(name, () => fetchTransfers(token, to, fromBlock, toBlock)),
  };

  async function fetchTransfers(token: Address, to: Address[], fromBlock: bigint, toBlock: bigint) {
    const out: Transfer[] = [];
    // Providers cap topic lists; query addresses in chunks.
    for (let i = 0; i < to.length; i += 100) {
      const logs = await client.getLogs({
        address: token,
        event: transferEvent,
        args: { to: to.slice(i, i + 100) },
        fromBlock,
        toBlock,
        strict: true,
      });
      for (const log of logs) {
        if (log.removed || log.transactionHash === null || log.logIndex === null || log.blockNumber === null) continue;
        out.push({
          token: log.address,
          from: log.args.from,
          to: log.args.to,
          amount: log.args.value,
          txHash: log.transactionHash,
          logIndex: log.logIndex,
          blockNumber: log.blockNumber,
        });
      }
    }
    return out;
  }
}
