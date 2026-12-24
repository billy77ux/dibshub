-- Token amounts are in base units (USDC has 6 decimals). Times ending in _time or _at that are BIGINT are unix seconds
-- from block timestamps.

-- ---------------------------------------------------------------- chain index
-- chain_events is the source of truth. operators, offers, withdrawals and the contract settings in chain_state are
-- derived from it and can be rebuilt at any time.

CREATE TABLE chain_state (
  id            INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  hub_address   TEXT NOT NULL,
  synced_block  BIGINT NOT NULL,
  synced_time   BIGINT NOT NULL DEFAULT 0,
  owner         TEXT,
  reporter      TEXT,
  deposit_bps   INT
);

CREATE TABLE chain_events (
  block_number  BIGINT NOT NULL,
  log_index     INT NOT NULL,
  block_hash    TEXT NOT NULL,
  block_time    BIGINT NOT NULL,
  tx_hash       TEXT NOT NULL,
  name          TEXT NOT NULL,
  offer_id      NUMERIC(78, 0),
  args          JSONB NOT NULL,
  PRIMARY KEY (block_number, log_index)
);
CREATE INDEX chain_events_offer ON chain_events (offer_id, block_number, log_index);

CREATE TABLE operators (
  address       TEXT PRIMARY KEY,
  approved      BOOLEAN NOT NULL
);

CREATE TABLE offers (
  offer_id        NUMERIC(78, 0) PRIMARY KEY,
  operator        TEXT NOT NULL,
  gpu_id          TEXT NOT NULL,
  rental_price    NUMERIC(78, 0) NOT NULL,
  reservation_fee NUMERIC(78, 0) NOT NULL,
  deposit         NUMERIC(78, 0) NOT NULL,
  deposit_bps     INT NOT NULL,
  start_time      BIGINT NOT NULL,
  end_time        BIGINT NOT NULL,
  state           TEXT NOT NULL CHECK (state IN ('Open', 'Reserved', 'Redeemed', 'Active', 'Settled', 'Cancelled')),
  outcome         TEXT CHECK (outcome IN ('NotRedeemed', 'NotDelivered', 'FailedMidJob', 'Completed')),
  buyer           TEXT,
  delivered_at    BIGINT,
  failed_at       BIGINT,
  payout          JSONB
);
CREATE INDEX offers_operator_gpu ON offers (operator, gpu_id);
CREATE INDEX offers_buyer ON offers (buyer);
CREATE INDEX offers_state_start ON offers (state, start_time);

-- Payouts the token refused to deliver, claimable with withdraw().
CREATE TABLE withdrawals (
  address       TEXT PRIMARY KEY,
  amount        NUMERIC(78, 0) NOT NULL
);

-- ---------------------------------------------------------------- marketplace data

CREATE TABLE operator_applications (
  address       TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  contact       TEXT NOT NULL,
  details       TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'rejected')),
  reject_reason TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE gpus (
  gpu_id        TEXT PRIMARY KEY,
  operator      TEXT NOT NULL,
  hardware_id   TEXT NOT NULL,
  model         TEXT NOT NULL,
  memory_gb     INT NOT NULL,
  region        TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (operator, hardware_id)
);

-- ---------------------------------------------------------------- access

CREATE TABLE auth_challenges (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  address       TEXT NOT NULL,
  message       TEXT NOT NULL,
  expires_at    TIMESTAMPTZ NOT NULL
);

CREATE TABLE sessions (
  token_hash    TEXT PRIMARY KEY,
  address       TEXT NOT NULL,
  expires_at    TIMESTAMPTZ NOT NULL
);

CREATE TABLE api_keys (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash    TEXT NOT NULL UNIQUE,
  hint          TEXT NOT NULL,
  address       TEXT NOT NULL,
  name          TEXT NOT NULL,
  scopes        TEXT[] NOT NULL,
  spend_cap     NUMERIC(78, 0) NOT NULL DEFAULT 0 CHECK (spend_cap >= 0),
  expires_at    TIMESTAMPTZ NOT NULL,
  revoked_at    TIMESTAMPTZ,
  last_used_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX api_keys_address ON api_keys (address);

-- One row per payment transaction handed to an API key. Whether it counts against the cap is worked out from the
-- chain in the spend_status view, so it stays right after a chain reorganisation.
CREATE TABLE spends (
  offer_id      NUMERIC(78, 0) NOT NULL,
  address       TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('reserve', 'redeem')),
  api_key_id    UUID NOT NULL REFERENCES api_keys (id),
  amount        NUMERIC(78, 0) NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (offer_id, address, kind)
);
CREATE INDEX spends_key ON spends (api_key_id);

CREATE TABLE idempotency_keys (
  principal     TEXT NOT NULL,
  key           TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  status        INT,
  response      JSONB,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (principal, key)
);

-- ---------------------------------------------------------------- reporter wallet queue

CREATE TABLE reporter_jobs (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  offer_id      NUMERIC(78, 0) NOT NULL,
  action        TEXT NOT NULL CHECK (action IN ('confirmDelivery', 'reportFailure', 'settleCompleted')),
  failed_at     BIGINT,
  status        TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'confirmed', 'failed')),
  attempts      INT NOT NULL DEFAULT 0,
  nonce         INT,
  gas           NUMERIC(78, 0),
  max_fee       NUMERIC(78, 0),
  priority_fee  NUMERIC(78, 0),
  tx_hashes     TEXT[] NOT NULL DEFAULT '{}',
  sent_at       TIMESTAMPTZ,
  error         TEXT,
  requested_by  TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((action = 'reportFailure') = (failed_at IS NOT NULL))
);
-- An offer gets one delivery confirmation and one settlement, unless an earlier attempt failed.
CREATE UNIQUE INDEX reporter_jobs_once ON reporter_jobs (offer_id, (action = 'confirmDelivery')) WHERE status <> 'failed';

-- ---------------------------------------------------------------- views

-- An offer is reservable through the marketplace when it is open, has not started, its GPU is registered to its
-- operator, and no other live offer from that operator uses the same GPU at an overlapping time.
CREATE VIEW offer_listing AS
SELECT o.*,
       g.model, g.memory_gb, g.region,
       COALESCE(p.approved, false) AS operator_approved,
       g.gpu_id IS NOT NULL AS gpu_registered,
       x.double_booked,
       (o.state = 'Open' AND o.start_time > c.synced_time AND g.gpu_id IS NOT NULL AND NOT x.double_booked) AS reservable
FROM offers o
CROSS JOIN chain_state c
LEFT JOIN gpus g ON g.gpu_id = o.gpu_id AND g.operator = o.operator
LEFT JOIN operators p ON p.address = o.operator
CROSS JOIN LATERAL (
  SELECT EXISTS (
    SELECT 1 FROM offers e
    WHERE e.operator = o.operator AND e.gpu_id = o.gpu_id AND e.offer_id <> o.offer_id
      AND e.start_time < o.end_time AND o.start_time < e.end_time
      AND (e.state IN ('Reserved', 'Redeemed', 'Active')
           OR (e.state = 'Open' AND e.offer_id < o.offer_id AND e.start_time > c.synced_time))
  ) AS double_booked
) x;

-- held:     the transaction could still be executed on chain
-- spent:    it was executed
-- released: the contract can no longer accept it
CREATE VIEW spend_status AS
SELECT s.*,
       CASE
         WHEN o.offer_id IS NULL THEN 'held'
         WHEN s.kind = 'reserve' THEN
           CASE WHEN o.buyer = s.address THEN 'spent'
                WHEN o.buyer IS NOT NULL OR o.state = 'Cancelled' OR c.synced_time >= o.start_time THEN 'released'
                ELSE 'held' END
         WHEN o.state IN ('Redeemed', 'Active') OR (o.state = 'Settled' AND o.outcome <> 'NotRedeemed') THEN 'spent'
         WHEN o.state = 'Settled' OR c.synced_time >= o.start_time THEN 'released'
         ELSE 'held'
       END AS status
FROM spends s
CROSS JOIN chain_state c
LEFT JOIN offers o ON o.offer_id = s.offer_id;
