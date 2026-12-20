# Threat model

**Assets:** merchants' funds (held in their own wallets), the integrity of
payment status (merchants ship goods on `invoice.paid`), merchant xpubs (they
reveal all of a merchant's past and future addresses), API keys, webhook
secrets, and availability at checkout.

**Actors:** an outside attacker; a malicious customer trying to get goods
without paying; a malicious merchant attacking other merchants; anyone holding
a database backup; a compromised RPC provider; the network between us and
merchants.

| # | Threat | STRIDE | Mitigation | Test |
|---|---|---|---|---|
| T1 | Server breach used to steal funds | Elevation | Watch-only: no private keys exist on the server; xprv refused | `refuses private keys` (unit + API) |
| T2 | Customer pays with a worthless token named "USDT" | Spoofing | Match exact token contract addresses | `ignores look-alike tokens from other contracts` |
| T3 | Payment counted, then reversed by a chain re-org | Tampering | Only blocks ≥ N confirmations deep are scanned | `marks an invoice paid once the transfer is confirmed` |
| T4 | Same transfer credited twice (rescan, crash, two workers) | Tampering | Unique (chain, tx hash, log index); cursor saved in the same transaction | `credits each transfer exactly once, even if rescanned` |
| T5 | Underpayment treated as payment | Tampering | bigint comparison; `partially_paid` status; amounts rounded up | `handles partial payments…`, money tests |
| T6 | Paying an old, cheaper expired invoice | Tampering | Expired invoices never reopen; `invoice.late_payment` for manual review | `expires unpaid invoices and reports late payments…` |
| T7 | Merchant B registers merchant A's xpub to receive A's payment notifications | Spoofing | xpub hash unique across merchants | `refuses an xpub that another merchant already uses` |
| T8 | Address reuse links customers or misattributes payments | Info. disclosure | Index allocated under a row lock; unique (merchant, index) and (chain, address) | `creates an invoice with a fresh watch-only address`, idempotency test |
| T9 | Forged webhook tells a merchant an order is paid | Spoofing | HMAC-SHA256 with per-merchant secret; merchants verify | `signs webhooks the way merchants verify them` |
| T10 | Captured webhook replayed later | Spoofing | Signed timestamp; 5-minute tolerance | same |
| T11 | Webhook URL aimed at internal services (SSRF) | Elevation | https + public-only on save; IP re-checked at connect time; no redirects | SSRF unit tests, `refuses to deliver to private addresses…` |
| T12 | Merchant reads another merchant's invoices or keys | Info. disclosure | Every query scoped by merchant; 404 across tenants | `tenant isolation` |
| T13 | Database backup leaks xpubs and webhook secrets | Info. disclosure | AES-256-GCM sealed with keys outside the database | `Sealer` tests |
| T14 | Leaked API key | Spoofing | Hashed at rest, revocable, prefix for scanners; rate limited | `API keys` tests |
| T15 | XSS on the checkout page via merchant name or description | Tampering | HTML-escaping, CSP `script-src 'self'`, no inline script | `renders an escaped checkout page…` |
| T16 | Checkout leaks order metadata (emails, ids) | Info. disclosure | Public view is an allow-list of fields | `exposes only what a payer needs` |
| T17 | RPC API key leaks through logs | Info. disclosure | Errors rebuilt without the URL | `never puts the RPC URL… in errors` |
| T18 | Retried create request makes duplicate invoices | Tampering | `Idempotency-Key`; different body → 409 | `honours Idempotency-Key` |
| T19 | Flooding the API or checkout | Denial of service | Per-key/IP rate limits; WAF rate rule; body limits; bounded scan ranges | `scans in bounded ranges when far behind` |
| T20 | Merchant endpoint down: events lost | Denial of service | Outbox + retries for ~3 days + manual redelivery | `retries failed deliveries…`, `can redeliver…` |
| T21 | Audit trail rewritten after an incident | Repudiation | Trigger forbids UPDATE/DELETE on `audit_log` | migration |

## Residual risks

- **A compromised RPC provider** could hide payments (availability), but it cannot invent a confirmed transfer from the real token contract without controlling the chain. For high volume, cross-check two providers.
- **Exchange-rate risk** sits with the merchant between invoice creation and payment (the default TTL is 30 minutes).
- **Customers sending the wrong token or network** are not credited. Merchants still control those funds in their own wallets and can refund.
