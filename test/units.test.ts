import { HDKey } from "@scure/bip32";
import { mnemonicToSeedSync } from "@scure/bip39";
import { describe, expect, it } from "vitest";
import { RpcError, rpcClient } from "../src/chain/client.js";
import { deriveAddress, parseXpub, XpubError } from "../src/chain/hd.js";
import { loadConfig } from "../src/config.js";
import { fiatToToken, fromMinor, toMinor } from "../src/money.js";
import { backoffMs, memoryQueue } from "../src/queue.js";
import { newApiKey, Sealer, sha256, signWebhook, verifyWebhook } from "../src/security/crypto.js";
import { isPrivateAddress, UnsafeUrlError, validateWebhookUrl } from "../src/security/ssrf.js";
import { accountXpub, MNEMONIC } from "./helpers.js";

describe("money", () => {
  it("converts decimal strings to minor units exactly", () => {
    expect(toMinor("25.5", 6)).toBe(25_500_000n);
    expect(toMinor("0.000001", 6)).toBe(1n);
    expect(toMinor("100", 2)).toBe(10_000n);
    expect(() => toMinor("0.0000001", 6)).toThrow(RangeError);
    expect(() => toMinor("-1", 6)).toThrow(RangeError);
    expect(() => toMinor("1e5", 6)).toThrow(RangeError);
    expect(() => toMinor("0x10", 6)).toThrow(RangeError);
  });

  it("formats minor units", () => {
    expect(fromMinor(25_500_000n, 6)).toBe("25.5");
    expect(fromMinor(1n, 6)).toBe("0.000001");
    expect(fromMinor(0n, 6)).toBe("0");
    expect(fromMinor(1_000_000n, 6)).toBe("1");
  });

  it("prices KES in stablecoins, rounding in the merchant's favour", () => {
    // 1,290 KES at 129 KES/USD = exactly 10 USD
    expect(fiatToToken("1290", "129", 6)).toBe(10_000_000n);
    // 1,000 KES at 129 = 7.751937984... USD, rounded up to 7.751938
    expect(fiatToToken("1000", "129", 6)).toBe(7_751_938n);
    expect(fiatToToken("0.01", "129.5", 6)).toBe(78n);
  });
});

describe("Sealer", () => {
  const key = (n: number) => Buffer.alloc(32, n).toString("base64");

  it("round-trips and binds ciphertext to its context", () => {
    const s = Sealer.fromSpec(`k1:${key(1)}`);
    const sealed = s.seal("xpub-secret", "merchant-a");
    expect(sealed.startsWith("k1.")).toBe(true);
    expect(s.open(sealed, "merchant-a")).toBe("xpub-secret");
    expect(() => s.open(sealed, "merchant-b")).toThrow();
  });

  it("detects tampering", () => {
    const s = Sealer.fromSpec(`k1:${key(1)}`);
    const sealed = s.seal("hello", "ctx");
    const flipped = `${sealed.slice(0, -2)}${sealed.at(-2) === "A" ? "B" : "A"}${sealed.at(-1)}`;
    expect(() => s.open(flipped, "ctx")).toThrow();
  });

  it("rotates keys: new data uses the first key, old data still opens", () => {
    const old = Sealer.fromSpec(`k1:${key(1)}`).seal("old", "c");
    const rotated = Sealer.fromSpec(`k2:${key(2)},k1:${key(1)}`);
    expect(rotated.open(old, "c")).toBe("old");
    expect(rotated.seal("new", "c").startsWith("k2.")).toBe(true);
  });

  it("refuses bad keys", () => {
    expect(() => Sealer.fromSpec(`k1:${Buffer.alloc(16).toString("base64")}`)).toThrow(/32 bytes/);
    expect(() => Sealer.fromSpec("nonsense")).toThrow();
  });
});

describe("API keys and webhook signatures", () => {
  it("issues prefixed keys and stores only a hash", () => {
    const k = newApiKey();
    expect(k.key).toMatch(/^cp_live_[A-Za-z0-9_-]{43}$/);
    expect(k.hash).toBe(sha256(k.key));
    expect(k.hash).not.toContain(k.key.slice(8));
  });

  it("signs webhooks the way merchants verify them", () => {
    const body = '{"type":"invoice.paid"}';
    const header = signWebhook("whsec_abc", body, 1_800_000_000);
    expect(verifyWebhook("whsec_abc", body, header, 1_800_000_100)).toBe(true);
    expect(verifyWebhook("whsec_abc", `${body} `, header, 1_800_000_100)).toBe(false); // body changed
    expect(verifyWebhook("whsec_xyz", body, header, 1_800_000_100)).toBe(false); // wrong secret
    expect(verifyWebhook("whsec_abc", body, header, 1_800_001_000)).toBe(false); // too old: replay
    expect(verifyWebhook("whsec_abc", body, "t=1800000000", 1_800_000_000)).toBe(false);
  });
});

describe("HD derivation (watch-only)", () => {
  it("matches the standard derivation path m/44'/60'/0'/0/i", () => {
    const account = parseXpub(accountXpub());
    expect(deriveAddress(account, 0)).toBe("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
    expect(deriveAddress(account, 1)).toBe("0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
  });

  it("gives every index a different address", () => {
    const account = parseXpub(accountXpub());
    const seen = new Set(Array.from({ length: 50 }, (_, i) => deriveAddress(account, i)));
    expect(seen.size).toBe(50);
  });

  it("refuses private keys", () => {
    const xprv = HDKey.fromMasterSeed(mnemonicToSeedSync(MNEMONIC)).derive("m/44'/60'/0'").privateExtendedKey;
    expect(() => parseXpub(xprv)).toThrow(/PRIVATE key/);
  });

  it("refuses keys at the wrong depth and garbage", () => {
    const root = HDKey.fromMasterSeed(mnemonicToSeedSync(MNEMONIC)).publicExtendedKey;
    expect(() => parseXpub(root)).toThrow(XpubError);
    expect(() => parseXpub("xpub-not-really")).toThrow(XpubError);
  });
});

describe("SSRF protection", () => {
  it("classifies private and public addresses", () => {
    for (const ip of [
      "127.0.0.1",
      "10.1.2.3",
      "172.20.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "0.0.0.0",
      "::1",
      "fd00::1",
      "::ffff:127.0.0.1",
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });

  it("validates webhook URLs", () => {
    expect(validateWebhookUrl("https://shop.example.com/hooks", false).hostname).toBe("shop.example.com");
    for (const bad of [
      "http://shop.example.com/hooks",
      "https://127.0.0.1/x",
      "https://169.254.169.254/latest/meta-data",
      "https://localhost/x",
      "https://user:pass@shop.example.com/",
      "ftp://shop.example.com/",
      "not a url",
    ]) {
      expect(() => validateWebhookUrl(bad, false), bad).toThrow(UnsafeUrlError);
    }
    expect(validateWebhookUrl("http://127.0.0.1:9000/x", true).port).toBe("9000");
  });
});

describe("config", () => {
  const base = { MASTER_KEYS: `k1:${Buffer.alloc(32).toString("base64")}` };

  it("applies defaults and ignores empty values", () => {
    const c = loadConfig({ ...base, DATABASE_URL: "", KES_PER_USD: "" });
    expect(c.KES_PER_USD).toBe("129.00");
    expect(c.DATABASE_URL).toBeUndefined();
  });

  it("is strict in production", () => {
    expect(() => loadConfig({ ...base, NODE_ENV: "production" })).toThrow(/DATABASE_URL.*REDIS_URL.*PUBLIC_URL/);
    expect(() =>
      loadConfig({
        ...base,
        NODE_ENV: "production",
        DATABASE_URL: "postgres://x",
        REDIS_URL: "redis://x",
        PUBLIC_URL: "https://pay.example.com",
        ALLOW_PRIVATE_WEBHOOKS: "true",
      }),
    ).toThrow(/ALLOW_PRIVATE_WEBHOOKS/);
  });
});

describe("memory queue", () => {
  it("retries failures with backoff and dedupes ids", async () => {
    const q = memoryQueue(() => 1);
    let calls = 0;
    q.start(async () => {
      calls++;
      if (calls < 3) throw new Error("boom");
    });
    await q.enqueue("a");
    await q.enqueue("a");
    await new Promise((r) => setTimeout(r, 50));
    await q.idle();
    expect(calls).toBe(3);
  });

  it("backs off exponentially up to a cap", () => {
    expect(backoffMs(1)).toBe(30_000);
    expect(backoffMs(2)).toBe(60_000);
    expect(backoffMs(30)).toBe(12 * 3_600_000);
  });
});

describe("RPC client", () => {
  it("never puts the RPC URL (which may hold an API key) in errors", async () => {
    const client = rpcClient("http://127.0.0.1:9/v2/SECRET-API-KEY-123", "polygon");
    const err = await client.head().then(
      () => null,
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(RpcError);
    expect(err!.message).toMatch(/^polygon: /);
    expect(err!.message).not.toContain("SECRET-API-KEY-123");
    expect(String(err!.stack)).not.toContain("SECRET-API-KEY-123");
  });
});
