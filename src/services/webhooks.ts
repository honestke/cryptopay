import { randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { Db } from "../db/db.js";
import { signWebhook } from "../security/crypto.js";
import { safeLookup, UnsafeUrlError, validateWebhookUrl } from "../security/ssrf.js";
import { AppError, type Ctx } from "./context.js";
import type { Caller } from "./merchants.js";
import { webhookTarget } from "./merchants.js";

export type EventType = "invoice.paid" | "invoice.partially_paid" | "invoice.expired" | "invoice.late_payment";

/** Writes an event to the outbox, inside the caller's transaction. */
export async function emitEvent(db: Db, merchantId: string, type: EventType, data: object): Promise<string> {
  const id = randomUUID();
  await db.query("INSERT INTO webhook_events (id, merchant_id, type, payload) VALUES ($1, $2, $3, $4)", [
    id,
    merchantId,
    type,
    JSON.stringify(data),
  ]);
  return id;
}

/** Moves outbox rows onto the delivery queue. Safe to run repeatedly. */
export async function dispatchPending(ctx: Ctx): Promise<number> {
  const rows = await ctx.db.query<{ id: string }>(
    `UPDATE webhook_events SET enqueued_at = $1
      WHERE id IN (SELECT id FROM webhook_events
                    WHERE delivered_at IS NULL AND (enqueued_at IS NULL OR enqueued_at < $1::timestamptz - interval '1 day')
                    ORDER BY created_at LIMIT 500)
      RETURNING id`,
    [ctx.now()],
  );
  for (const r of rows) await ctx.queue.enqueue(r.id);
  return rows.length;
}

interface EventRow {
  id: string;
  merchant_id: string;
  type: EventType;
  payload: object;
  created_at: Date;
  delivered_at: Date | null;
}

/** Delivers one event. Throws on failure so the queue retries it. */
export async function deliver(ctx: Ctx, eventId: string): Promise<{ status: number }> {
  const [ev] = await ctx.db.query<EventRow>(
    "SELECT id, merchant_id, type, payload, created_at, delivered_at FROM webhook_events WHERE id = $1",
    [eventId],
  );
  if (!ev || ev.delivered_at) return { status: 0 };
  const target = await webhookTarget(ctx, ev.merchant_id);
  if (!target) {
    await ctx.db.query("UPDATE webhook_events SET last_error = 'no webhook URL configured' WHERE id = $1", [ev.id]);
    return { status: 0 };
  }
  const body = JSON.stringify({
    id: `evt_${ev.id.replaceAll("-", "")}`,
    type: ev.type,
    createdAt: ev.created_at,
    data: ev.payload,
  });
  const signature = signWebhook(target.secret, body, Math.floor(ctx.now().getTime() / 1000));
  let status = 0;
  let error: string | null = null;
  try {
    status = await post(target.url, body, signature, ev.id, ctx.settings.allowPrivateWebhooks);
    if (status < 200 || status >= 300) error = `HTTP ${status}`;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  await ctx.db.query(
    `UPDATE webhook_events SET attempts = attempts + 1, last_error = $2,
       delivered_at = CASE WHEN $2::text IS NULL THEN $3::timestamptz ELSE NULL END WHERE id = $1`,
    [ev.id, error, ctx.now()],
  );
  if (error) {
    ctx.log.warn({ event: ev.id, error }, "webhook delivery failed");
    throw new Error(error);
  }
  return { status };
}

function post(rawUrl: string, body: string, signature: string, eventId: string, allowPrivate: boolean): Promise<number> {
  let url: URL;
  try {
    url = validateWebhookUrl(rawUrl, allowPrivate);
  } catch (err) {
    return Promise.reject(err instanceof UnsafeUrlError ? err : new Error("bad URL"));
  }
  const lib = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(
      url,
      {
        method: "POST",
        lookup: safeLookup(allowPrivate) as never,
        timeout: 10_000,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          "user-agent": "CryptoPay-Webhooks/1",
          "cryptopay-signature": signature,
          "cryptopay-event-id": eventId,
        },
      },
      (res) => {
        res.resume(); // never read untrusted response bodies into memory
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("timeout", () => req.destroy(new Error("timed out after 10 s")));
    req.on("error", reject);
    req.end(body);
  });
}

export async function listEvents(ctx: Ctx, caller: Caller, limit: number) {
  return ctx.db.query(
    `SELECT id, type, payload AS data, created_at AS "createdAt", delivered_at AS "deliveredAt", attempts, last_error AS "lastError"
       FROM webhook_events WHERE merchant_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [caller.merchantId, limit],
  );
}

/** Re-sends an event now (for example after fixing an endpoint) and reports the result. */
export async function redeliver(ctx: Ctx, caller: Caller, id: string) {
  const rows = await ctx.db.query(
    "UPDATE webhook_events SET delivered_at = NULL WHERE id::text = $1 AND merchant_id = $2 RETURNING id",
    [id, caller.merchantId],
  );
  if (!rows.length) throw new AppError(404, "not found");
  try {
    return { delivered: true, ...(await deliver(ctx, id)) };
  } catch (err) {
    return { delivered: false, error: err instanceof Error ? err.message : String(err) };
  }
}
