-- CryptoPay schema. Amounts are token minor units (for example 1 USDT = 1000000) stored as numeric(78,0).

CREATE TABLE merchants (
  id                     uuid PRIMARY KEY,
  name                   text NOT NULL CHECK (length(name) BETWEEN 2 AND 120),
  xpub_sealed            text NOT NULL,
  -- SHA-256 of the xpub: one wallet account per merchant, so addresses never overlap.
  xpub_hash              text NOT NULL UNIQUE,
  next_index             integer NOT NULL DEFAULT 0 CHECK (next_index >= 0 AND next_index < 2147483648),
  webhook_url            text,
  webhook_secret_sealed  text,
  created_at             timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
  id            uuid PRIMARY KEY,
  merchant_id   uuid NOT NULL REFERENCES merchants(id),
  label         text NOT NULL,
  prefix        text NOT NULL,
  hash          text NOT NULL UNIQUE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz,
  revoked_at    timestamptz
);
CREATE INDEX api_keys_merchant_idx ON api_keys (merchant_id);

CREATE TABLE invoices (
  id                uuid PRIMARY KEY,
  merchant_id       uuid NOT NULL REFERENCES merchants(id),
  chain             text NOT NULL,
  asset             text NOT NULL,
  token_address     text NOT NULL,
  address           text NOT NULL,
  derivation_index  integer NOT NULL,
  amount_minor      numeric(78, 0) NOT NULL CHECK (amount_minor > 0),
  received_minor    numeric(78, 0) NOT NULL DEFAULT 0,
  fiat_currency     text,
  fiat_amount       numeric(18, 2),
  rate              numeric(18, 6),
  status            text NOT NULL CHECK (status IN ('pending', 'partially_paid', 'paid', 'expired')),
  description       text,
  metadata          jsonb NOT NULL DEFAULT '{}',
  created_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NOT NULL,
  paid_at           timestamptz,
  UNIQUE (merchant_id, derivation_index),
  UNIQUE (chain, address)
);
CREATE INDEX invoices_merchant_created_idx ON invoices (merchant_id, created_at DESC);
CREATE INDEX invoices_watch_idx ON invoices (chain, status, expires_at);

CREATE TABLE idempotency_keys (
  merchant_id   uuid NOT NULL REFERENCES merchants(id),
  key           text NOT NULL,
  request_hash  text NOT NULL,
  invoice_id    uuid NOT NULL REFERENCES invoices(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (merchant_id, key)
);

CREATE TABLE payments (
  id            uuid PRIMARY KEY,
  invoice_id    uuid NOT NULL REFERENCES invoices(id),
  chain         text NOT NULL,
  tx_hash       text NOT NULL,
  log_index     integer NOT NULL,
  from_address  text NOT NULL,
  amount_minor  numeric(78, 0) NOT NULL,
  block_number  bigint NOT NULL,
  late          boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (chain, tx_hash, log_index)
);
CREATE INDEX payments_invoice_idx ON payments (invoice_id);

CREATE TABLE chain_cursors (
  chain       text PRIMARY KEY,
  last_block  bigint NOT NULL
);

-- Transactional outbox: written in the same transaction as the change it describes.
CREATE TABLE webhook_events (
  id             uuid PRIMARY KEY,
  merchant_id    uuid NOT NULL REFERENCES merchants(id),
  type           text NOT NULL,
  payload        jsonb NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  enqueued_at    timestamptz,
  delivered_at   timestamptz,
  attempts       integer NOT NULL DEFAULT 0,
  last_error     text
);
CREATE INDEX webhook_events_undelivered_idx ON webhook_events (created_at) WHERE delivered_at IS NULL;
CREATE INDEX webhook_events_merchant_idx ON webhook_events (merchant_id, created_at DESC);

CREATE TABLE audit_log (
  id           bigserial PRIMARY KEY,
  merchant_id  uuid,
  actor        text NOT NULL,
  action       text NOT NULL,
  details      jsonb NOT NULL DEFAULT '{}',
  at           timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION audit_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END $$;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();
