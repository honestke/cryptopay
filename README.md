# CryptoPay

A **watch-only stablecoin payment gateway** for businesses. A merchant gets
paid in USDT or USDC on Ethereum, Polygon or Base, straight into their own
wallet. They can price in Kenya shillings, show customers a hosted checkout
page with a QR code, and get a signed webhook when the money arrives.

CryptoPay **never holds private keys and never touches funds.** Each merchant
registers only their wallet account's extended *public* key (xpub). Every
invoice gets a fresh address derived from it (BIP-32/44, `m/44'/60'/0'/0/i`),
and the money lands in the merchant's own wallet.

![Hosted checkout: 30 USDT on Polygon with QR code](docs/checkout.jpg)

| | |
|---|---|
| **API** | Node.js 24, TypeScript 7, Fastify 5, zod |
| **Worker** | Chain scanner (viem, `eth_getLogs`), expiry job, webhook delivery |
| **Data** | PostgreSQL 17 (transactional outbox, append-only audit log); PGlite in tests |
| **Queue** | Redis + BullMQ: at-least-once webhook delivery with exponential backoff |
| **Cloud** | Terraform for AWS: VPC, ECS Fargate (ARM), RDS, ElastiCache, ALB + WAF, Secrets Manager |

## How a payment works

1. The merchant's server calls `POST /v1/invoices` with, for example, *KSh 3,870 in USDT on Polygon*. CryptoPay prices it at the configured rate (30 USDT), derives the next unused address, and returns a checkout URL.
2. The customer opens `/pay/{id}` and pays by scanning the QR code. It is an EIP-681 URI, so wallets pre-fill the token, address and amount.
3. The **worker** scans confirmed blocks for ERC-20 `Transfer` events from the exact token contract to watched addresses. It credits each transfer once and updates the invoice:
   - **paid**: the full amount arrived (any overpayment is reported);
   - **partially paid**: less than the full amount arrived;
   - **expired**: the invoice timed out unpaid; payments that come after expiry are still reported for review.
4. The status change and its event are written in **one transaction** (transactional outbox). The event is then queued and delivered to the merchant's webhook, **signed with HMAC-SHA256**. Failed deliveries are retried for about 3 days.

## Quick start

```bash
npm ci
cp .env.example .env            # set MASTER_KEYS and ADMIN_TOKEN (commands are in the file)
npm run dev:api                 # in-memory PostgreSQL, in-process queue
```

Full stack (Postgres, Redis, API, worker):

```bash
docker compose up --build
```

Onboard a merchant (platform operator), then use their API key:

```bash
curl -X POST localhost:3000/v1/admin/merchants -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'content-type: application/json' -d '{"name":"Nyama Choma Palace","xpub":"xpub6C…"}'
# → { "merchant": {...}, "apiKey": "cp_live_…" }   (the key is shown once)

curl -X POST localhost:3000/v1/invoices -H "Authorization: Bearer cp_live_…" -H 'Idempotency-Key: order-1001' \
  -H 'content-type: application/json' \
  -d '{"chain":"polygon","asset":"USDT","fiatAmount":"3870","fiatCurrency":"KES","metadata":{"orderId":"1001"}}'
```

## API

Merchant endpoints take `Authorization: Bearer cp_live_…`.

| Method | Path | |
|---|---|---|
| POST | `/v1/admin/merchants` | Onboard a merchant (admin token). Refuses private keys and xpubs already in use |
| GET | `/v1/me` | The merchant behind the key |
| GET/POST | `/v1/api-keys` | List / create keys (shown once) |
| DELETE | `/v1/api-keys/{id}` | Revoke |
| PUT | `/v1/webhook` | Set the webhook URL; returns a new signing secret (shown once) |
| POST | `/v1/invoices` | Create. `amount` in tokens, **or** `fiatAmount` + `fiatCurrency` (`KES`/`USD`). Supports `Idempotency-Key` |
| GET | `/v1/invoices`, `/v1/invoices/{id}` | List (filter by `status`, `before`), or one invoice with its payments |
| GET | `/v1/events` | Webhook events and delivery status |
| POST | `/v1/events/{id}/redeliver` | Send an event again now |
| GET | `/pay/{id}`, `/v1/public/invoices/{id}` | Public checkout page and its polling endpoint |
| GET | `/healthz`, `/readyz` | Liveness / readiness |

Webhooks: see [docs/webhooks.md](docs/webhooks.md) for the payload and how to verify the signature.

## Security

- **Watch-only.** Private keys are refused at onboarding, with a warning to the merchant. The server cannot move funds, so a full breach cannot steal money.
- **Only real tokens count.** Transfers are matched by exact contract address. A fake token called "USDT" is ignored.
- **No re-org losses.** Only blocks a configurable number of confirmations deep are read (12 on Ethereum, 64 on Polygon, 20 on Base).
- **Exactly-once crediting.** `(chain, tx hash, log index)` is unique, so rescans and restarts never double-count.
- **No address reuse.** Every invoice gets the next derivation index, allocated under a row lock. One xpub can belong to only one merchant.
- **Secrets at rest.** xpubs (which would reveal a merchant's whole history) and webhook secrets are AES-256-GCM encrypted, bound to the merchant id, with key ids for rotation. API keys are stored only as SHA-256 hashes.
- **SSRF-proof webhooks.** Webhook URLs must be https and public. Every connection re-checks the resolved IP, which blocks DNS rebinding to `169.254.169.254`, Redis, the database and so on. Redirects are not followed and response bodies are never read.
- **Signed webhooks** with a timestamp (`t=…,v1=…`), verified in constant time; merchants reject anything older than 5 minutes.
- **Tenant isolation.** Every query is scoped to the merchant. Other merchants' records answer 404, and the public checkout exposes no metadata.
- **No secret leaks in logs.** Authorization headers are redacted, and RPC errors are stripped of provider URLs (which often contain API keys). There is a test for this.
- **Hardened edge.** Helmet CSP (`script-src 'self'`, `frame-ancestors 'none'`), HSTS, a 32 KB body limit, rate limits per key and IP, and on AWS a WAF with managed rules and a per-IP limit.
- **Idempotent creation** with `Idempotency-Key`. Retrying with a different body is refused.
- **Append-only audit log**, enforced by a database trigger.

Details: [SECURITY.md](SECURITY.md) · [threat model](docs/threat-model.md) · [architecture](docs/architecture.md)

## Deploying to AWS

```bash
cd infra/terraform
terraform init
terraform apply -var domain_name=pay.example.com -var certificate_arn=arn:aws:acm:…
aws secretsmanager put-secret-value --secret-id cryptopay-production/app \
  --secret-string '{"MASTER_KEYS":"k1:…","ADMIN_TOKEN":"…","RPC_URL_POLYGON":"https://…"}'
docker build -t <ecr_repository_url>:v0.1.0 . && docker push <ecr_repository_url>:v0.1.0
# run the migrate task once, then: terraform apply -var image_tag=v0.1.0 …
```

The database password is generated and rotated by RDS in Secrets Manager and
never appears in Terraform state. Database TLS is verified against the bundled
RDS certificate authority.

## Development

```bash
npm test                 # 48 tests on in-memory PostgreSQL (PGlite)
npm run test:coverage
npm run lint && npm run typecheck
TEST_DATABASE_URL=postgres://… TEST_REDIS_URL=redis://… npm test   # what CI's integration job runs
```
