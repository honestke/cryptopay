# Webhooks

Set your endpoint with `PUT /v1/webhook {"url": "https://…"}`. The response
contains a signing secret (`whsec_…`) that is **shown once**. Store it as you
would a password.

## Events

| Type | When |
|---|---|
| `invoice.paid` | The full amount has been received and confirmed. Also sent again if more money arrives later (`overpaid` set) |
| `invoice.partially_paid` | Some, but not all, of the amount arrived (`remaining` set) |
| `invoice.expired` | The invoice expired before being paid in full |
| `invoice.late_payment` | Money arrived after expiry. The invoice is **not** reopened, because the price may be stale. Decide manually |

```json
{
  "id": "evt_6f1c…",
  "type": "invoice.paid",
  "createdAt": "2026-12-20T09:14:03.120Z",
  "data": {
    "invoiceId": "b50093b7-…",
    "chain": "polygon",
    "asset": "USDT",
    "amount": "30",
    "received": "30",
    "overpaid": null,
    "payment": { "txHash": "0x…", "logIndex": 3, "amount": "30", "blockNumber": "65012345" },
    "metadata": { "orderId": "1001" }
  }
}
```

## Delivery

- At least once: deduplicate on `id` (also in the `CryptoPay-Event-Id` header).
- **Order is not guaranteed.** Use `GET /v1/invoices/{id}` as the source of truth when it matters.
- Any 2xx response counts as delivered. Anything else, or a timeout after 10 s, is retried with exponential backoff (30 s, 1 min, 2 min, … up to 12 h) for 10 attempts.
- Redirects are not followed.

## Verifying the signature

Header: `CryptoPay-Signature: t=1797768843,v1=5f2c…`

`v1` is the hex HMAC-SHA256, keyed with your secret, of `` `${t}.${rawBody}` ``.
Use the **raw** request body: re-serialising the JSON changes it.

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function verify(secret, rawBody, header, toleranceSec = 300) {
  const parts = Object.fromEntries(header.split(",").map((kv) => kv.split("=")));
  const t = Number(parts.t);
  if (!Number.isInteger(t) || Math.abs(Date.now() / 1000 - t) > toleranceSec) return false; // replay
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  return expected.length === parts.v1?.length && timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
}
```

```python
import hmac, hashlib, time

def verify(secret: str, raw_body: bytes, header: str, tolerance: int = 300) -> bool:
    parts = dict(p.split("=", 1) for p in header.split(","))
    t = int(parts.get("t", "0"))
    if abs(time.time() - t) > tolerance:
        return False
    expected = hmac.new(secret.encode(), f"{t}.".encode() + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, parts.get("v1", ""))
```

To rotate the secret, call `PUT /v1/webhook` again. The new secret applies
immediately.
