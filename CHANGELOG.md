# Changelog

## 0.1.0 – 2026-12-20

First release.

- Watch-only invoices in USDT/USDC on Ethereum, Polygon and Base, priced in tokens, USD or KES.
- Per-invoice addresses derived from merchant xpubs; private keys refused.
- Chain worker reading confirmed blocks only, with exactly-once crediting and partial, over- and late-payment handling.
- Signed webhooks through a transactional outbox and BullMQ, with retries and redelivery.
- Hosted checkout page with an EIP-681 QR code and live status.
- Scoped, hashed, revocable API keys; Idempotency-Key support; append-only audit log.
- Docker Compose stack and Terraform for AWS (ECS Fargate, RDS, ElastiCache, ALB + WAF, Secrets Manager).
