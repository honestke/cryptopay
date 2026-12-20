/** Hosted checkout page. Every value is HTML-escaped; the page runs no inline script. */

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

interface PublicInvoice {
  id: string;
  merchantName: string;
  status: string;
  chainName: string;
  asset: string;
  address: string;
  amount: string;
  remaining: string;
  description: string | null;
  expiresAt: Date;
}

const STATUS_TEXT: Record<string, string> = {
  pending: "Waiting for payment",
  partially_paid: "Partly paid. Send the remaining amount.",
  paid: "Paid. Thank you!",
  expired: "This invoice has expired",
};

export function checkoutPage(inv: PublicInvoice, qrDataUrl: string): string {
  const open = inv.status === "pending" || inv.status === "partially_paid";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Pay ${esc(inv.merchantName)}</title>
<style>
  :root { font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #0f172a; background: #f1f5f9; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 1rem; box-sizing: border-box; }
  main { background: #fff; border-radius: 16px; box-shadow: 0 10px 30px rgba(15,23,42,.08); padding: 1.75rem; width: min(420px, 100%); }
  h1 { font-size: 1rem; color: #475569; font-weight: 500; margin: 0 0 .25rem; }
  .amount { font-size: 2rem; font-weight: 700; margin: 0; }
  .net { color: #475569; margin: .25rem 0 1rem; font-size: .9rem; }
  .qr { display: block; margin: 1rem auto; width: 240px; height: 240px; }
  .addr { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: .85rem; background: #f1f5f9; padding: .6rem; border-radius: 8px; word-break: break-all; }
  button { margin-top: .5rem; border: 0; background: #0f172a; color: #fff; padding: .6rem 1rem; border-radius: 8px; cursor: pointer; font: inherit; }
  .status { margin-top: 1.25rem; padding: .75rem; border-radius: 8px; background: #fef9c3; }
  .status[data-status="paid"] { background: #dcfce7; }
  .status[data-status="expired"] { background: #fee2e2; }
  .warn { font-size: .8rem; color: #64748b; margin-top: 1rem; }
</style>
</head>
<body>
<main data-invoice="${esc(inv.id)}">
  <h1>Pay ${esc(inv.merchantName)}${inv.description ? ` · ${esc(inv.description)}` : ""}</h1>
  <p class="amount"><span id="remaining">${esc(inv.remaining)}</span> ${esc(inv.asset)}</p>
  <p class="net">on <strong>${esc(inv.chainName)}</strong>, total ${esc(inv.amount)} ${esc(inv.asset)}</p>
  ${open ? `<img class="qr" src="${esc(qrDataUrl)}" alt="QR code with the payment details">` : ""}
  <div class="addr" id="address">${esc(inv.address)}</div>
  <button type="button" id="copy">Copy address</button>
  <div class="status" id="status" data-status="${esc(inv.status)}" role="status">${esc(STATUS_TEXT[inv.status] ?? inv.status)}</div>
  <p class="warn">Send only ${esc(inv.asset)} on ${esc(inv.chainName)} to this address. Other tokens or networks will not be credited.
  Expires ${esc(new Date(inv.expiresAt).toUTCString())}.</p>
</main>
<script src="/checkout.js"></script>
</body>
</html>`;
}

export const CHECKOUT_JS = `"use strict";
(() => {
  const main = document.querySelector("main");
  const id = main.dataset.invoice;
  const text = ${JSON.stringify(STATUS_TEXT)};
  document.getElementById("copy").addEventListener("click", async () => {
    await navigator.clipboard.writeText(document.getElementById("address").textContent);
    document.getElementById("copy").textContent = "Copied";
  });
  const poll = async () => {
    try {
      const res = await fetch("/v1/public/invoices/" + encodeURIComponent(id), { cache: "no-store" });
      if (res.ok) {
        const inv = await res.json();
        const el = document.getElementById("status");
        el.dataset.status = inv.status;
        el.textContent = text[inv.status] || inv.status;
        document.getElementById("remaining").textContent = inv.remaining;
        if (inv.status === "paid" || inv.status === "expired") {
          const qr = document.querySelector(".qr");
          if (qr) qr.remove();
          return;
        }
      }
    } catch {}
    setTimeout(poll, 5000);
  };
  setTimeout(poll, 5000);
})();
`;
