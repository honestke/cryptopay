# Security

## Reporting a vulnerability

Report privately through a GitHub security advisory on this repository
("Report a vulnerability"), not in a public issue. You will get a reply
within 3 working days, and a fix or mitigation plan within 14 days for
confirmed issues. Please do not test against production merchants' data.

## Design principles

1. **Custody is the biggest risk, so there is none.** The gateway is watch-only. It stores xpubs and refuses private keys. Nothing in the system can sign a transaction.
2. **Money logic is exact.** All amounts are bigint minor units. Fiat conversion rounds up, in the merchant's favour.
3. **The chain is untrusted until it is final.** Only confirmed blocks are read, and transfers count only from the exact token contracts listed in `src/chain/chains.ts`.
4. **State changes and their notifications are atomic** (transactional outbox). Delivery is at least once and signed.

## Controls

| Area | Control |
|---|---|
| Keys | xprv/tprv refused at onboarding; only account-level (depth 3) xpubs accepted; one merchant per xpub |
| Secrets at rest | xpubs and webhook secrets sealed with AES-256-GCM, merchant-bound AAD, key ids for rotation (`MASTER_KEYS`) |
| API keys | `cp_live_` + 256-bit random, SHA-256 at rest, prefix shown for identification, revocable, a key cannot revoke itself, at most 20 active |
| Admin | One operator token (≥ 32 characters), constant-time comparison; can only onboard merchants |
| Payments | Exact contract match; confirmations per chain; unique (chain, tx, log index); invoice row locked while crediting; expired invoices never reopened |
| Webhooks | https-only public targets; connect-time IP check (anti DNS-rebinding); no redirects; response body discarded; 10 s timeout; HMAC with timestamp |
| HTTP | CSP, HSTS, `nosniff`, `frame-ancestors 'none'`, `Cache-Control: no-store` on the API, 32 KB bodies, strict zod schemas (unknown fields rejected), rate limits |
| Checkout | Every value HTML-escaped, no inline script, public view shows no metadata or merchant ids, `noindex` |
| Logs | Authorization headers and secrets redacted; RPC URLs stripped from errors |
| Data | Append-only audit log enforced by a trigger; no DELETE paths in the API |
| Infrastructure | Private subnets, least-privilege security groups, RDS with forced TLS and verified CA, Redis TLS + AUTH, encrypted storage, WAF, ALB dropping invalid headers, TLS 1.2+ policy, immutable ECR tags with scan on push, VPC flow logs |
| Supply chain | `npm audit`, Dependabot (npm, Actions, Docker, Terraform), lockfile installs |

## Operator responsibilities

- Keep `MASTER_KEYS`, `ADMIN_TOKEN` and RPC URLs in a secret manager.
- To rotate `MASTER_KEYS`, put a new key first and keep the old one after it. Existing data still decrypts.
- Use reputable RPC providers. Run two providers and compare them if the payment volume justifies it.
- Set `KES_PER_USD` from a rate you trust, and update it regularly. Invoices lock the rate when created.
- Tell merchants to keep their seed phrase offline. CryptoPay never needs it.
