# Telehealth Order Pipeline (`rxpulse`)

An event-driven telehealth order lifecycle pipeline, SLA monitor, and health-aware pharmacy routing service modeled on a telehealth commerce lifecycle (`intake → prescription → pharmacy → shipment → delivery`). Built with **synthetic data only** using NestJS, TypeScript, PostgreSQL 16 (Prisma 7 + `@prisma/adapter-pg`), Redis 7 (BullMQ), Prometheus, Grafana, Testcontainers, and k6.

```text
┌────────────┐  signed webhooks   ┌──────────────────┐
│ Simulator  │ ─────────────────▶ │ Webhook Ingress  │  verify secret/HMAC, encrypt PHI,
│ / k6       │  POST /webhooks/   │ (NestJS API)     │  dedupe raw_events, enqueue, ack 200
└────────────┘  {bask|carrier}    └────────┬─────────┘
                                           │ enqueue (jobId = source_eventId)
                                           ▼
                                  ┌──────────────────┐
                                  │ Redis / BullMQ   │  queues: order-events,
                                  └────────┬─────────┘  notifications, sla-scanner
                                           │
                                           ▼
                                  ┌──────────────────┐        ┌──────────────────┐
                                  │ Event Workers    │ ─────▶ │ PostgreSQL 16    │
                                  │ (advisory lock + │        │ orders, stages,  │
                                  │  state machine)  │        │ SLA, routing,    │
                                  └───────┬──────────┘        │ audit_log        │
                                          │                   └──────────────────┘
                                          ├──▶ RoutingService (auto-assign on PRESCRIBED)
                                          └──▶ Side-Effect Workers (Email / SMS / CRM + circuit breaker)
```

---

## Quick Start

### Option A: Full Stack via Docker Compose

```bash
# 1. Start PostgreSQL 16, Redis 7, run Prisma migrations + seed, API, Worker, Prometheus, and Grafana
docker compose up -d --build

# 2. Check API readiness
curl http://localhost:3000/ready

# 3. Generate synthetic lifecycle traffic (duplicates, out-of-order, drops, terminal events)
pnpm install
pnpm simulate -- --total-orders 50 --orders-per-second 10 --speed 1000
```

- **Swagger UI:** http://localhost:3000/docs
- **Prometheus:** http://localhost:9090
- **Grafana:** http://localhost:3001 (`admin` / `admin`, auto-provisioned `pipeline-overview` dashboard)

### Option B: Local Development (Node.js 22+ & pnpm 11+)

```bash
pnpm install
cp .env.example .env

# Start backing infrastructure only
docker compose up -d postgres redis prometheus grafana

# Build contracts, generate Prisma 7 client, migrate, and seed
pnpm --filter @pipeline/contracts build
pnpm db:generate
pnpm db:migrate
pnpm db:seed

# Build & run API + workers in-process (APP_ROLE=all)
pnpm build
pnpm dev
```

---

## Problems Solved

| Problem | How This Pipeline Handles It |
|---|---|
| **Duplicate webhooks & retries** | `UNIQUE (source, event_id)` on `raw_events`, deterministic BullMQ `jobId`, `PRIMARY KEY (order_id, stage)` on `order_stage_events`, and `PRIMARY KEY (order_id, stage, channel)` on `side_effect_log`. |
| **Out-of-order delivery** | Stage timestamps are stored as immutable facts; `orders.current_stage` is derived as the highest-ranked recorded stage so late events never regress status or corrupt stage durations. |
| **Worker crashes & Redis blips** | Per-order `pg_advisory_xact_lock` keeps transactions isolated; `IngressSweeperService` and `OutboxSweeperService` sweep un-enqueued `raw_events` and `side_effect_log` rows. |
| **Silent bottlenecks & stuck orders** | Completion-time + repeatable in-flight SLA breach detection (`sla_breaches`), `percentile_cont` stage analytics, and Prometheus/Grafana dashboards. |
| **Unreliable pharmacies** | Health-aware routing engine between `PRESCRIBED` and `SENT_TO_PHARMACY` with state/SKU/capability rules, SLA breach-rate deprioritization, and automatic failover. |

---

## Key Design Decisions

Detailed architecture and one-page Architecture Decision Records (ADRs) live in [`docs/`](docs/):

- [System Architecture & Scaling Limits](docs/architecture.md)
- [ADR 0001: At-Least-Once Delivery + Database Idempotency vs. Distributed Exactly-Once](docs/decisions/0001-at-least-once-and-idempotency.md)
- [ADR 0002: Stage Timestamps as Immutable Facts and Derived Order Status](docs/decisions/0002-stage-timestamps-as-facts.md)
- [ADR 0003: Per-Order PostgreSQL Advisory Locks for Worker Concurrency](docs/decisions/0003-per-order-advisory-locks.md)
- [ADR 0004: Store-Then-Enqueue with Sweeper Recovery vs. Enqueue-Then-Store and CDC Outbox](docs/decisions/0004-store-then-enqueue-and-sweepers.md)
- [ADR 0005: Raw Event Retention, Field-Level PHI Encryption, and Erasure Trade-Offs](docs/decisions/0005-raw-event-retention-and-phi.md)

---

## Event Contract & Status Derivation

Inbound webhooks (`POST /webhooks/:source`, where `source` is `bask` or `carrier`) validate against [`WebhookEnvelopeSchema`](packages/contracts/src/webhook-envelope.schema.ts):

- **Authentication:** `bask` supports `shared_secret` (`x-bask-secret`) or `hmac_sha256` (`x-webhook-signature: t=<unix>,v1=<hex>`); `carrier` enforces `hmac_sha256`. Both support rotated comma-separated secrets and `crypto.timingSafeEqual` with a configurable timestamp replay window (`WEBHOOK_TIMESTAMP_TOLERANCE_SEC=300`).
- **Lifecycle stages (`ORDER_STAGES`):**

| Rank | Stage | Webhook Mapping (`source`, `event`, `data.status`) |
|---:|---|---|
| 1 | `ORDERED` | `bask` / `order.created` |
| 2 | `REVIEWED` | `bask` / `order.updated` (`intake_reviewed`) |
| 3 | `PRESCRIBED` | `bask` / `prescription.created` |
| 4 | `SENT_TO_PHARMACY` | `bask` / `order.updated` (`sent_to_pharmacy`) |
| 5 | `FULFILLED` | `bask` / `order.updated` (`fulfilled`) |
| 6 | `SHIPPED` | `bask` / `order.shipped` |
| 7 | `DELIVERED` | `carrier` / `shipment.delivered` |
| Terminal | `CANCELLED` / `RX_DENIED` | `bask` / `order.updated` (`cancelled`, `refunded`, `rx_denied`) |

- **Status derivation rule:** `current_stage` is always the highest `stage_rank` present in `order_stage_events` (unless terminal). Terminal orders record subsequent non-terminal events as `ignored` and are excluded from in-flight SLA scans.

---

## Reliability Guarantees & Honest Limits

- **Zero lost accepted events:** `raw_events` is committed in PostgreSQL before returning `200`; failed Redis enqueues return `500` for upstream retry and are also caught by `IngressSweeperService`.
- **Idempotent side effects:** Email, SMS, and CRM dispatches check `side_effect_log` and use per-adapter circuit breakers + a global BullMQ rate limiter (`50/sec`).
- **Honest limits:**
  - If a worker crashes *after* an external HTTP notification succeeds and *before* `UPDATE side_effect_log SET status = 'sent'`, the retry can send once more (at-least-once external boundary).
  - Redis uses AOF (`appendfsync everysec`) — up to ~1s of queued BullMQ state could be lost on sudden power loss, in which case `IngressSweeperService` (30s) and `OutboxSweeperService` (15s) recover pending database work automatically.

---

## SLA Monitor & Pharmacy Routing

- **SLA segments & default seeded targets:**
  `ORDERED → REVIEWED` (4h), `REVIEWED → PRESCRIBED` (12h), `PRESCRIBED → SENT_TO_PHARMACY` (2h), `SENT_TO_PHARMACY → FULFILLED` (24h, overridden to 12h for `ph_northline`), `FULFILLED → SHIPPED` (48h), `SHIPPED → DELIVERED` (7d).
- **Completion + in-flight detection:** Evaluated synchronously on every stage commit (including skipped-stage **derived** segments) and scanned periodically by `SlaScannerProcessor`.
- **Pharmacy routing engine:** Automatically triggers when `PRESCRIBED` lands without an assigned pharmacy (`OrderEventsProcessor` → `RoutingService`), matching `ship_state`, SKU patterns, and pharmacy capabilities (`compounding`, `cold_chain`, `specialty`), deprioritizing pharmacies whose breach rate over `ROUTING_HEALTH_WINDOW_HOURS` exceeds `ROUTING_BREACH_THRESHOLD_PCT`, failing over across up to `ROUTING_MAX_ATTEMPTS`, and persisting every outcome in `routing_decisions`.

---

## API Reference

Internal routes require `x-api-key` (`dev_read_key` or `dev_admin_key` in `.env.example`).

| Method | Route | Required Scope | Purpose |
|---|---|---|---|
| `POST` | `/webhooks/:source` | Webhook auth (`bask` / `carrier`) | Ingest signed webhook event |
| `GET` | `/orders` | `read:orders` | Filterable order list (`stage`, `pharmacy`, `state`, `stuck`, `limit`, `cursor`) |
| `GET` | `/orders/stuck` | `read:orders` | In-flight orders currently past their next-stage SLA |
| `GET` | `/orders/:id` | `read:orders` | Order detail with stage timeline, breaches, side effects (PHI masked; audited) |
| `GET` | `/orders/:id/routing` | `read:orders` | Pharmacy routing decision trail for an order |
| `POST` | `/orders/:id/route` | `admin:sla` | Trigger health-aware pharmacy routing manually |
| `GET` | `/metrics/stages` | `read:metrics` | Stage-to-stage `p50` / `p90` / `p95` latency percentiles |
| `GET` | `/metrics/pharmacies` | `read:metrics` | Per-pharmacy order volume, average fulfillment time, and breach rate |
| `GET` | `/metrics/orders-by-state` | `read:metrics` | Order volume grouped by shipping state |
| `GET` | `/sla/breaches` | `read:metrics` | List SLA breaches (`resolved`, `pharmacy`, `limit`) |
| `GET` | `/sla/policies` | `read:metrics` | List default and pharmacy-specific SLA policies |
| `PUT` | `/sla/policies` | `admin:sla` | Create or update an SLA policy target |
| `POST` | `/sla/scan` | `admin:sla` | Trigger an immediate in-flight SLA scan |
| `GET` | `/admin/events` | `admin:replay` | Inspect raw events by status (payload omitted) |
| `POST` | `/admin/events/:id/replay` | `admin:replay` | Replay a single raw event by ID |
| `POST` | `/admin/events/replay-dead` | `admin:replay` | Bulk replay dead-letter events |
| `GET` | `/admin/audit` | `admin:audit` | List recent hash-chained audit entries |
| `GET` | `/admin/audit/verify` | `admin:audit` | Walk `audit_log` SHA-256 chain and detect tampering |
| `DELETE` | `/admin/patients/:patientRef/pii` | `admin:audit` | Scrub encrypted PHI for a patient reference |
| `GET` | `/health`, `/ready`, `/metrics` | Public | Liveness probe, PostgreSQL+Redis readiness probe, Prometheus metrics |

---

## PHI-Aware Design

> **Disclaimer:** All data in this repository is 100% synthetic (`.test` domains, `555-01xx` phone numbers). This project demonstrates **HIPAA-aware engineering patterns** and is **not** a claim of HIPAA compliance or certification.

- **Field-level encryption (AES-256-GCM):** `PhiCryptoService` encrypts patient `email`, `phone`, and `full_name` with versioned keys (`PHI_ACTIVE_KEY_VERSION`, `PHI_ENCRYPTION_KEYS_JSON`) before persistence in `raw_events` and `patient_pii`.
- **Pseudonymous references:** `orders` and `side_effect_log` reference only opaque `patient_ref` IDs.
- **Log hygiene:** `RedactingLoggerService` strips structured PHI/header paths via Pino and scrubs inline emails/US phone numbers (verified by [`redacting-logger.spec.ts`](apps/api/test/unit/redacting-logger.spec.ts)).
- **Tamper-evident audit log:** `audit_log` is SHA-256 hash-chained (`AuditService`) and protected by PostgreSQL role permissions (`REVOKE UPDATE, DELETE, TRUNCATE` from `pipeline_app`).
- **Least-privilege DB roles:** `pipeline_migrator` owns migrations; `pipeline_app` runs the application and has `DELETE` on `patient_pii` for erasure (`DELETE /admin/patients/:patientRef/pii`).

---

## Testing, Load & Chaos Verification

### Automated Tests & Lint

```bash
pnpm lint       # Type-check @pipeline/contracts, @pipeline/api, @pipeline/simulator
pnpm test:unit  # Jest unit + fast-check property-based tests (8 suites)
pnpm test:int   # Testcontainers (Postgres 16 + Redis 7) integration suites (requires Docker)
```

### Load & Chaos Scenarios (`load/`)

Run against a running Docker Compose stack (`docker compose up -d --build`):

```bash
k6 run load/sustained.js         # Sustained ingest throughput & latency
k6 run load/spike.js             # Burst spike & queue drain
k6 run load/duplicate-storm.js   # Heavy duplicate storm -> 0 duplicate side effects

# Chaos test: kill worker mid-run, restart, then reconcile DB counts & lag
docker kill -s SIGKILL pipeline-worker && sleep 5 && docker start pipeline-worker
bash load/chaos-verify.sh
```

#### Measured Results (Pending Local Run)

> Run the k6 scenarios and `load/chaos-verify.sh` on your target machine and record observed hardware + metrics below (no synthetic/target numbers are pre-filled).

| Scenario | Hardware | Sustained / Peak RPS | Ingest p95 | E2E Lag p95 | Events Lost | Duplicate Side Effects |
|---|---|---:|---:|---:|---:|---:|
| Sustained ingest (`load/sustained.js`) | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| Spike burst (`load/spike.js`) | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| Duplicate storm (`load/duplicate-storm.js`) | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| Worker kill (`load/chaos-verify.sh`) | _TBD_ | _N/A_ | _N/A_ | _TBD_ | _TBD_ | _TBD_ |

---

## Runbook Summary

Operational procedures for dead-letter triage/replay, worker crash reconciliation, stuck-order investigation, audit chain verification, and secret/key rotation are documented in [`docs/runbook.md`](docs/runbook.md).

---

## What I'd Do Next

- **Monthly partitioning & retention job:** Range-partition `raw_events` and `audit_log` by month and schedule an automated retention/purge job for aged encrypted payloads.
- **Materialized SLA rollups:** Pre-aggregate hourly/daily stage percentiles and pharmacy breach rates so analytics queries remain O(1) at 10×+ order volume.
- **CDC / Debezium outbox:** Replace sweeper polling with logical replication over `side_effect_log` for sub-second outbox recovery under heavy load.
- **Multi-tenant isolation:** Add `tenant_id` scoping across tables, per-tenant webhook secrets, per-tenant SLA policies, and fair queue scheduling.
- **Real provider integrations:** Swap mock adapters (`EmailAdapter`, `SmsAdapter`, `CrmAdapter`, `PharmacyAdapter`) behind existing interfaces for production vendor SDKs.
