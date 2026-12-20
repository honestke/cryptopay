import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PGlite } from "@electric-sql/pglite";
import { HDKey } from "@scure/bip32";
import { mnemonicToSeedSync } from "@scure/bip39";
import { pino } from "pino";
import { type Address, getAddress, type Hex } from "viem";
import type { Chain } from "../src/chain/chains.js";
import type { ChainClient, Transfer } from "../src/chain/client.js";
import { type Db, pgliteDb, postgresDb } from "../src/db/db.js";
import { migrate } from "../src/db/migrate.js";
import { buildApp } from "../src/http/app.js";
import { memoryQueue } from "../src/queue.js";
import { Sealer } from "../src/security/crypto.js";
import type { Ctx } from "../src/services/context.js";
import { deliver } from "../src/services/webhooks.js";

/** The well-known development mnemonic; its first address is 0xf39F…2266. */
export const MNEMONIC = "test test test test test test test test test test test junk";
export const accountXpub = (mnemonic = MNEMONIC, account = 0) =>
  HDKey.fromMasterSeed(mnemonicToSeedSync(mnemonic)).derive(`m/44'/60'/${account}'`).publicExtendedKey;

export const ADMIN_TOKEN = "admin-token-for-tests-0123456789abcdef";
export const USDT = getAddress("0x5fbdb2315678afecb367f032d93f642f64180aa3");
export const FAKE_USDT = getAddress("0xe7f1725e7734ce288f8367e1bb143e90bb3f0512");

export const TEST_CHAIN: Chain = {
  id: "testchain",
  name: "Test Chain",
  chainId: 31337,
  confirmations: 3,
  explorer: "https://explorer.test/tx/",
  assets: [{ symbol: "USDT", token: USDT, decimals: 6 }],
};

/** An in-memory chain: set the head and add transfers. */
export class FakeChain implements ChainClient {
  headBlock = 100n;
  logs: Transfer[] = [];
  calls: Array<{ fromBlock: bigint; toBlock: bigint }> = [];
  private n = 0;

  pay(to: string, amount: bigint, opts: { token?: Address; block?: bigint } = {}): Transfer {
    const t: Transfer = {
      token: opts.token ?? USDT,
      from: getAddress("0x70997970c51812dc3a010c7d01b50e0d17dc79c8"),
      to: getAddress(to),
      amount,
      txHash: `0x${(++this.n).toString(16).padStart(64, "0")}` as Hex,
      logIndex: 0,
      blockNumber: opts.block ?? this.headBlock,
    };
    this.logs.push(t);
    return t;
  }

  async head() {
    return this.headBlock;
  }

  async transfers(token: Address, to: Address[], fromBlock: bigint, toBlock: bigint) {
    this.calls.push({ fromBlock, toBlock });
    const wanted = new Set(to.map((a) => a.toLowerCase()));
    return this.logs.filter(
      (l) => l.token === token && wanted.has(l.to.toLowerCase()) && l.blockNumber >= fromBlock && l.blockNumber <= toBlock,
    );
  }
}

export interface Received {
  headers: IncomingHttpHeaders;
  body: string;
}

/** A local HTTP server standing in for a merchant's webhook endpoint. */
export async function webhookReceiver(status: () => number = () => 200) {
  const received: Received[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      received.push({ headers: req.headers, body });
      res.statusCode = status();
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/hooks`, received, close: () => new Promise((r) => server.close(r)) };
}

let sharedPg: Db | undefined;

async function testDb(): Promise<Db> {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    const db = pgliteDb(new PGlite());
    await migrate(db);
    return db;
  }
  // One real database for the run.
  if (!sharedPg) {
    sharedPg = postgresDb(url);
    await migrate(sharedPg);
  }
  // Tests run one at a time against the shared database (see vitest.config.ts): start each from empty.
  await sharedPg.query(
    "TRUNCATE merchants, api_keys, invoices, idempotency_keys, payments, chain_cursors, webhook_events, audit_log CASCADE",
  );
  return { ...sharedPg, close: async () => {} };
}

export async function setup(opts: { allowPrivateWebhooks?: boolean } = {}) {
  const db = await testDb();
  const chain = new FakeChain();
  const clock = { now: new Date("2026-12-20T09:00:00Z") };
  const queue = memoryQueue(() => 1);
  const ctx: Ctx = {
    db,
    queue,
    log: pino({ level: "silent" }),
    sealer: Sealer.fromSpec(`k1:${Buffer.alloc(32, 9).toString("base64")}`),
    now: () => clock.now,
    chains: { testchain: TEST_CHAIN },
    clients: { testchain: chain },
    settings: {
      publicUrl: "https://pay.example.com",
      kesPerUsd: "129.00",
      invoiceTtlMinutes: 30,
      allowPrivateWebhooks: opts.allowPrivateWebhooks ?? true,
      adminToken: ADMIN_TOKEN,
    },
  };
  queue.start(async (id) => {
    await deliver(ctx, id);
  });
  const app = await buildApp(ctx);
  await app.ready();

  const call = async (method: string, url: string, token?: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.inject({
      method: method as "GET",
      url,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      ...(body !== undefined ? { payload: body as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? safeJson(res.body) : undefined, headers: res.headers, raw: res.body };
  };

  const merchant = async (name = "Mama Mboga Ltd", xpub = accountXpub()) => {
    const r = await call("POST", "/v1/admin/merchants", ADMIN_TOKEN, { name, xpub });
    if (r.status !== 201) throw new Error(`merchant: ${r.status} ${r.raw}`);
    return r.body as { merchant: { id: string }; apiKey: string };
  };

  return {
    ctx,
    app,
    chain,
    clock,
    queue,
    call,
    merchant,
    close: async () => {
      await app.close();
      await db.close();
    },
  };
}

function safeJson(s: string) {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}
