import { z } from "zod";

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    PUBLIC_URL: z.url().default("http://localhost:3000"),
    DATABASE_URL: z.string().optional(),
    REDIS_URL: z.string().optional(),
    /** Optional, for platforms that inject the Redis auth token separately from the URL. */
    REDIS_PASSWORD: z.string().optional(),
    /** "id:base64(32 bytes),…"; the first key encrypts. Protects xpubs and webhook secrets at rest. */
    MASTER_KEYS: z.string().min(1, "MASTER_KEYS is required"),
    /** Platform operator token for onboarding merchants. Empty disables onboarding. */
    ADMIN_TOKEN: z.string().min(32).optional(),
    /** Kenya shillings per US dollar used to price KES invoices in USD stablecoins. */
    KES_PER_USD: z
      .string()
      .regex(/^\d{1,6}(\.\d{1,6})?$/)
      .default("129.00"),
    INVOICE_TTL_MINUTES: z.coerce.number().int().min(5).max(1440).default(30),
    RPC_URL_ETHEREUM: z.url().optional(),
    RPC_URL_POLYGON: z.url().optional(),
    RPC_URL_BASE: z.url().optional(),
    /** Allow webhooks to private addresses (localhost etc.). Never in production. */
    ALLOW_PRIVATE_WEBHOOKS: z
      .enum(["true", "false"])
      .default("false")
      .transform((v) => v === "true"),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  })
  .superRefine((c, ctx) => {
    if (c.NODE_ENV !== "production") return;
    if (!c.DATABASE_URL) ctx.addIssue({ code: "custom", path: ["DATABASE_URL"], message: "required in production" });
    if (!c.REDIS_URL) ctx.addIssue({ code: "custom", path: ["REDIS_URL"], message: "required in production" });
    if (!c.PUBLIC_URL.startsWith("https://"))
      ctx.addIssue({ code: "custom", path: ["PUBLIC_URL"], message: "must be https in production" });
    if (c.ALLOW_PRIVATE_WEBHOOKS)
      ctx.addIssue({ code: "custom", path: ["ALLOW_PRIVATE_WEBHOOKS"], message: "must be false in production" });
  });

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Treat empty strings as unset, so a blank line in .env does not fail URL validation.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ""));
  const parsed = schema.safeParse(cleaned);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${problems}`);
  }
  return parsed.data;
}
