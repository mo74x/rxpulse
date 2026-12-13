-- 1. Track pharmacy capabilities (e.g., compounding, cold_chain) and order SKUs
ALTER TABLE pharmacies
  ADD COLUMN capabilities TEXT[] NOT NULL DEFAULT '{}';

ALTER TABLE orders
  ADD COLUMN skus TEXT[] NOT NULL DEFAULT '{}';

-- 2. Ordered routing rules (lower priority number = evaluated first)
CREATE TABLE routing_rules (
  id                  SERIAL PRIMARY KEY,
  name                TEXT NOT NULL,
  priority            INT NOT NULL,
  ship_state          CHAR(2),          -- NULL = any state
  sku_pattern         TEXT,             -- NULL = any SKU
  required_capability TEXT,             -- NULL = no special capability required
  pharmacy_id         TEXT NOT NULL REFERENCES pharmacies(id),
  active              BOOLEAN NOT NULL DEFAULT true,
  created_at          TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);

CREATE INDEX idx_routing_rules_active_priority
  ON routing_rules (priority ASC, id ASC)
  WHERE active = true;

-- 3. Immutable routing decision trail (explains assignments, deprioritizations, and failovers)
CREATE TABLE routing_decisions (
  id              BIGSERIAL PRIMARY KEY,
  order_id        TEXT NOT NULL REFERENCES orders(id),
  rule_id         INT REFERENCES routing_rules(id),
  pharmacy_id     TEXT NOT NULL REFERENCES pharmacies(id),
  attempt         SMALLINT NOT NULL,
  outcome         TEXT NOT NULL
                  CHECK (outcome IN ('assigned', 'rejected', 'timeout', 'deprioritized')),
  reason          TEXT NOT NULL,
  breach_rate_pct DOUBLE PRECISION,
  at              TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);

CREATE INDEX idx_routing_decisions_order ON routing_decisions (order_id, id ASC);