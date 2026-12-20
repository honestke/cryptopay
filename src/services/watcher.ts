import { randomUUID } from "node:crypto";
import { type Address, getAddress } from "viem";
import type { Transfer } from "../chain/client.js";
import { fromMinor } from "../money.js";
import type { Ctx } from "./context.js";
import { emitEvent } from "./webhooks.js";

/** Largest block range scanned in one step; RPC providers cap getLogs ranges. */
export const MAX_RANGE = 2_000n;
/** Payments up to this long after expiry are still detected and reported. */
const LATE_WINDOW_DAYS = 7;

export interface ScanResult {
  chain: string;
  fromBlock: bigint;
  toBlock: bigint;
  transfers: number;
  credited: number;
}

/**
 * Scans one step of confirmed blocks on a chain and credits matching
 * transfers. Only blocks at least `confirmations` deep are read, so a
 * re-organisation cannot un-pay an invoice. Each transfer is recorded at most
 * once (unique chain + tx hash + log index), so rescanning is harmless.
 */
export async function scanChain(ctx: Ctx, chainId: string): Promise<ScanResult | null> {
  const chain = ctx.chains[chainId];
  const client = ctx.clients[chainId];
  if (!chain || !client) throw new Error(`chain ${chainId} not configured`);

  const head = await client.head();
  const safe = head - BigInt(chain.confirmations);
  if (safe < 0n) return null;

  const [cursor] = await ctx.db.query<{ last_block: string }>("SELECT last_block::text FROM chain_cursors WHERE chain = $1", [
    chainId,
  ]);
  if (!cursor) {
    // First run: start a little behind the safe head.
    const start = safe > 100n ? safe - 100n : 0n;
    await ctx.db.query("INSERT INTO chain_cursors (chain, last_block) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
      chainId,
      start.toString(),
    ]);
    return scanChain(ctx, chainId);
  }
  const fromBlock = BigInt(cursor.last_block) + 1n;
  if (fromBlock > safe) return null;
  const toBlock = safe - fromBlock + 1n > MAX_RANGE ? fromBlock + MAX_RANGE - 1n : safe;

  // Addresses worth watching: open invoices, and recently expired ones (late payments).
  const watched = await ctx.db.query<{ id: string; address: string; token_address: string }>(
    `SELECT id, address, token_address FROM invoices
      WHERE chain = $1 AND (status IN ('pending', 'partially_paid')
                            OR (status = 'expired' AND expires_at > $2::timestamptz - make_interval(days => $3)))`,
    [chainId, ctx.now(), LATE_WINDOW_DAYS],
  );

  const byToken = new Map<string, Address[]>();
  for (const w of watched) {
    const list = byToken.get(w.token_address) ?? [];
    list.push(w.address as Address);
    byToken.set(w.token_address, list);
  }

  const transfers: Transfer[] = [];
  for (const asset of chain.assets) {
    const addresses = byToken.get(asset.token);
    if (!addresses?.length) continue;
    const found = await client.transfers(asset.token, addresses, fromBlock, toBlock);
    // Defence in depth: keep only logs from the exact token contract and range we asked for.
    transfers.push(
      ...found.filter(
        (t) => getAddress(t.token) === getAddress(asset.token) && t.blockNumber >= fromBlock && t.blockNumber <= toBlock,
      ),
    );
  }

  let credited = 0;
  await ctx.db.tx(async (db) => {
    for (const t of transfers) {
      if (await credit(ctx, db, chainId, t)) credited++;
    }
    await db.query("UPDATE chain_cursors SET last_block = $2 WHERE chain = $1", [chainId, toBlock.toString()]);
  });
  if (credited) ctx.log.info({ chain: chainId, credited, fromBlock: `${fromBlock}`, toBlock: `${toBlock}` }, "payments credited");
  return { chain: chainId, fromBlock, toBlock, transfers: transfers.length, credited };
}

async function credit(ctx: Ctx, db: Ctx["db"], chainId: string, t: Transfer): Promise<boolean> {
  const [inv] = await db.query<{
    id: string;
    merchant_id: string;
    asset: string;
    status: string;
    amount_minor: string;
    received_minor: string;
    metadata: object;
  }>(
    `SELECT id, merchant_id, asset, status, amount_minor::text, received_minor::text, metadata
       FROM invoices WHERE chain = $1 AND address = $2 AND token_address = $3 FOR UPDATE`,
    [chainId, getAddress(t.to), getAddress(t.token)],
  );
  if (!inv || t.amount <= 0n) return false;

  const late = inv.status === "expired";
  const inserted = await db.query(
    `INSERT INTO payments (id, invoice_id, chain, tx_hash, log_index, from_address, amount_minor, block_number, late)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (chain, tx_hash, log_index) DO NOTHING RETURNING id`,
    [
      randomUUID(),
      inv.id,
      chainId,
      t.txHash,
      t.logIndex,
      getAddress(t.from),
      t.amount.toString(),
      t.blockNumber.toString(),
      late,
    ],
  );
  if (!inserted.length) return false; // already credited

  const amount = BigInt(inv.amount_minor);
  const received = BigInt(inv.received_minor) + t.amount;
  const decimals = ctx.chains[chainId]?.assets.find((a) => a.symbol === inv.asset)?.decimals ?? 6;
  const payload = {
    invoiceId: inv.id,
    chain: chainId,
    asset: inv.asset,
    amount: fromMinor(amount, decimals),
    received: fromMinor(received, decimals),
    payment: { txHash: t.txHash, logIndex: t.logIndex, amount: fromMinor(t.amount, decimals), blockNumber: `${t.blockNumber}` },
    metadata: inv.metadata,
  };

  if (late) {
    // Expired invoices are not reopened: the price may be stale. The merchant decides.
    await db.query("UPDATE invoices SET received_minor = $2 WHERE id = $1", [inv.id, received.toString()]);
    await emitEvent(db, inv.merchant_id, "invoice.late_payment", payload);
    return true;
  }
  if (received >= amount && inv.status !== "paid") {
    await db.query("UPDATE invoices SET received_minor = $2, status = 'paid', paid_at = $3 WHERE id = $1", [
      inv.id,
      received.toString(),
      ctx.now(),
    ]);
    await emitEvent(db, inv.merchant_id, "invoice.paid", {
      ...payload,
      overpaid: received > amount ? fromMinor(received - amount, decimals) : null,
    });
  } else if (received < amount) {
    await db.query("UPDATE invoices SET received_minor = $2, status = 'partially_paid' WHERE id = $1", [
      inv.id,
      received.toString(),
    ]);
    await emitEvent(db, inv.merchant_id, "invoice.partially_paid", {
      ...payload,
      remaining: fromMinor(amount - received, decimals),
    });
  } else {
    // Further payment to an already-paid invoice: record it and tell the merchant.
    await db.query("UPDATE invoices SET received_minor = $2 WHERE id = $1", [inv.id, received.toString()]);
    await emitEvent(db, inv.merchant_id, "invoice.paid", { ...payload, overpaid: fromMinor(received - amount, decimals) });
  }
  return true;
}

/** Marks open invoices past their expiry as expired and emits events. */
export async function expireInvoices(ctx: Ctx): Promise<number> {
  return ctx.db.tx(async (db) => {
    const rows = await db.query<{ id: string; merchant_id: string; received_minor: string; metadata: object }>(
      `UPDATE invoices SET status = 'expired'
        WHERE status IN ('pending', 'partially_paid') AND expires_at <= $1
        RETURNING id, merchant_id, received_minor::text, metadata`,
      [ctx.now()],
    );
    for (const r of rows) {
      await emitEvent(db, r.merchant_id, "invoice.expired", {
        invoiceId: r.id,
        receivedMinor: r.received_minor,
        metadata: r.metadata,
      });
    }
    return rows.length;
  });
}
