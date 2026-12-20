import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import QRCode from "qrcode";
import { z } from "zod";
import { safeEqual } from "../security/crypto.js";
import { AppError, type Ctx } from "../services/context.js";
import { createInvoice, getInvoice, listInvoices, publicInvoice } from "../services/invoices.js";
import {
  authenticate,
  type Caller,
  createApiKey,
  createMerchant,
  getMerchant,
  listApiKeys,
  revokeApiKey,
  setWebhook,
} from "../services/merchants.js";
import { listEvents, redeliver } from "../services/webhooks.js";
import { CHECKOUT_JS, checkoutPage } from "./checkout.js";

declare module "fastify" {
  interface FastifyRequest {
    caller: Caller;
  }
}

const decimal = z.string().regex(/^\d{1,18}(\.\d{1,18})?$/, 'a decimal number as a string, e.g. "25.50"');

const newInvoiceSchema = z
  .object({
    chain: z.string().max(32),
    asset: z.string().max(10),
    amount: decimal.optional(),
    fiatAmount: decimal.optional(),
    fiatCurrency: z.enum(["KES", "USD"]).optional(),
    description: z.string().max(500).optional(),
    metadata: z
      .record(z.string().max(40), z.string().max(500))
      .refine((m) => Object.keys(m).length <= 20, "at most 20 metadata keys")
      .optional(),
    expiresInMinutes: z.number().int().min(5).max(1440).optional(),
  })
  .strict();

const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const r = schema.safeParse(value);
  if (!r.success) throw new AppError(400, r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  return r.data;
};

const bearer = (req: FastifyRequest) => {
  const h = req.headers.authorization;
  return h?.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : undefined;
};

export async function buildApp(ctx: Ctx) {
  const app = Fastify({
    loggerInstance: ctx.log,
    bodyLimit: 32 * 1024,
    trustProxy: true, // behind the load balancer; client IPs come from X-Forwarded-For
    requestIdHeader: "x-request-id",
  });

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
        formAction: ["'none'"],
        baseUri: ["'none'"],
      },
    },
    hsts: { maxAge: 63_072_000, includeSubDomains: true },
  });
  await app.register(rateLimit, {
    max: 120,
    timeWindow: "1 minute",
    keyGenerator: (req) => bearer(req)?.slice(0, 20) ?? req.ip,
  });

  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, req, reply) => {
    if (err instanceof AppError) return reply.status(err.status).send({ error: err.message });
    if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ error: err.message });
    req.log.error({ err }, "unhandled error");
    return reply.status(500).send({ error: "internal error" });
  });

  app.addHook("onSend", async (req, reply) => {
    if (req.url.startsWith("/v1/")) reply.header("cache-control", "no-store");
  });

  const auth = async (req: FastifyRequest, reply: FastifyReply) => {
    const caller = await authenticate(ctx, bearer(req));
    if (!caller) {
      reply.header("www-authenticate", 'Bearer realm="cryptopay"');
      throw new AppError(401, "missing or invalid API key");
    }
    req.caller = caller;
  };

  app.get("/", async () => ({ service: "cryptopay", docs: "https://github.com/honestke/cryptopay#api" }));

  // --- health -------------------------------------------------------------------
  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (_req, reply) => {
    try {
      await ctx.db.query("SELECT 1");
      return { status: "ready" };
    } catch {
      return reply.status(503).send({ status: "database unavailable" });
    }
  });

  // --- platform operator -----------------------------------------------------------
  app.post("/v1/admin/merchants", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const token = bearer(req);
    if (!ctx.settings.adminToken || !token || !safeEqual(token, ctx.settings.adminToken)) {
      throw new AppError(401, "admin token required");
    }
    const body = parse(z.object({ name: z.string().trim().min(2).max(120), xpub: z.string().max(200) }).strict(), req.body);
    return reply.status(201).send(await createMerchant(ctx, body.name, body.xpub));
  });

  // --- merchant API --------------------------------------------------------------------
  app.register(async (api) => {
    api.addHook("onRequest", auth);

    api.get("/v1/me", async (req) => getMerchant(ctx, req.caller.merchantId));

    api.get("/v1/api-keys", async (req) => listApiKeys(ctx, req.caller));
    api.post("/v1/api-keys", async (req, reply) => {
      const body = parse(z.object({ label: z.string().trim().min(1).max(60) }).strict(), req.body);
      return reply.status(201).send(await createApiKey(ctx, req.caller, body.label));
    });
    api.delete<{ Params: { id: string } }>("/v1/api-keys/:id", async (req, reply) => {
      await revokeApiKey(ctx, req.caller, req.params.id);
      return reply.status(204).send();
    });

    api.put("/v1/webhook", async (req) => {
      const body = parse(z.object({ url: z.string().max(2048) }).strict(), req.body);
      return setWebhook(ctx, req.caller, body.url);
    });

    api.post("/v1/invoices", async (req, reply) => {
      const input = parse(newInvoiceSchema, req.body);
      const key = req.headers["idempotency-key"];
      if (key !== undefined && (typeof key !== "string" || key.length < 8 || key.length > 100)) {
        throw new AppError(400, "Idempotency-Key must be 8-100 characters");
      }
      const { invoice, replayed } = await createInvoice(ctx, req.caller, input, key);
      if (replayed) reply.header("idempotent-replayed", "true");
      return reply.status(replayed ? 200 : 201).send(invoice);
    });
    api.get("/v1/invoices", async (req) => {
      const q = parse(
        z.object({
          status: z.enum(["pending", "partially_paid", "paid", "expired"]).optional(),
          limit: z.coerce.number().int().min(1).max(100).default(25),
          before: z.coerce.date().optional(),
        }),
        req.query,
      );
      return listInvoices(ctx, req.caller, q);
    });
    api.get<{ Params: { id: string } }>("/v1/invoices/:id", async (req) => getInvoice(ctx, req.caller, req.params.id));

    api.get("/v1/events", async (req) => {
      const q = parse(z.object({ limit: z.coerce.number().int().min(1).max(100).default(25) }), req.query);
      return listEvents(ctx, req.caller, q.limit);
    });
    api.post<{ Params: { id: string } }>(
      "/v1/events/:id/redeliver",
      { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
      async (req) => redeliver(ctx, req.caller, req.params.id),
    );
  });

  // --- public checkout -----------------------------------------------------------------------
  app.get<{ Params: { id: string } }>("/v1/public/invoices/:id", async (req) => publicInvoice(ctx, req.params.id));

  app.get<{ Params: { id: string } }>("/pay/:id", async (req, reply) => {
    const inv = await publicInvoice(ctx, req.params.id);
    const qr = await QRCode.toDataURL(inv.paymentUri, { margin: 1, width: 240 });
    return reply.type("text/html; charset=utf-8").header("cache-control", "no-store").send(checkoutPage(inv, qr));
  });
  app.get("/checkout.js", async (_req, reply) =>
    reply.type("text/javascript; charset=utf-8").header("cache-control", "public, max-age=300").send(CHECKOUT_JS),
  );

  return app;
}
