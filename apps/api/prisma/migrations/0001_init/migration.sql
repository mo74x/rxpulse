CREATE TABLE raw_events (
  id            BIGSERIAL PRIMARY KEY,
  source        TEXT NOT NULL DEFAULT 'bask',
  event_id      TEXT NOT NULL,
  event_type    TEXT NOT NULL,
  order_id      TEXT NOT NULL,
  occurred_at   TIMESTAMPTZ(6) NOT NULL,
  received_at   TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  payload       JSONB NOT NULL,
  status        TEXT NOT NULL DEFAULT 'received'
                CHECK (status IN ('received', 'processing', 'processed', 'failed', 'dead', 'ignored')),
  attempts      INT NOT NULL DEFAULT 0,
  last_error    TEXT,
  processed_at  TIMESTAMPTZ(6),
  CONSTRAINT uq_raw_events_source_event UNIQUE (source, event_id)
);

CREATE INDEX idx_raw_events_status_received ON raw_events (status, received_at DESC);
CREATE INDEX idx_raw_events_pending_sweeper ON raw_events (received_at) WHERE status = 'received';

CREATE TABLE pharmacies (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  active     BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);

CREATE TABLE patient_pii (
  patient_ref   TEXT PRIMARY KEY,
  email_enc     TEXT,
  phone_enc     TEXT,
  full_name_enc TEXT,
  key_version   SMALLINT NOT NULL DEFAULT 1,
  updated_at    TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);

CREATE TABLE orders (
  id              TEXT PRIMARY KEY,
  patient_ref     TEXT NOT NULL REFERENCES patient_pii(patient_ref),
  pharmacy_id     TEXT REFERENCES pharmacies(id),
  ship_state      CHAR(2),
  current_stage   TEXT NOT NULL,
  current_rank    SMALLINT NOT NULL,
  terminal_status TEXT CHECK (terminal_status IN ('CANCELLED', 'RX_DENIED')),
  terminal_at     TIMESTAMPTZ(6),
  last_stage_at   TIMESTAMPTZ(6) NOT NULL,
  created_at      TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);

CREATE INDEX idx_orders_inflight_sla
  ON orders (current_stage, last_stage_at)
  WHERE terminal_status IS NULL AND current_stage <> 'DELIVERED';
CREATE INDEX idx_orders_pharmacy_stage ON orders (pharmacy_id, current_stage);
CREATE INDEX idx_orders_ship_state_created ON orders (ship_state, created_at DESC);

CREATE TABLE order_stage_events (
  order_id     TEXT NOT NULL REFERENCES orders(id),
  stage        TEXT NOT NULL,
  stage_rank   SMALLINT NOT NULL,
  occurred_at  TIMESTAMPTZ(6) NOT NULL,
  raw_event_id BIGINT NOT NULL REFERENCES raw_events(id),
  recorded_at  TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, stage)
);

CREATE INDEX idx_stage_events_stage_occurred ON order_stage_events (stage, occurred_at);

CREATE TABLE sla_policies (
  id             SERIAL PRIMARY KEY,
  from_stage     TEXT NOT NULL,
  to_stage       TEXT NOT NULL,
  pharmacy_id    TEXT REFERENCES pharmacies(id),
  target_seconds INT NOT NULL CHECK (target_seconds > 0),
  updated_at     TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT uq_sla_policy UNIQUE NULLS NOT DISTINCT (from_stage, to_stage, pharmacy_id)
);

CREATE TABLE sla_breaches (
  id             BIGSERIAL PRIMARY KEY,
  order_id       TEXT NOT NULL REFERENCES orders(id),
  from_stage     TEXT NOT NULL,
  to_stage       TEXT NOT NULL,
  pharmacy_id    TEXT REFERENCES pharmacies(id),
  target_seconds INT NOT NULL,
  actual_seconds INT,
  derived        BOOLEAN NOT NULL DEFAULT false,
  detected_at    TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  resolved_at    TIMESTAMPTZ(6),
  CONSTRAINT uq_sla_breach UNIQUE (order_id, from_stage, to_stage)
);

CREATE INDEX idx_sla_breaches_unresolved ON sla_breaches (detected_at DESC) WHERE resolved_at IS NULL;
CREATE INDEX idx_sla_breaches_pharmacy_detected ON sla_breaches (pharmacy_id, detected_at DESC);

CREATE TABLE side_effect_log (
  order_id   TEXT NOT NULL REFERENCES orders(id),
  stage      TEXT NOT NULL,
  channel    TEXT NOT NULL CHECK (channel IN ('email', 'sms', 'crm')),
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
  attempts   INT NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, stage, channel)
);

CREATE INDEX idx_side_effect_pending ON side_effect_log (created_at) WHERE status = 'pending';

CREATE TABLE audit_log (
  id        BIGSERIAL PRIMARY KEY,
  at        TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  actor     TEXT NOT NULL,
  action    TEXT NOT NULL,
  resource  TEXT NOT NULL,
  metadata  JSONB NOT NULL DEFAULT '{}'::jsonb,
  prev_hash TEXT NOT NULL,
  hash      TEXT NOT NULL
);

CREATE INDEX idx_audit_log_resource ON audit_log (resource, at DESC);

-- Enforce least privilege on PHI erasure and append-only audit log
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_log FROM pipeline_app;
GRANT DELETE ON TABLE patient_pii TO pipeline_app;