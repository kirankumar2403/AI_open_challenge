-- Idempotent schema; applied on boot under an advisory lock.

CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  lat           double precision,   -- home (customer) or kitchen (restaurant) location
  lng           double precision,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- load = pending offers + accepted, undelivered orders.
-- Capacity is reserved when an offer is made, so an accept can never overflow a rider.
CREATE TABLE IF NOT EXISTS riders (
  id       uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  capacity int NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  load     int NOT NULL DEFAULT 0,
  CONSTRAINT rider_load_within_capacity CHECK (load >= 0 AND load <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id       uuid NOT NULL REFERENCES users(id),
  restaurant_id     uuid NOT NULL REFERENCES users(id),
  rider_id          uuid REFERENCES riders(id),
  status            text NOT NULL DEFAULT 'PLACED'
                    CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  items             jsonb NOT NULL DEFAULT '[]',
  subtotal          numeric(12,2) NOT NULL,
  delivery_fee      numeric(12,2) NOT NULL,
  surge_multiplier  numeric(4,2) NOT NULL DEFAULT 1,
  total             numeric(12,2) NOT NULL,
  payment_method    text NOT NULL DEFAULT 'ONLINE',
  pickup_lat        double precision NOT NULL,
  pickup_lng        double precision NOT NULL,
  dropoff_lat       double precision NOT NULL,
  dropoff_lng       double precision NOT NULL,
  idempotency_key   text NOT NULL,
  request_hash      text NOT NULL,
  paid_at           timestamptz,
  accepted_at       timestamptz,
  ready_at          timestamptz,
  assigned_at       timestamptz,
  picked_up_at      timestamptz,
  delivered_at      timestamptz,
  cancelled_at      timestamptz,
  cancel_reason     text,
  dispatch_attempts int NOT NULL DEFAULT 0,
  next_dispatch_at  timestamptz,
  batched           boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT orders_payment_method_check CHECK (payment_method IN ('ONLINE','COD','MANUAL')),
  CONSTRAINT one_order_per_idempotency_key UNIQUE (customer_id, idempotency_key),
  CONSTRAINT rider_only_after_ready CHECK (rider_id IS NULL OR status IN ('READY','PICKED_UP','DELIVERED','CANCELLED'))
);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_method text NOT NULL DEFAULT 'ONLINE';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_payment_method_check') THEN
    ALTER TABLE orders ADD CONSTRAINT orders_payment_method_check CHECK (payment_method IN ('ONLINE','COD','MANUAL'));
  END IF;
END
$$;
CREATE INDEX IF NOT EXISTS orders_awaiting_rider ON orders (next_dispatch_at) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX IF NOT EXISTS orders_by_rider ON orders (rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE INDEX IF NOT EXISTS orders_by_customer ON orders (customer_id, created_at DESC);

CREATE TABLE IF NOT EXISTS offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES orders(id),
  rider_id     uuid NOT NULL REFERENCES riders(id),
  status       text NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','REJECTED','CANCELLED')),
  distance_m   int,
  batched      boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);
-- The core double-assignment guard: an order can have at most ONE live (pending or accepted)
-- offer at any moment, enforced by Postgres no matter how many dispatchers race.
CREATE UNIQUE INDEX IF NOT EXISTS one_live_offer_per_order ON offers (order_id) WHERE status IN ('PENDING','ACCEPTED');
CREATE INDEX IF NOT EXISTS offers_pending_by_rider ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_pending_by_expiry ON offers (expires_at) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_by_order ON offers (order_id);

CREATE TABLE IF NOT EXISTS order_events (
  id       bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  type     text NOT NULL,
  data     jsonb NOT NULL DEFAULT '{}',
  at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_by_order ON order_events (order_id, id);

-- Primary key on the provider's event id = exactly-once processing of webhooks.
CREATE TABLE IF NOT EXISTS payment_events (
  id          text PRIMARY KEY,
  order_id    uuid,
  type        text NOT NULL,
  amount      numeric(12,2),
  outcome     text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
