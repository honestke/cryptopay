import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ADMIN_TOKEN, accountXpub, setup } from "./helpers.js";

let t: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  t = await setup();
});
afterEach(() => t.close());

describe("health and headers", () => {
  it("answers health checks with security headers", async () => {
    const r = await t.call("GET", "/healthz");
    expect(r.status).toBe(200);
    expect(r.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(r.headers["strict-transport-security"]).toBeTruthy();
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect((await t.call("GET", "/readyz")).status).toBe(200);
  });
});

describe("merchant onboarding", () => {
  it("needs the admin token", async () => {
    expect((await t.call("POST", "/v1/admin/merchants", undefined, { name: "X Ltd", xpub: accountXpub() })).status).toBe(401);
    expect((await t.call("POST", "/v1/admin/merchants", "wrong", { name: "X Ltd", xpub: accountXpub() })).status).toBe(401);
    const { apiKey } = await t.merchant();
    // A merchant key is not an admin token.
    expect((await t.call("POST", "/v1/admin/merchants", apiKey, { name: "Y Ltd", xpub: accountXpub() })).status).toBe(401);
  });

  it("refuses private keys and invalid xpubs", async () => {
    const r = await t.call("POST", "/v1/admin/merchants", ADMIN_TOKEN, {
      name: "Careless Ltd",
      xpub: "xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi",
    });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/PRIVATE key/);
    expect((await t.call("POST", "/v1/admin/merchants", ADMIN_TOKEN, { name: "Bad Ltd", xpub: "xpub123" })).status).toBe(400);
  });

  it("refuses an xpub that another merchant already uses", async () => {
    await t.merchant("First Ltd");
    const r = await t.call("POST", "/v1/admin/merchants", ADMIN_TOKEN, { name: "Copycat Ltd", xpub: accountXpub() });
    expect(r.status).toBe(409);
  });

  it("never returns the xpub", async () => {
    const { apiKey } = await t.merchant();
    const me = await t.call("GET", "/v1/me", apiKey);
    expect(me.status).toBe(200);
    expect(me.raw).not.toContain("xpub");
  });
});

describe("API keys", () => {
  it("authenticates, issues, lists and revokes keys", async () => {
    const { apiKey } = await t.merchant();
    expect((await t.call("GET", "/v1/me")).status).toBe(401);
    expect((await t.call("GET", "/v1/me", "cp_live_made-up")).status).toBe(401);

    const created = await t.call("POST", "/v1/api-keys", apiKey, { label: "checkout server" });
    expect(created.status).toBe(201);
    const second = created.body.key as string;
    expect((await t.call("GET", "/v1/me", second)).status).toBe(200);

    const list = await t.call("GET", "/v1/api-keys", apiKey);
    expect(list.body).toHaveLength(2);
    expect(list.raw).not.toContain(second); // only prefixes are listed
    expect(list.raw).not.toContain("hash");

    expect((await t.call("DELETE", `/v1/api-keys/${created.body.id}`, apiKey)).status).toBe(204);
    expect((await t.call("GET", "/v1/me", second)).status).toBe(401);
  });

  it("does not let a key revoke itself", async () => {
    const { apiKey } = await t.merchant();
    const [own] = (await t.call("GET", "/v1/api-keys", apiKey)).body;
    expect((await t.call("DELETE", `/v1/api-keys/${own.id}`, apiKey)).status).toBe(409);
  });
});

describe("invoices", () => {
  it("creates an invoice with a fresh watch-only address", async () => {
    const { apiKey } = await t.merchant();
    const a = await t.call("POST", "/v1/invoices", apiKey, {
      chain: "testchain",
      asset: "USDT",
      amount: "25.50",
      description: "Order 1001",
    });
    const b = await t.call("POST", "/v1/invoices", apiKey, { chain: "testchain", asset: "USDT", amount: "10" });
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ status: "pending", amount: "25.5", amountMinor: "25500000", received: "0", asset: "USDT" });
    expect(a.body.address).toBe("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"); // index 0
    expect(b.body.address).toBe("0x70997970C51812dc3A010C7d01b50e0d17dc79C8"); // index 1: never reused
    expect(a.body.checkoutUrl).toBe(`https://pay.example.com/pay/${a.body.id}`);
    expect(a.body.paymentUri).toContain("@31337/transfer?address=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266&uint256=25500000");
  });

  it("prices KES invoices with the configured rate", async () => {
    const { apiKey } = await t.merchant();
    const r = await t.call("POST", "/v1/invoices", apiKey, {
      chain: "testchain",
      asset: "USDT",
      fiatAmount: "2580",
      fiatCurrency: "KES",
    });
    expect(r.status).toBe(201);
    expect(r.body.amount).toBe("20");
    expect(r.body.fiat).toEqual({ currency: "KES", amount: "2580.00", rate: "129.000000" });
  });

  it("validates input", async () => {
    const { apiKey } = await t.merchant();
    const bad = [
      { chain: "testchain", asset: "DOGE", amount: "1" },
      { chain: "mars", asset: "USDT", amount: "1" },
      { chain: "testchain", asset: "USDT", amount: "-5" },
      { chain: "testchain", asset: "USDT", amount: "1.0000001" },
      { chain: "testchain", asset: "USDT", amount: "0" },
      { chain: "testchain", asset: "USDT" },
      { chain: "testchain", asset: "USDT", amount: "1", fiatAmount: "100", fiatCurrency: "KES" },
      { chain: "testchain", asset: "USDT", amount: "1", merchantId: "someone-else" },
      { chain: "testchain", asset: "USDT", amount: 5 },
    ];
    for (const body of bad) {
      expect((await t.call("POST", "/v1/invoices", apiKey, body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it("honours Idempotency-Key", async () => {
    const { apiKey } = await t.merchant();
    const body = { chain: "testchain", asset: "USDT", amount: "5" };
    const h = { "idempotency-key": "order-1001-attempt" };
    const first = await t.call("POST", "/v1/invoices", apiKey, body, h);
    const again = await t.call("POST", "/v1/invoices", apiKey, body, h);
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(again.headers["idempotent-replayed"]).toBe("true");
    expect(again.body.id).toBe(first.body.id);
    expect((await t.call("POST", "/v1/invoices", apiKey, { ...body, amount: "6" }, h)).status).toBe(409);
    // A replay must not burn an address index.
    const next = await t.call("POST", "/v1/invoices", apiKey, body);
    expect(next.body.address).toBe("0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
  });

  it("lists and filters", async () => {
    const { apiKey } = await t.merchant();
    for (const amount of ["1", "2", "3"])
      await t.call("POST", "/v1/invoices", apiKey, { chain: "testchain", asset: "USDT", amount });
    expect((await t.call("GET", "/v1/invoices?limit=2", apiKey)).body).toHaveLength(2);
    expect((await t.call("GET", "/v1/invoices?status=paid", apiKey)).body).toHaveLength(0);
    expect((await t.call("GET", "/v1/invoices?status=bogus", apiKey)).status).toBe(400);
  });
});

describe("tenant isolation", () => {
  it("hides one merchant's invoices, keys and events from another", async () => {
    const a = await t.merchant("Shop A");
    const b = await t.merchant("Shop B", accountXpub(undefined, 1));
    const inv = await t.call("POST", "/v1/invoices", a.apiKey, { chain: "testchain", asset: "USDT", amount: "5" });
    expect((await t.call("GET", `/v1/invoices/${inv.body.id}`, b.apiKey)).status).toBe(404);
    expect((await t.call("GET", "/v1/invoices", b.apiKey)).body).toHaveLength(0);
    const [keyA] = (await t.call("GET", "/v1/api-keys", a.apiKey)).body;
    expect((await t.call("DELETE", `/v1/api-keys/${keyA.id}`, b.apiKey)).status).toBe(404);
    expect((await t.call("GET", `/v1/invoices/not-a-uuid`, a.apiKey)).status).toBe(404);
  });
});

describe("public checkout", () => {
  it("exposes only what a payer needs", async () => {
    const { apiKey } = await t.merchant();
    const inv = await t.call("POST", "/v1/invoices", apiKey, {
      chain: "testchain",
      asset: "USDT",
      amount: "5",
      metadata: { customerEmail: "jane@example.com" },
    });
    const pub = await t.call("GET", `/v1/public/invoices/${inv.body.id}`);
    expect(pub.status).toBe(200);
    expect(pub.body).toMatchObject({ status: "pending", amount: "5", merchantName: "Mama Mboga Ltd" });
    expect(pub.raw).not.toContain("jane@example.com");
    expect(pub.raw).not.toContain("metadata");
    expect(pub.raw).not.toContain("merchant_id");
  });

  it("renders an escaped checkout page with a QR code", async () => {
    const { apiKey } = await t.merchant(`Evil <script>alert(1)</script> Ltd`);
    const inv = await t.call("POST", "/v1/invoices", apiKey, {
      chain: "testchain",
      asset: "USDT",
      amount: "5",
      description: `"><img src=x onerror=alert(2)>`,
    });
    const page = await t.call("GET", `/pay/${inv.body.id}`);
    expect(page.status).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    expect(page.raw).not.toContain("<script>alert");
    expect(page.raw).not.toContain("<img src=x");
    expect(page.raw).toContain("&lt;script&gt;");
    expect(page.raw).toContain('src="data:image/png;base64,');
    expect(page.raw).toContain('<script src="/checkout.js"></script>');
    expect((await t.call("GET", "/checkout.js")).status).toBe(200);
    expect((await t.call("GET", "/pay/00000000-0000-4000-8000-000000000000")).status).toBe(404);
  });
});

describe("webhook configuration", () => {
  it("returns a signing secret once and rejects unsafe URLs in strict mode", async () => {
    const strict = await setup({ allowPrivateWebhooks: false });
    try {
      const { apiKey } = await strict.merchant();
      const ok = await strict.call("PUT", "/v1/webhook", apiKey, { url: "https://shop.example.com/hooks" });
      expect(ok.status).toBe(200);
      expect(ok.body.secret).toMatch(/^whsec_/);
      expect((await strict.call("GET", "/v1/me", apiKey)).raw).not.toContain(ok.body.secret);
      for (const url of [
        "http://shop.example.com/x",
        "https://169.254.169.254/latest",
        "https://localhost:6379/",
        "https://10.0.0.5/",
      ]) {
        expect((await strict.call("PUT", "/v1/webhook", apiKey, { url })).status, url).toBe(400);
      }
    } finally {
      await strict.close();
    }
  });
});
