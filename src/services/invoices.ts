import { randomUUID } from "node:crypto";
import { findAsset } from "../chain/chains.js";
import { deriveAddress, parseXpub } from "../chain/hd.js";
import { fiatToToken, fromMinor, toMinor } from "../money.js";
import { sha256 } from "../security/crypto.js";
import { AppError, audit, type Ctx } from "./context.js";
import type { Caller } from "./merchants.js";

export type InvoiceStatus = "pending" | "partially_paid" | "paid" | "expired";

export interface NewInvoice {
  chain: string;
  asset: string;
  /** Token amount as a decimal string, e.g. "25.50". Either this or fiatAmount. */
  amount?: string;
  fiatAmount?: string;
  fiatCurrency?: "KES" | "USD";
  description?: string;
  metadata?: Record<string, string>;
  expiresInMinutes?: number;
}

interface Row {
  id: string;
  merchant_id: string;
  chain: string;
  asset: string;
  token_address: string;
  address: string;
  amount_minor: string;
  received_minor: string;
  fiat_currency: string | null;
  fiat_amount: string | null;
  rate: string | null;
  status: InvoiceStatus;
  description: string | null;
  metadata: Record<string, string>;
  created_at: Date;
  expires_at: Date;
  paid_at: Date | null;
}

const COLUMNS = `id, merchant_id, chain, asset, token_address, address, amount_minor::text, received_minor::text,
  fiat_currency, fiat_amount::text, rate::text, status, description, metadata, created_at, expires_at, paid_at`;

export async function createInvoice(ctx: Ctx, caller: Caller, input: NewInvoice, idempotencyKey?: string) {
  const found = findAsset(ctx.chains, input.chain, input.asset);
  if (!found) throw new AppError(400, `unsupported chain/asset: ${input.chain}/${input.asset}`);
  const { chain, asset } = found;

  let amountMinor: bigint;
  let rate: string | null = null;
  try {
    if (input.amount !== undefined) {
      if (input.fiatAmount !== undefined) throw new RangeError("give either amount or fiatAmount, not both");
      amountMinor = toMinor(input.amount, asset.decimals);
    } else if (input.fiatAmount !== undefined && input.fiatCurrency === "KES") {
      rate = ctx.settings.kesPerUsd;
      amountMinor = fiatToToken(input.fiatAmount, rate, asset.decimals);
    } else if (input.fiatAmount !== undefined && input.fiatCurrency === "USD") {
      rate = "1";
      amountMinor = fiatToToken(input.fiatAmount, rate, asset.decimals);
    } else {
      throw new RangeError("give amount, or fiatAmount with fiatCurrency KES or USD");
    }
  } catch (err) {
    if (err instanceof RangeError) throw new AppError(400, err.message);
    throw err;
  }
  if (amountMinor <= 0n || amountMinor > 10n ** 15n) throw new AppError(400, "amount out of range");

  const requestHash = sha256(JSON.stringify(input));
  const now = ctx.now();
  const ttl = input.expiresInMinutes ?? ctx.settings.invoiceTtlMinutes;
  const expiresAt = new Date(now.getTime() + ttl * 60_000);

  return ctx.db.tx(async (db) => {
    // Locking the merchant row serialises address allocation and idempotency checks.
    const [merchant] = await db.query<{ xpub_sealed: string; next_index: number }>(
      "SELECT xpub_sealed, next_index FROM merchants WHERE id = $1 FOR UPDATE",
      [caller.merchantId],
    );
    if (!merchant) throw new AppError(404, "merchant not found");

    if (idempotencyKey) {
      const [prior] = await db.query<{ request_hash: string; invoice_id: string }>(
        "SELECT request_hash, invoice_id FROM idempotency_keys WHERE merchant_id = $1 AND key = $2",
        [caller.merchantId, idempotencyKey],
      );
      if (prior) {
        if (prior.request_hash !== requestHash)
          throw new AppError(409, "Idempotency-Key was already used with a different request");
        return { invoice: await getInvoice(ctx, caller, prior.invoice_id, db), replayed: true };
      }
    }

    const index = merchant.next_index;
    const xpub = ctx.sealer.open(merchant.xpub_sealed, `xpub:${caller.merchantId}`);
    const address = deriveAddress(parseXpub(xpub), index);
    const id = randomUUID();
    await db.query("UPDATE merchants SET next_index = next_index + 1 WHERE id = $1", [caller.merchantId]);
    await db.query(
      `INSERT INTO invoices (id, merchant_id, chain, asset, token_address, address, derivation_index, amount_minor,
         fiat_currency, fiat_amount, rate, status, description, metadata, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending', $12, $13, $14, $15)`,
      [
        id,
        caller.merchantId,
        chain.id,
        asset.symbol,
        asset.token,
        address,
        index,
        amountMinor.toString(),
        input.fiatAmount !== undefined ? input.fiatCurrency : null,
        input.fiatAmount ?? null,
        rate,
        input.description ?? null,
        JSON.stringify(input.metadata ?? {}),
        now,
        expiresAt,
      ],
    );
    if (idempotencyKey) {
      await db.query("INSERT INTO idempotency_keys (merchant_id, key, request_hash, invoice_id) VALUES ($1, $2, $3, $4)", [
        caller.merchantId,
        idempotencyKey,
        requestHash,
        id,
      ]);
    }
    await audit(db, caller.merchantId, caller.keyId, "invoice.created", { id, chain: chain.id, asset: asset.symbol });
    return { invoice: await getInvoice(ctx, caller, id, db), replayed: false };
  });
}

export async function getInvoice(ctx: Ctx, caller: Caller, id: string, db = ctx.db) {
  if (!isUuid(id)) throw new AppError(404, "not found");
  const [row] = await db.query<Row>(`SELECT ${COLUMNS} FROM invoices WHERE id = $1 AND merchant_id = $2`, [
    id,
    caller.merchantId,
  ]);
  if (!row) throw new AppError(404, "not found");
  const payments = await db.query<{
    tx_hash: string;
    log_index: number;
    from_address: string;
    amount_minor: string;
    block_number: string;
    late: boolean;
    created_at: Date;
  }>(
    `SELECT tx_hash, log_index, from_address, amount_minor::text, block_number::text, late, created_at
       FROM payments WHERE invoice_id = $1 ORDER BY block_number, log_index`,
    [id],
  );
  const decimals = assetDecimals(ctx, row);
  return {
    ...present(ctx, row),
    payments: payments.map((p) => ({
      txHash: p.tx_hash,
      logIndex: p.log_index,
      from: p.from_address,
      amount: fromMinor(BigInt(p.amount_minor), decimals),
      blockNumber: p.block_number,
      late: p.late,
      explorerUrl: `${ctx.chains[row.chain]?.explorer ?? ""}${p.tx_hash}`,
      detectedAt: p.created_at,
    })),
  };
}

export async function listInvoices(ctx: Ctx, caller: Caller, opts: { status?: InvoiceStatus; limit: number; before?: Date }) {
  const rows = await ctx.db.query<Row>(
    `SELECT ${COLUMNS} FROM invoices
      WHERE merchant_id = $1 AND ($2::text IS NULL OR status = $2) AND ($3::timestamptz IS NULL OR created_at < $3)
      ORDER BY created_at DESC LIMIT $4`,
    [caller.merchantId, opts.status ?? null, opts.before ?? null, opts.limit],
  );
  return rows.map((r) => present(ctx, r));
}

/** What the public checkout page may see: nothing about the merchant beyond its name. */
export async function publicInvoice(ctx: Ctx, id: string) {
  if (!isUuid(id)) throw new AppError(404, "not found");
  const [row] = await ctx.db.query<Row & { merchant_name: string }>(
    `SELECT ${COLUMNS.replace(/(^|,\s*)(\w)/g, "$1i.$2")}, m.name AS merchant_name
       FROM invoices i JOIN merchants m ON m.id = i.merchant_id WHERE i.id = $1`,
    [id],
  );
  if (!row) throw new AppError(404, "not found");
  const full = present(ctx, row);
  return {
    id: full.id,
    merchantName: row.merchant_name,
    status: full.status,
    chain: full.chain,
    chainName: ctx.chains[row.chain]?.name ?? row.chain,
    asset: full.asset,
    address: full.address,
    amount: full.amount,
    received: full.received,
    remaining: full.remaining,
    description: full.description,
    expiresAt: full.expiresAt,
    paymentUri: full.paymentUri,
  };
}

function present(ctx: Ctx, r: Row) {
  const decimals = assetDecimals(ctx, r);
  const amount = BigInt(r.amount_minor);
  const received = BigInt(r.received_minor);
  const chainId = ctx.chains[r.chain]?.chainId;
  return {
    id: r.id,
    status: r.status,
    chain: r.chain,
    asset: r.asset,
    tokenAddress: r.token_address,
    address: r.address,
    amount: fromMinor(amount, decimals),
    amountMinor: amount.toString(),
    received: fromMinor(received, decimals),
    remaining: fromMinor(amount > received ? amount - received : 0n, decimals),
    overpaid: received > amount ? fromMinor(received - amount, decimals) : null,
    fiat: r.fiat_currency ? { currency: r.fiat_currency, amount: r.fiat_amount, rate: r.rate } : null,
    description: r.description,
    metadata: r.metadata,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    paidAt: r.paid_at,
    checkoutUrl: `${ctx.settings.publicUrl}/pay/${r.id}`,
    // EIP-681: wallets that support it pre-fill token, recipient and amount.
    paymentUri: `ethereum:${r.token_address}@${chainId}/transfer?address=${r.address}&uint256=${amount}`,
  };
}

function assetDecimals(ctx: Ctx, r: Pick<Row, "chain" | "asset">): number {
  return findAsset(ctx.chains, r.chain, r.asset)?.asset.decimals ?? 6;
}

const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
