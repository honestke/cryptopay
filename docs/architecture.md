# Architecture

```
                 ┌──────────── AWS WAF ────────────┐
 merchants ─────►│  ALB (TLS 1.2+)                 │
 customers ─────►│        │                        │
                 │   ┌────▼─────┐   ┌───────────┐  │       RPC providers
                 │   │ API × n  │   │  worker   │──┼────►  (Ethereum, Polygon, Base)
                 │   └────┬─────┘   └─┬───┬─────┘  │
                 │        │           │   │ BullMQ │
                 │   ┌────▼───────────▼┐ ┌▼──────┐ │       merchant webhooks
                 │   │ RDS PostgreSQL  │ │ Redis │ │ ────► (https, signed)
                 │   └─────────────────┘ └───────┘ │
                 └──────────── private subnets ────┘
```

## Processes

- **API** (`dist/main.js`): stateless and horizontally scaled. It handles merchant and admin endpoints and the public checkout. It never calls the chain.
- **Worker** (`dist/worker.js`): runs as one instance.
  - Every 10 s, scans each enabled chain, catching up by up to 20 steps of 2,000 blocks.
  - Every 30 s, expires overdue invoices.
  - Every 5 s, moves outbox rows onto the queue.
  - Runs the BullMQ consumer that delivers webhooks.

Without `REDIS_URL` (development), the API process runs the worker loops
itself with an in-memory queue.

## Data flow for a payment

```
scanChain ─► getLogs(token, watched addresses, confirmed range)
          └► BEGIN
               INSERT payment … ON CONFLICT DO NOTHING     -- exactly once
               UPDATE invoice (row locked) status/received
               INSERT webhook_events (outbox)
               UPDATE chain_cursors
             COMMIT
dispatchPending ─► queue.add(jobId = event id)              -- dedupe
BullMQ worker  ─► deliver(): sign, POST, record attempt; throw → retry with backoff
```

Watched addresses are every open invoice, plus invoices expired in the last 7
days, to catch late payments.

## Why these choices

- **xpub derivation instead of one shared address with memos.** ERC-20 transfers carry no reference, so a unique address per invoice is the only reliable way to match payments without custody.
- **Polling `eth_getLogs` instead of WebSocket subscriptions.** Polling survives restarts and provider hiccups, reads only confirmed ranges, and resumes from a cursor saved in the database.
- **Transactional outbox instead of publishing from the request.** A crash can never produce a paid invoice with no notification, or a notification with no paid invoice.
- **PostgreSQL and PGlite behind one small interface.** The same SQL runs in production and in fast, isolated tests, and CI also runs the suite against real PostgreSQL 17.
