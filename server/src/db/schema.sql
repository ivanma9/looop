-- Idempotent schema: safe to run on every start.
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS customers (
  id text PRIMARY KEY,
  name text NOT NULL,
  email text NOT NULL,
  tier text NOT NULL CHECK (tier IN ('basic', 'pro', 'enterprise')),
  contract_status text NOT NULL CHECK (contract_status IN ('active', 'expired', 'past_due'))
);
CREATE UNIQUE INDEX IF NOT EXISTS customers_email_lower ON customers (lower(email));

CREATE TABLE IF NOT EXISTS orders (
  id text PRIMARY KEY,
  customer_id text NOT NULL REFERENCES customers (id),
  description text NOT NULL,
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  purchased_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS refunds (
  id text PRIMARY KEY,
  order_id text NOT NULL REFERENCES orders (id),
  customer_id text NOT NULL REFERENCES customers (id),
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  reason text NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- One refund per order: the last line of defence against double refunds.
CREATE UNIQUE INDEX IF NOT EXISTS refunds_one_per_order ON refunds (order_id);

CREATE TABLE IF NOT EXISTS tickets (
  id text PRIMARY KEY,
  session_id text NOT NULL,
  customer_id text REFERENCES customers (id),
  reason text NOT NULL,
  summary text NOT NULL,
  priority text NOT NULL CHECK (priority IN ('low', 'normal', 'high')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  id text PRIMARY KEY,
  state jsonb NOT NULL,
  history jsonb NOT NULL DEFAULT '[]'::jsonb,
  transcript jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- shortcut: exact (sequential) vector search; add an HNSW index past a few thousand chunks.
CREATE TABLE IF NOT EXISTS chunks (
  id text PRIMARY KEY,
  doc_id text NOT NULL,
  doc_title text NOT NULL,
  section text NOT NULL,
  doc_type text NOT NULL CHECK (doc_type IN ('policy', 'troubleshooting')),
  tiers text[] NOT NULL,
  content text NOT NULL,
  content_hash text NOT NULL,
  embedding vector(384) NOT NULL
);
CREATE INDEX IF NOT EXISTS chunks_doc_id ON chunks (doc_id);
