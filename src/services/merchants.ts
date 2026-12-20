import { randomUUID } from "node:crypto";
import { parseXpub, XpubError } from "../chain/hd.js";
import { isUniqueViolation } from "../db/db.js";
import { newApiKey, randomToken, sha256 } from "../security/crypto.js";
import { UnsafeUrlError, validateWebhookUrl } from "../security/ssrf.js";
import { AppError, audit, type Ctx } from "./context.js";

export interface Merchant {
  id: string;
  name: string;
  webhookUrl: string | null;
  createdAt: string;
}

export interface Caller {
  merchantId: string;
  keyId: string;
}

export async function createMerchant(ctx: Ctx, name: string, xpub: string) {
  try {
    parseXpub(xpub);
  } catch (err) {
    if (err instanceof XpubError) throw new AppError(400, err.message);
    throw err;
  }
  const id = randomUUID();
  const key = newApiKey();
  await ctx.db.tx(async (db) => {
    try {
      await db.query("INSERT INTO merchants (id, name, xpub_sealed, xpub_hash) VALUES ($1, $2, $3, $4)", [
        id,
        name.trim(),
        ctx.sealer.seal(xpub.trim(), `xpub:${id}`),
        sha256(xpub.trim()),
      ]);
    } catch (err) {
      // Two merchants on one wallet account would derive the same addresses
      // and could be credited with each other's payments.
      if (isUniqueViolation(err)) throw new AppError(409, "this xpub is already registered to a merchant");
      throw err;
    }
    await db.query("INSERT INTO api_keys (id, merchant_id, label, prefix, hash) VALUES ($1, $2, $3, $4, $5)", [
      randomUUID(),
      id,
      "first key",
      key.prefix,
      key.hash,
    ]);
    await audit(db, id, "admin", "merchant.created", { name });
  });
  return { merchant: await getMerchant(ctx, id), apiKey: key.key };
}

export async function getMerchant(ctx: Ctx, id: string): Promise<Merchant> {
  const [m] = await ctx.db.query<Merchant>(
    `SELECT id, name, webhook_url AS "webhookUrl", created_at AS "createdAt" FROM merchants WHERE id = $1`,
    [id],
  );
  if (!m) throw new AppError(404, "not found");
  return m;
}

/** Resolves a bearer API key to its merchant, or null. */
export async function authenticate(ctx: Ctx, raw: string | undefined): Promise<Caller | null> {
  if (!raw?.startsWith("cp_live_") || raw.length > 100) return null;
  const [row] = await ctx.db.query<{ id: string; merchant_id: string }>(
    "UPDATE api_keys SET last_used_at = now() WHERE hash = $1 AND revoked_at IS NULL RETURNING id, merchant_id",
    [sha256(raw)],
  );
  return row ? { merchantId: row.merchant_id, keyId: row.id } : null;
}

export async function createApiKey(ctx: Ctx, caller: Caller, label: string) {
  const key = newApiKey();
  const id = randomUUID();
  await ctx.db.tx(async (db) => {
    const [{ n }] = (await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM api_keys WHERE merchant_id = $1 AND revoked_at IS NULL",
      [caller.merchantId],
    )) as [{ n: number }];
    if (n >= 20) throw new AppError(409, "too many active keys; revoke some first");
    await db.query("INSERT INTO api_keys (id, merchant_id, label, prefix, hash) VALUES ($1, $2, $3, $4, $5)", [
      id,
      caller.merchantId,
      label,
      key.prefix,
      key.hash,
    ]);
    await audit(db, caller.merchantId, caller.keyId, "api_key.created", { id, label });
  });
  return { id, key: key.key, prefix: key.prefix, label };
}

export async function listApiKeys(ctx: Ctx, caller: Caller) {
  return ctx.db.query(
    `SELECT id, label, prefix, created_at AS "createdAt", last_used_at AS "lastUsedAt", revoked_at AS "revokedAt"
       FROM api_keys WHERE merchant_id = $1 ORDER BY created_at`,
    [caller.merchantId],
  );
}

export async function revokeApiKey(ctx: Ctx, caller: Caller, id: string) {
  if (id === caller.keyId) throw new AppError(409, "a key cannot revoke itself");
  const rows = await ctx.db.query(
    "UPDATE api_keys SET revoked_at = coalesce(revoked_at, now()) WHERE id = $1 AND merchant_id = $2 RETURNING id",
    [id, caller.merchantId],
  );
  if (!rows.length) throw new AppError(404, "not found");
  await audit(ctx.db, caller.merchantId, caller.keyId, "api_key.revoked", { id });
}

/** Sets the webhook URL and returns a fresh signing secret, shown once. */
export async function setWebhook(ctx: Ctx, caller: Caller, url: string) {
  try {
    validateWebhookUrl(url, ctx.settings.allowPrivateWebhooks);
  } catch (err) {
    if (err instanceof UnsafeUrlError) throw new AppError(400, `webhook URL rejected: ${err.message}`);
    throw err;
  }
  const secret = `whsec_${randomToken(32)}`;
  await ctx.db.query("UPDATE merchants SET webhook_url = $2, webhook_secret_sealed = $3 WHERE id = $1", [
    caller.merchantId,
    url,
    ctx.sealer.seal(secret, `whsec:${caller.merchantId}`),
  ]);
  await audit(ctx.db, caller.merchantId, caller.keyId, "webhook.set", { url });
  return { url, secret };
}

export async function webhookTarget(ctx: Ctx, merchantId: string): Promise<{ url: string; secret: string } | null> {
  const [row] = await ctx.db.query<{ webhook_url: string | null; webhook_secret_sealed: string | null }>(
    "SELECT webhook_url, webhook_secret_sealed FROM merchants WHERE id = $1",
    [merchantId],
  );
  if (!row?.webhook_url || !row.webhook_secret_sealed) return null;
  return { url: row.webhook_url, secret: ctx.sealer.open(row.webhook_secret_sealed, `whsec:${merchantId}`) };
}
