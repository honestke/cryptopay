import { PGlite } from "@electric-sql/pglite";
import { pino } from "pino";
import { CHAINS, type Chain } from "./chain/chains.js";
import { type ChainClient, rpcClient } from "./chain/client.js";
import type { Config } from "./config.js";
import { type Db, pgliteDb, postgresDb } from "./db/db.js";
import { migrate } from "./db/migrate.js";
import { type JobQueue, memoryQueue, redisQueue } from "./queue.js";
import { Sealer } from "./security/crypto.js";
import type { Ctx } from "./services/context.js";

/** Builds the shared context from configuration (used by both processes). */
export async function createContext(config: Config, role: "api" | "worker"): Promise<Ctx> {
  const log = pino({
    level: config.LOG_LEVEL,
    base: { role },
    redact: { paths: ["req.headers.authorization", "*.xpub", "*.secret", "*.apiKey"], censor: "[redacted]" },
  });

  let db: Db;
  if (config.DATABASE_URL) {
    db = postgresDb(config.DATABASE_URL);
  } else {
    log.warn("DATABASE_URL not set: using in-memory PGlite; data is lost on restart");
    db = pgliteDb(new PGlite());
    await migrate(db);
  }

  let queue: JobQueue;
  if (config.REDIS_URL) {
    queue = redisQueue(config.REDIS_URL, config.REDIS_PASSWORD);
  } else {
    log.warn("REDIS_URL not set: webhooks are delivered in-process");
    queue = memoryQueue((n) => Math.min(30_000 * 2 ** (n - 1), 3_600_000));
  }

  const rpc: Record<string, string | undefined> = {
    ethereum: config.RPC_URL_ETHEREUM,
    polygon: config.RPC_URL_POLYGON,
    base: config.RPC_URL_BASE,
  };
  const chains: Record<string, Chain> = {};
  const clients: Record<string, ChainClient> = {};
  for (const [id, url] of Object.entries(rpc)) {
    if (url && CHAINS[id]) {
      chains[id] = CHAINS[id];
      clients[id] = rpcClient(url, id);
    }
  }
  if (Object.keys(chains).length === 0) log.warn("no RPC_URL_* configured: no chains enabled");

  return {
    db,
    queue,
    log,
    sealer: Sealer.fromSpec(config.MASTER_KEYS),
    now: () => new Date(),
    chains,
    clients,
    settings: {
      publicUrl: config.PUBLIC_URL.replace(/\/$/, ""),
      kesPerUsd: config.KES_PER_USD,
      invoiceTtlMinutes: config.INVOICE_TTL_MINUTES,
      allowPrivateWebhooks: config.ALLOW_PRIVATE_WEBHOOKS,
      ...(config.ADMIN_TOKEN ? { adminToken: config.ADMIN_TOKEN } : {}),
    },
  };
}
