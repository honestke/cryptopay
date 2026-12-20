import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * AES-256-GCM sealing for secrets the server must be able to read back
 * (merchant xpubs, webhook signing secrets). Ciphertexts carry their key id,
 * so keys rotate by adding a new key first and keeping old ones listed.
 */
export class Sealer {
  private readonly keys: Map<string, Buffer>;

  constructor(
    keys: Map<string, Buffer>,
    private readonly current: string,
  ) {
    for (const [id, key] of keys) {
      if (key.length !== 32) throw new Error(`key ${id} must be 32 bytes`);
      if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`key id ${id} must be alphanumeric`);
    }
    if (!keys.has(current)) throw new Error(`current key ${current} is missing`);
    this.keys = keys;
  }

  /** Parses "id:base64,id2:base64"; the first key encrypts. */
  static fromSpec(spec: string): Sealer {
    const keys = new Map<string, Buffer>();
    let first = "";
    for (const part of spec
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean)) {
      const [id, b64] = part.split(":");
      if (!id || !b64) throw new Error("MASTER_KEYS must look like id:base64key");
      keys.set(id, Buffer.from(b64, "base64"));
      first ||= id;
    }
    return new Sealer(keys, first);
  }

  /** Encrypts plaintext bound to context (for example the merchant id). */
  seal(plaintext: string, context: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.keys.get(this.current)!, iv);
    cipher.setAAD(Buffer.from(context));
    const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return `${this.current}.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`;
  }

  open(sealed: string, context: string): string {
    const dot = sealed.indexOf(".");
    const key = this.keys.get(sealed.slice(0, dot));
    if (dot < 1 || !key) throw new Error("unknown key id");
    const raw = Buffer.from(sealed.slice(dot + 1), "base64url");
    if (raw.length < 28) throw new Error("ciphertext too short");
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  }
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");

/** API keys look like cp_live_<43 chars>. Only the SHA-256 is stored. */
export function newApiKey(): { key: string; prefix: string; hash: string } {
  const key = `cp_live_${randomToken(32)}`;
  return { key, prefix: key.slice(0, 14), hash: sha256(key) };
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// --- Webhook signatures (Stripe-style) ------------------------------------------

/** Header value for a webhook: "t=<unix>,v1=<hex hmac of `${t}.${body}`>". */
export function signWebhook(secret: string, body: string, unix: number): string {
  const mac = createHmac("sha256", secret).update(`${unix}.${body}`).digest("hex");
  return `t=${unix},v1=${mac}`;
}

/**
 * What a merchant's server runs to check a webhook. Exported so it can be
 * documented and tested exactly as merchants should use it.
 */
export function verifyWebhook(secret: string, body: string, header: string, nowUnix: number, toleranceSec = 300): boolean {
  const parts = Object.fromEntries(
    header.split(",").map((kv) => {
      const i = kv.indexOf("=");
      return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()];
    }),
  );
  const t = Number(parts.t);
  if (!Number.isInteger(t) || Math.abs(nowUnix - t) > toleranceSec || !parts.v1) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  return safeEqual(expected, parts.v1);
}
