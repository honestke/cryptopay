import type { Logger } from "pino";
import type { Chain } from "../chain/chains.js";
import type { ChainClient } from "../chain/client.js";
import type { Db } from "../db/db.js";
import type { JobQueue } from "../queue.js";
import type { Sealer } from "../security/crypto.js";

/** Everything the services share. Built once in main/worker, or per test. */
export interface Ctx {
  db: Db;
  sealer: Sealer;
  queue: JobQueue;
  log: Logger;
  now: () => Date;
  /** Enabled chains (those with an RPC URL, or test chains). */
  chains: Record<string, Chain>;
  clients: Record<string, ChainClient>;
  settings: {
    publicUrl: string;
    kesPerUsd: string;
    invoiceTtlMinutes: number;
    allowPrivateWebhooks: boolean;
    adminToken?: string;
  };
}

export class AppError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function audit(db: Db, merchantId: string | null, actor: string, action: string, details: object = {}) {
  await db.query("INSERT INTO audit_log (merchant_id, actor, action, details) VALUES ($1, $2, $3, $4)", [
    merchantId,
    actor,
    action,
    JSON.stringify(details),
  ]);
}
