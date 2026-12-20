import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyWebhook } from "../src/security/crypto.js";
import { expireInvoices, MAX_RANGE, scanChain } from "../src/services/watcher.js";
import { deliver, dispatchPending } from "../src/services/webhooks.js";
import { FAKE_USDT, setup, webhookReceiver } from "./helpers.js";

let t: Awaited<ReturnType<typeof setup>>;
let hooks: Awaited<ReturnType<typeof webhookReceiver>>;
let apiKey: string;
let secret: string;

beforeEach(async () => {
  t = await setup();
  hooks = await webhookReceiver();
  ({ apiKey } = await t.merchant());
  secret = (await t.call("PUT", "/v1/webhook", apiKey, { url: hooks.url })).body.secret;
});
afterEach(async () => {
  await hooks.close();
  await t.close();
});

const invoice = async (amount = "25") =>
  (await t.call("POST", "/v1/invoices", apiKey, { chain: "testchain", asset: "USDT", amount, metadata: { orderId: "1001" } }))
    .body;

/** Advance the chain so blocks up to `block` are confirmed, then scan and deliver. */
async function confirmAndScan(block: bigint) {
  t.chain.headBlock = block + 3n;
  while (await scanChain(t.ctx, "testchain")) {}
  await dispatchPending(t.ctx);
  await t.queue.idle();
}

const status = async (id: string) => (await t.call("GET", `/v1/invoices/${id}`, apiKey)).body;

describe("payment detection", () => {
  it("marks an invoice paid once the transfer is confirmed, and sends a signed webhook", async () => {
    const inv = await invoice("25");
    await confirmAndScan(100n); // initialise the cursor
    t.chain.pay(inv.address, 25_000_000n, { block: 105n });

    t.chain.headBlock = 106n; // only 1 confirmation: not yet
    await scanChain(t.ctx, "testchain");
    expect((await status(inv.id)).status).toBe("pending");

    await confirmAndScan(105n);
    const paid = await status(inv.id);
    expect(paid).toMatchObject({ status: "paid", received: "25", remaining: "0" });
    expect(paid.payments).toHaveLength(1);
    expect(paid.payments[0].explorerUrl).toMatch(/^https:\/\/explorer\.test\/tx\/0x/);

    expect(hooks.received).toHaveLength(1);
    const [hook] = hooks.received;
    const event = JSON.parse(hook!.body);
    expect(event).toMatchObject({
      type: "invoice.paid",
      data: { invoiceId: inv.id, received: "25", metadata: { orderId: "1001" } },
    });
    expect(event.id).toMatch(/^evt_[0-9a-f]{32}$/);
    const sig = hook!.headers["cryptopay-signature"] as string;
    expect(verifyWebhook(secret, hook!.body, sig, Math.floor(t.clock.now.getTime() / 1000))).toBe(true);
    expect(verifyWebhook("whsec_wrong", hook!.body, sig, Math.floor(t.clock.now.getTime() / 1000))).toBe(false);
  });

  it("handles partial payments that are later topped up", async () => {
    const inv = await invoice("25");
    await confirmAndScan(100n);
    t.chain.pay(inv.address, 10_000_000n, { block: 101n });
    await confirmAndScan(101n);
    expect(await status(inv.id)).toMatchObject({ status: "partially_paid", received: "10", remaining: "15" });

    t.chain.pay(inv.address, 15_000_000n, { block: 102n });
    await confirmAndScan(102n);
    expect((await status(inv.id)).status).toBe("paid");
    expect(hooks.received.map((h) => JSON.parse(h.body).type)).toEqual(["invoice.partially_paid", "invoice.paid"]);
  });

  it("reports overpayment", async () => {
    const inv = await invoice("25");
    await confirmAndScan(100n);
    t.chain.pay(inv.address, 30_000_000n, { block: 101n });
    await confirmAndScan(101n);
    expect(await status(inv.id)).toMatchObject({ status: "paid", overpaid: "5" });
    expect(JSON.parse(hooks.received[0]!.body).data.overpaid).toBe("5");
  });

  it("ignores look-alike tokens from other contracts", async () => {
    const inv = await invoice("25");
    await confirmAndScan(100n);
    t.chain.pay(inv.address, 25_000_000n, { block: 101n, token: FAKE_USDT });
    await confirmAndScan(101n);
    expect((await status(inv.id)).status).toBe("pending");
    expect(hooks.received).toHaveLength(0);
  });

  it("credits each transfer exactly once, even if rescanned", async () => {
    const inv = await invoice("25");
    await confirmAndScan(100n);
    t.chain.pay(inv.address, 10_000_000n, { block: 101n });
    await confirmAndScan(101n);
    // Rewind the cursor, as after a crash before the cursor was saved.
    await t.ctx.db.query("UPDATE chain_cursors SET last_block = 90 WHERE chain = 'testchain'");
    await confirmAndScan(101n);
    expect(await status(inv.id)).toMatchObject({ received: "10", status: "partially_paid" });
    expect((await status(inv.id)).payments).toHaveLength(1);
  });

  it("scans in bounded ranges when far behind", async () => {
    await invoice("1");
    await confirmAndScan(100n);
    t.chain.calls = [];
    t.chain.headBlock = 100n + MAX_RANGE * 3n;
    while (await scanChain(t.ctx, "testchain")) {}
    expect(t.chain.calls.length).toBeGreaterThanOrEqual(3);
    for (const c of t.chain.calls) expect(c.toBlock - c.fromBlock + 1n).toBeLessThanOrEqual(MAX_RANGE);
  });
});

describe("expiry", () => {
  it("expires unpaid invoices and reports late payments without reopening them", async () => {
    const inv = await invoice("25");
    await confirmAndScan(100n);
    t.clock.now = new Date(t.clock.now.getTime() + 31 * 60_000);
    expect(await expireInvoices(t.ctx)).toBe(1);
    expect((await status(inv.id)).status).toBe("expired");

    t.chain.pay(inv.address, 25_000_000n, { block: 101n });
    await confirmAndScan(101n);
    const after = await status(inv.id);
    expect(after.status).toBe("expired");
    expect(after.received).toBe("25");
    expect(after.payments[0].late).toBe(true);
    // Delivery is concurrent, so arrival order is not guaranteed (merchants must not rely on it).
    expect(hooks.received.map((h) => JSON.parse(h.body).type).sort()).toEqual(["invoice.expired", "invoice.late_payment"]);
  });

  it("does not expire paid invoices", async () => {
    const inv = await invoice("1");
    await confirmAndScan(100n);
    t.chain.pay(inv.address, 1_000_000n, { block: 101n });
    await confirmAndScan(101n);
    t.clock.now = new Date(t.clock.now.getTime() + 60 * 60_000);
    expect(await expireInvoices(t.ctx)).toBe(0);
  });
});

describe("webhook delivery", () => {
  it("retries failed deliveries until the endpoint recovers", async () => {
    await hooks.close();
    let calls = 0;
    hooks = await webhookReceiver(() => (++calls < 3 ? 500 : 200));
    await t.call("PUT", "/v1/webhook", apiKey, { url: hooks.url });
    const inv = await invoice("1");
    await confirmAndScan(100n);
    t.chain.pay(inv.address, 1_000_000n, { block: 101n });
    await confirmAndScan(101n);
    await new Promise((r) => setTimeout(r, 50));
    await t.queue.idle();
    expect(hooks.received).toHaveLength(3);
    const [ev] = (await t.call("GET", "/v1/events", apiKey)).body;
    expect(ev).toMatchObject({ type: "invoice.paid", attempts: 3, lastError: null });
    expect(ev.deliveredAt).toBeTruthy();
  });

  it("can redeliver an event on request", async () => {
    const inv = await invoice("1");
    await confirmAndScan(100n);
    t.chain.pay(inv.address, 1_000_000n, { block: 101n });
    await confirmAndScan(101n);
    const [ev] = (await t.call("GET", "/v1/events", apiKey)).body;
    const r = await t.call("POST", `/v1/events/${ev.id}/redeliver`, apiKey);
    expect(r.body).toMatchObject({ delivered: true, status: 200 });
    expect(hooks.received).toHaveLength(2);
    expect(hooks.received[0]!.headers["cryptopay-event-id"]).toBe(hooks.received[1]!.headers["cryptopay-event-id"]);
  });

  it("refuses to deliver to private addresses in strict mode", async () => {
    const strict = await setup({ allowPrivateWebhooks: false });
    try {
      const m = await strict.merchant();
      // Simulate a URL that was public when saved but now points inside (DNS rebinding).
      await strict.ctx.db.query("UPDATE merchants SET webhook_url = $2, webhook_secret_sealed = $3 WHERE id = $1", [
        m.merchant.id,
        hooks.url,
        strict.ctx.sealer.seal("whsec_x", `whsec:${m.merchant.id}`),
      ]);
      const [{ id }] = (await strict.ctx.db.query(
        "INSERT INTO webhook_events (id, merchant_id, type, payload) VALUES (gen_random_uuid(), $1, 'invoice.paid', '{}') RETURNING id",
        [m.merchant.id],
      )) as [{ id: string }];
      await expect(deliver(strict.ctx, id)).rejects.toThrow();
      expect(hooks.received).toHaveLength(0);
    } finally {
      await strict.close();
    }
  });
});
