# Telehealth Order Pipeline (`rxpulse`)

An event-driven telehealth order lifecycle pipeline, SLA monitor, and health-aware pharmacy routing service modeled on a telehealth commerce lifecycle (`intake → prescription → pharmacy → shipment → delivery`). Built with **synthetic data only** using NestJS, TypeScript, PostgreSQL 16 (Prisma 7 + `@prisma/adapter-pg`), Redis 7 (BullMQ), Prometheus, Grafana, Testcontainers, and k6.

```text
┌───────────────────┐  signed webhooks   ┌──────────────────────────────────┐
│ Simulator / k6    │ ─────────────────▶ │ Webhook Ingress & Query API      │
│ packages/simulator│  POST /webhooks/   │ (NestJS, APP_ROLE=api|all)       │
│ load/*.js         │  {bask|carrier}    │ - verify secret / HMAC-SHA256    │
└───────────────────┘                    │ - encrypt PHI (AES-256-GCM)      │
                                         │ - dedupe raw_events, audit, ack  │
                                         └───────────┬──────────────┬───────┘
                                                     │              │
                           enqueue (jobId=src_evtId) │              │ SQL / TX
                                                     ▼              ▼
                                         ┌────────────────┐  ┌──────────────────┐
                                         │ Redis / BullMQ │  │ PostgreSQL 16    │
                                         │ - order-events │  │ orders, stages,  │
                                         │ - notifications│  │ patient_pii,     │
                                         │ - sla-scanner  │  │ SLA, routing,    │
                                         └───────┬────────┘  │ outbox, audit    │
                                                 │           └──────────────────┘
                                                 ▼
                                         ┌──────────────────────────────────┐
                                         │ Event & Outbox Workers           │
                                         │ (NestJS, APP_ROLE=worker|all)    │
                                         │ - pg_advisory_xact_lock + state  │
                                         │ - RoutingService (on PRESCRIBED) │
                                         │ - Email/SMS/CRM + circuit breaker│
                                         │ - SlaScanner + Ingress/Outbox    │
                                         │   sweepers                       │
                                         └──────────────────────────────────┘
```

---

## Table of Contents

- [Tech Stack & Runtime Modes](#tech-stack--runtime-modes)
- [Repository Layout](#repository-layout)
- [Quick Start](#quick-start)
- [Problems Solved](#problems-solved)
- [Architecture & Key Design Decisions](#architecture--key-design-decisions)
- [Event Contract, Status Derivation & Side Effects](#event-contract-status-derivation--side-effects)
- [Data Model](#data-model)
- [SLA Monitor & Health-Aware Pharmacy Routing](#sla-monitor--health-aware-pharmacy-routing)
- [API Reference](#api-reference)
- [PHI-Aware Design & Security](#phi-aware-design--security)
- [Observability (Prometheus & Grafana)](#observability-prometheus--grafana)
- [Synthetic Traffic Simulator](#synthetic-traffic-simulator)
- [Configuration & Environment Variables](#configuration--environment-variables)
- [Reliability Guarantees & Honest Limits](#reliability-guarantees--honest-limits)
- [Testing, Load, Chaos & CI](#testing-load-chaos--ci)
- [Operations Runbook](#operations-runbook)

---

## Tech Stack & Runtime Modes

- **Runtime & Language:** Node.js 22+, TypeScript 5.6, pnpm 11 workspaces
- **Framework:** NestJS 10, Express (with `rawBody: true` and `helmet`), Swagger/OpenAPI (`/docs`), Zod config & payload validation, Pino structured logging
- **Database:** PostgreSQL 16, Prisma 7 (`prisma-client` generator + `@prisma/adapter-pg` / `pg`)
- **Queues & Workers:** Redis 7 (AOF `appendfsync everysec`, `noeviction`), BullMQ 5 (`@nestjs/bullmq`)
- **Observability:** `prom-client` (`/metrics`), Prometheus v2.55, Grafana 11.3 (auto-provisioned datasource & dashboard)
- **Testing & Verification:** Jest, `fast-check` property-based tests, Supertest, Testcontainers (Postgres 16 + Redis 7), k6, GitHub Actions CI

### Process Roles (`APP_ROLE`)

The same NestJS codebase (`apps/api`) runs in three modes via `APP_ROLE`:

| Mode | Behavior |
|---|---|
| `all` _(default)_ | Runs HTTP API, BullMQ workers, repeatable SLA scanner, and sweepers in one process (ideal for local dev). |
| `api` | Runs HTTP ingress, query/metrics/admin/routing endpoints, Swagger, and `/metrics` without loading `WorkersModule`. |
| `worker` | Headless worker (`NestFactory.createApplicationContext`) running `OrderEventsProcessor`, `NotificationsProcessor`, `SlaScannerProcessor`, `IngressSweeperService`, and `OutboxSweeperService`. |

---

## Repository Layout

```text
.
├── apps/api/                     # NestJS API & BullMQ workers (@pipeline/api)
│   ├── Dockerfile                # Multi-stage non-root build (migrator + runner targets)
│   ├── prisma/                   # Prisma 7 schema, SQL migrations (0001_init, 0002_pharmacy_routing), seed.ts
│   ├── src/
│   │   ├── adapters/             # Mock Email, SMS, CRM, Pharmacy adapters + CircuitBreaker
│   │   ├── audit/                # SHA-256 hash-chained audit ledger & PHI erasure endpoints
│   │   ├── common/               # PrismaService, PhiCryptoService (AES-256-GCM), RedactingLogger, ApiKeyGuard
│   │   ├── config/               # Zod-validated environment schema & AppConfigService
│   │   ├── events/               # Admin raw_events inspection & single/bulk dead-letter replay
│   │   ├── health/               # /health (liveness) & /ready (Postgres + Redis readiness)
│   │   ├── metrics/              # Stage/pharmacy/state analytics & Prometheus /metrics scrape endpoint
│   │   ├── orders/               # Pure order state machine & cursor-paginated order/stuck queries
│   │   ├── routing/              # Pure routing planner, health-aware RoutingService & routing API
│   │   ├── sla/                  # Completed & in-flight SLA evaluation, repeatable scanner & SLA API
│   │   ├── webhooks/             # WebhookAuthGuard, resolveEventId, WebhookIngestService
│   │   └── workers/              # OrderEventsProcessor, NotificationsProcessor, Ingress & Outbox sweepers
│   └── test/
│       ├── unit/                 # 9 Jest unit + fast-check property-based suites
│       └── integration/          # 2 Testcontainers (Postgres 16 + Redis 7) end-to-end suites
├── packages/
│   ├── contracts/                # Shared Zod schemas, stage ranks & TypeScript types (@pipeline/contracts)
│   └── simulator/                # Synthetic webhook traffic generator CLI (@pipeline/simulator)
├── docker/postgres/              # Role separation SQL init script (pipeline_migrator vs pipeline_app)
├── observability/                # Prometheus scrape config & Grafana auto-provisioned dashboard
├── load/                         # k6 load scripts (sustained, spike, duplicate-storm) & chaos-verify.sh
├── docs/                         # System architecture, 5 ADRs, and operations runbook
├── docker-compose.yml            # Full local stack (Postgres, Redis, migrate, API, Worker, Prometheus, Grafana)
└── .github/workflows/ci.yml      # GitHub Actions CI (lint, build, unit + Testcontainers integration tests)
```

---

## Quick Start

### Option A: Full Stack via Docker Compose

Starts PostgreSQL 16, Redis 7, a one-shot `migrate` container (`prisma migrate deploy && prisma db seed`), split `api` (`APP_ROLE=api`) and `worker` (`APP_ROLE=worker`) containers, Prometheus, and Grafana:

```bash
# 1. Build and start all services
docker compose up -d --build

# 2. Verify API readiness (PostgreSQL + Redis)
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

# Build shared contracts, generate Prisma 7 client, migrate, and seed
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
| **Duplicate webhooks & retries** | `UNIQUE (source, event_id)` on `raw_events`, deterministic BullMQ `jobId` (`${source}_${eventId}`), `PRIMARY KEY (order_id, stage)` on `order_stage_events`, and `PRIMARY KEY (order_id, stage, channel)` on `side_effect_log`. |
| **Out-of-order delivery** | Stage timestamps are stored as immutable facts; `orders.current_stage` is derived as the highest-ranked recorded stage so late events never regress status or corrupt stage durations. |
| **Worker crashes & Redis blips** | Per-order `pg_advisory_xact_lock(hashtext(orderId))` keeps transactions isolated; `IngressSweeperService` (30s age threshold) and `OutboxSweeperService` (15s age threshold) sweep un-enqueued `raw_events` and `side_effect_log` rows. |
| **Silent bottlenecks & stuck orders** | Completion-time + repeatable in-flight SLA breach detection (`sla_breaches`), `percentile_cont` stage analytics, `/orders/stuck`, and Prometheus/Grafana dashboards. |
| **Unreliable pharmacies** | Health-aware routing engine between `PRESCRIBED` and `SENT_TO_PHARMACY` with state/SKU/capability rules, rolling SLA breach-rate deprioritization, automatic failover, and full decision trails (`routing_decisions`). |

---

## Architecture & Key Design Decisions

Detailed architecture notes and one-page Architecture Decision Records (ADRs) live in [`docs/`](docs/):

- [System Architecture & Scaling Limits](docs/architecture.md)
- [ADR 0001: At-Least-Once Delivery + Database Idempotency vs. Distributed Exactly-Once](docs/decisions/0001-at-least-once-and-idempotency.md)
- [ADR 0002: Stage Timestamps as Immutable Facts and Derived Order Status](docs/decisions/0002-stage-timestamps-as-facts.md)
- [ADR 0003: Per-Order PostgreSQL Advisory Locks for Worker Concurrency](docs/decisions/0003-per-order-advisory-locks.md)
- [ADR 0004: Store-Then-Enqueue with Sweeper Recovery vs. Enqueue-Then-Store and CDC Outbox](docs/decisions/0004-store-then-enqueue-and-sweepers.md)
- [ADR 0005: Raw Event Retention, Field-Level PHI Encryption, and Erasure Trade-Offs](docs/decisions/0005-raw-event-retention-and-phi.md)

---

## Event Contract, Status Derivation & Side Effects

Inbound webhooks (`POST /webhooks/:source`, where `source` is `bask` or `carrier`) validate against [`WebhookEnvelopeSchema`](packages/contracts/src/webhook-envelope.schema.ts). Invalid payloads fail fast with `400` without touching PostgreSQL.

### Authentication & Replay Protection

- **`bask`:** Supports `shared_secret` (`x-bask-secret`) or `hmac_sha256` (`x-webhook-signature` / `x-bask-signature: t=<unix>,v1=<hex>` over `${t}.${rawBody}`).
- **`carrier`:** Always enforces `hmac_sha256`.
- Both support rotated comma-separated secrets, `crypto.timingSafeEqual` verification, and a configurable replay tolerance window (`WEBHOOK_TIMESTAMP_TOLERANCE_SEC=300`).

### Event ID Resolution (`resolveEventId`)

Event IDs used for `UNIQUE (source, event_id)` deduplication resolve in precedence order:
1. Transport delivery header (`x-delivery-id` or `x-event-id`).
2. Explicit envelope `id`.
3. Deterministic SHA-256 content fingerprint (`gen_<32 hex chars>`) over `source|event|orderId|status|occurredAtISO`.

### Lifecycle Stages & Notification Fan-Out

| Rank | Stage | Webhook Mapping (`source` / `event` / `data.status`) | Notification Channels (`side_effect_log`) |
|---:|---|---|---|
| 1 | `ORDERED` | `bask` / `order.created` | `email`, `crm` |
| 2 | `REVIEWED` | `bask` / `order.updated` (`intake_reviewed`) | `crm` |
| 3 | `PRESCRIBED` | `bask` / `prescription.created` | `email`, `sms`, `crm` |
| 4 | `SENT_TO_PHARMACY` | `bask` / `order.updated` (`sent_to_pharmacy`) | `crm` |
| 5 | `FULFILLED` | `bask` / `order.updated` (`fulfilled`) | `crm` |
| 6 | `SHIPPED` | `bask` / `order.shipped` | `email`, `sms`, `crm` |
| 7 | `DELIVERED` | `carrier` / `shipment.delivered` | `email`, `sms`, `crm` |
| Terminal | `CANCELLED` / `RX_DENIED` | `bask` / `order.updated` (`cancelled`, `refunded`, `rx_denied`) | _None_ |

### Derivation, Retries & Dead-Letter Handling

- **Status derivation:** `current_stage` is always the highest `stage_rank` present in `order_stage_events` (unless terminal). Terminal orders record subsequent non-terminal stage events as `ignored` and are excluded from in-flight SLA scans.
- **Retries & dead-lettering:** `order-events` jobs retry up to 5 times with exponential backoff (`1000ms` base). Permanent errors (`UnknownEventMappingError`, `UnrecoverableError`, PostgreSQL FK/invalid-text codes `23503` / `22P02`) or exhausted retries transition `raw_events.status` to `dead`, increment `events_dead_total`, and write an `event.dead` entry to `audit_log`.
- **Notification workers:** `notifications` jobs retry up to 5 times with exponential backoff (`2000ms` base), respect a global Redis-backed rate limit (`50/sec`), check `side_effect_log.status !== 'sent'`, and dispatch through `EmailAdapter`, `SmsAdapter`, and `CrmAdapter`—each wrapped in a `CircuitBreaker` (`CLOSED` / `OPEN` / `HALF_OPEN`, `failureThreshold: 5`, `resetTimeoutMs: 15000ms`).

---

## Data Model

Defined in [`apps/api/prisma/schema.prisma`](apps/api/prisma/schema.prisma) and SQL migrations [`0001_init`](apps/api/prisma/migrations/0001_init/migration.sql) & [`0002_pharmacy_routing`](apps/api/prisma/migrations/0002_pharmacy_routing/migration.sql):

| Table | Purpose | Key Constraints / Indexes |
|---|---|---|
| `raw_events` | Immutable inbound webhook log & dedupe barrier (PHI encrypted) | `UNIQUE (source, event_id)`, `(status, received_at DESC)` |
| `patient_pii` | Encrypted patient `email`, `phone`, `full_name` + `key_version` | PK `patient_ref` (pseudonymous identifier) |
| `orders` | Derived order snapshot (`current_stage`, `current_rank`, `pharmacy_id`, `ship_state`, `skus`, `terminal_status`) | `(pharmacy_id, current_stage)`, `(ship_state, created_at DESC)`, partial in-flight SLA index |
| `order_stage_events` | Immutable stage timestamp facts per order | Composite PK `(order_id, stage)`, `(stage, occurred_at)` |
| `pharmacies` | Pharmacy catalog + capability tags (`compounding`, `cold_chain`, `specialty`) | PK `id` |
| `sla_policies` | Default (`pharmacy_id IS NULL`) and pharmacy-specific segment targets | `UNIQUE NULLS NOT DISTINCT (from_stage, to_stage, pharmacy_id)` |
| `sla_breaches` | Completed and in-flight SLA breaches (`actual_seconds`, `derived`, `resolved_at`) | `UNIQUE (order_id, from_stage, to_stage)`, `(pharmacy_id, detected_at DESC)`, partial unresolved index |
| `side_effect_log` | Transactional notification outbox & idempotency barrier | Composite PK `(order_id, stage, channel)`, partial index on `status = 'pending'` |
| `audit_log` | Append-only SHA-256 hash-chained audit ledger (`prev_hash`, `hash`) | `(resource, at DESC)`, `REVOKE UPDATE, DELETE, TRUNCATE` from `pipeline_app` |
| `routing_rules` | Priority-ordered pharmacy routing rules (`ship_state`, `sku_pattern`, `required_capability`) | Partial index on `(priority, id) WHERE active = true` |
| `routing_decisions` | Full routing outcome trail (`assigned`, `rejected`, `timeout`, `deprioritized`) | `(order_id, id ASC)` |

---

## SLA Monitor & Health-Aware Pharmacy Routing

### Seeded Pharmacies

`pnpm db:seed` seeds 5 pharmacies with distinct capability profiles:

| Pharmacy ID | Name | Capabilities |
|---|---|---|
| `ph_northline` | Northline Compounding (Fast) | `compounding`, `cold_chain` |
| `ph_cascade` | Cascade Health Rx (Fast) | `cold_chain` |
| `ph_heartland` | Heartland Fulfillment (Average) | `cold_chain` |
| `ph_redwood` | Redwood Pharmacy (Slow) | `compounding`, `cold_chain` |
| `ph_summit` | Summit Specialty Rx (Flaky) | `compounding`, `cold_chain`, `specialty` |

### SLA Monitoring

- **Default seeded targets:**
  - `ORDERED → REVIEWED`: 4h (`14400s`)
  - `REVIEWED → PRESCRIBED`: 12h (`43200s`)
  - `PRESCRIBED → SENT_TO_PHARMACY`: 2h (`7200s`)
  - `SENT_TO_PHARMACY → FULFILLED`: 24h (`86400s`), overridden to **12h** (`43200s`) for `ph_northline`
  - `FULFILLED → SHIPPED`: 48h (`172800s`)
  - `SHIPPED → DELIVERED`: 7d (`604800s`)
- **Completion-time evaluation:** Runs inside the `OrderEventsProcessor` transaction on every stage commit—including skipped-stage **derived** segments (`derived = true`)—and resolves any matching open in-flight breach with `actual_seconds` and `resolved_at`.
- **In-flight scanning:** `SlaScannerProcessor` runs on a repeatable BullMQ schedule (`SLA_SCAN_INTERVAL_MS`, default `60000ms`) and records unresolved breaches (`actual_seconds = NULL`, `resolved_at = NULL`) for active non-terminal orders past their next-stage target.

### Health-Aware Pharmacy Routing

Automatically triggered post-commit when `PRESCRIBED` newly lands on an order without an assigned `pharmacy_id` (and manually callable via `POST /orders/:id/route`):

1. **Rule & capability matching:** Evaluates 7 seeded active `routing_rules` (West Coast CA compounding, Texas cold-chain with failover, and national compounding/cold-chain fallbacks) against `ship_state`, `sku_pattern`, rule `required_capability`, and SKU-inferred capabilities (`SEMA-*` / `TIRZ-*` → `compounding` + `cold_chain`; `NAD-*` → `cold_chain`).
2. **Health deprioritization:** Queries rolling pharmacy SLA breach rates over `ROUTING_HEALTH_WINDOW_HOURS` (default `24h`). Pharmacies exceeding `ROUTING_BREACH_THRESHOLD_PCT` (default `25%`) are recorded as `deprioritized` and moved behind healthy candidates.
3. **Failover & audit:** Attempts dispatch via `PharmacyAdapter` (supports per-pharmacy fault injection via `MOCK_PHARMACY_FAIL_JSON`, default `{"ph_summit":0.75}`) across up to `ROUTING_MAX_ATTEMPTS` (default `3`), logging every `assigned`, `rejected`, `timeout`, and `deprioritized` outcome in `routing_decisions` and recording `order.routed` / `routing.exhausted` in `audit_log`.

---

## API Reference

Internal endpoints require `x-api-key` (verified via constant-time digest lookup). Default dev keys from `.env.example`:

- `dev_read_key`: `read:orders`, `read:metrics`
- `dev_admin_key`: `read:orders`, `read:metrics`, `admin:replay`, `admin:sla`, `admin:audit`

Full OpenAPI documentation is served at **`GET /docs`**.

| Method | Route | Required Scope | Purpose & Query Parameters |
|---|---|---|---|
| `POST` | `/webhooks/:source` | Webhook auth (`bask` / `carrier`) | Ingest signed webhook event (`200 { received, duplicate, eventId }`) |
| `GET` | `/orders` | `read:orders` | List orders (`stage`, `pharmacy`, `state`, `stuck=true`, `limit`, `cursor`) |
| `GET` | `/orders/stuck` | `read:orders` | In-flight orders currently past their next-stage SLA (`pharmacy`, `limit`) |
| `GET` | `/orders/:id` | `read:orders` | Order detail with stage timeline, breaches, side effects (PHI masked; audited as `order.read`) |
| `GET` | `/orders/:id/routing` | `read:orders` | Pharmacy routing decision trail for an order |
| `POST` | `/orders/:id/route` | `admin:sla` | Trigger health-aware pharmacy routing for an unassigned order |
| `GET` | `/metrics/stages` | `read:metrics` | Stage-to-stage `p50` / `p90` / `p95` latency percentiles (`from`, `to`, `pharmacy`) |
| `GET` | `/metrics/pharmacies` | `read:metrics` | Per-pharmacy order volume, average fulfillment time, and SLA breach rate (`from`, `to`) |
| `GET` | `/metrics/orders-by-state` | `read:metrics` | Order volume grouped by shipping state (`from`, `to`) |
| `GET` | `/sla/breaches` | `read:metrics` | List SLA breaches (`resolved=true\|false`, `pharmacy`, `limit`) |
| `GET` | `/sla/policies` | `read:metrics` | List default and pharmacy-specific SLA policies |
| `PUT` | `/sla/policies` | `admin:sla` | Create or update an SLA policy target |
| `POST` | `/sla/scan` | `admin:sla` | Trigger an immediate in-flight SLA scan |
| `GET` | `/admin/events` | `admin:replay` | Inspect raw events by status (`status`, `limit`; raw payload omitted) |
| `POST` | `/admin/events/:id/replay` | `admin:replay` | Replay a single raw event by numeric ID |
| `POST` | `/admin/events/replay-dead` | `admin:replay` | Bulk replay dead-letter events (`{ "limit": 50 }`) |
| `GET` | `/admin/audit` | `admin:audit` | List recent hash-chained audit entries (`resource`, `limit`) |
| `GET` | `/admin/audit/verify` | `admin:audit` | Walk `audit_log` SHA-256 chain and report integrity (`valid`, `totalChecked`, `brokenAtId`) |
| `DELETE` | `/admin/patients/:patientRef/pii` | `admin:audit` | In-place scrub of encrypted PHI on `patient_pii` (preserves order integrity; audited as `patient.pii_erased`) |
| `GET` | `/health` | Public | Process liveness probe |
| `GET` | `/ready` | Public | Readiness probe checking PostgreSQL (`SELECT 1`) and Redis (`PING`) |
| `GET` | `/metrics` | Public | Prometheus metrics scrape endpoint |

---

## PHI-Aware Design & Security

> **Disclaimer:** All data in this repository is 100% synthetic (`.test` domains, `555-01xx` phone numbers). This project demonstrates **HIPAA-aware engineering patterns** and is **not** a claim of HIPAA compliance or certification.

- **Field-level encryption (AES-256-GCM):** `PhiCryptoService` encrypts patient `email`, `phone`, and `full_name` into versioned envelopes (`v<n>:<iv>:<tag>:<ciphertext>`) using `PHI_ACTIVE_KEY_VERSION` and `PHI_ENCRYPTION_KEYS_JSON` before writing to `raw_events` and `patient_pii`.
- **Pseudonymous references:** `orders` and `side_effect_log` reference only opaque `patient_ref` IDs; `/orders/:id` never returns plaintext PHI.
- **Log hygiene:** `RedactingLoggerService` strips structured PHI/header paths via Pino and scrubs inline email addresses and US phone numbers (verified by [`redacting-logger.spec.ts`](apps/api/test/unit/redacting-logger.spec.ts)).
- **Tamper-evident audit log:** `AuditService` serializes appends with `pg_advisory_xact_lock(hashtext('audit_log_chain'))`, chains SHA-256 hashes from `GENESIS`, and is protected by PostgreSQL role permissions (`REVOKE UPDATE, DELETE, TRUNCATE` from `pipeline_app`).
- **Least-privilege DB roles ([`docker/postgres/init-roles.sql`](docker/postgres/init-roles.sql)):** `pipeline_migrator` owns schema DDL (`MIGRATION_DATABASE_URL`); `pipeline_app` (`DATABASE_URL`) has restricted DML permissions plus `DELETE` on `patient_pii`.
- **HTTP & auth hardening:** `helmet()` security headers, `crypto.timingSafeEqual` webhook secret/HMAC checks, and constant-time scoped API key verification.

---

## Observability (Prometheus & Grafana)

Prometheus scrapes `GET /metrics` every **5 seconds** ([`observability/prometheus/prometheus.yml`](observability/prometheus/prometheus.yml)).

### Exported Metrics

| Metric | Type | Labels | Description |
|---|---|---|---|
| `webhook_requests_total` | Counter | `source`, `result` | Inbound webhook requests (`accepted`, `duplicate`, `invalid_payload`) |
| `webhook_ingest_duration_seconds` | Histogram | `source` | Webhook HTTP ingress latency |
| `event_processing_duration_seconds` | Histogram | `event_type` | `OrderEventsProcessor` transaction & processing latency |
| `events_dead_total` | Counter | `source` | Events transitioned to dead-letter status |
| `sla_breaches_total` | Counter | `segment`, `pharmacy`, `mode` | SLA breaches detected (completed or in-flight) |
| `side_effect_total` | Counter | `channel`, `status` | Outbound notification attempts (`sent`, `retrying`, `failed`) |
| `routing_decisions_total` | Counter | `pharmacy`, `outcome` | Pharmacy routing outcomes (`assigned`, `rejected`, `timeout`) |
| `queue_depth` | Gauge | `queue` | Current `waiting + delayed` BullMQ jobs per queue |
| `queue_active` | Gauge | `queue` | Currently active BullMQ jobs per queue |
| `queue_failed_total` | Gauge | `queue` | Retained failed BullMQ jobs per queue |
| `stuck_orders_current` | Gauge | _none_ | Active in-flight orders currently past their SLA target |

Default Node.js runtime metrics (`prom-client`) are also exported under `service="telehealth-order-pipeline"`.

### Grafana Dashboard

Grafana (`http://localhost:3001`) auto-provisions the **`pipeline-overview`** dashboard ([`pipeline-overview.json`](observability/grafana/provisioning/dashboards/pipeline-overview.json)) with 10 panels:
- **Stat panels:** Stuck Orders (In-Flight Past SLA), Dead-Letter Events (Total), Total SLA Breaches Recorded, Webhook Ingest p95 (ms)
- **Time-series panels:** Webhook Ingest Rate (req/s by result), Webhook Ingest Latency (p50 vs p95), BullMQ Queue Depth & Active Jobs, Order Event Worker Processing Latency (p50 vs p95), SLA Breaches by Pharmacy, Side-Effect Notifications by Channel & Status

---

## Synthetic Traffic Simulator

The CLI in [`packages/simulator/src/cli.ts`](packages/simulator/src/cli.ts) generates realistic multi-stage telehealth order lifecycles with log-normal stage durations, weighted US shipping states, 5 distinct pharmacy speed/drop profiles, and configurable fault injection:

```bash
pnpm simulate -- \
  --url http://localhost:3000 \
  --total-orders 100 \
  --orders-per-second 10 \
  --duplicate-rate 0.08 \
  --out-of-order-rate 0.10 \
  --drop-rate 0.05 \
  --rx-denied-rate 0.04 \
  --cancel-rate 0.04 \
  --speed 1000 \
  --auth-mode shared_secret
```

| Flag | Default | Description |
|---|---|---|
| `--url` | `http://localhost:3000` | Target API base URL |
| `--total-orders` _(or `--orders`)_ | `25` | Total synthetic orders to generate |
| `--orders-per-second` | `5` | Order creation launch rate |
| `--duplicate-rate` | `0.08` | Probability of delivering an event twice |
| `--out-of-order-rate` | `0.10` | Probability of swapping adjacent lifecycle events |
| `--drop-rate` | `0.05` | Base probability of dropping post-pharmacy stages (scaled by pharmacy `dropMultiplier` to create stuck orders) |
| `--rx-denied-rate` | `0.04` | Probability of terminal `rx_denied` after intake review |
| `--cancel-rate` | `0.04` | Probability of terminal `cancelled` after prescription |
| `--speed` | `1000` | Inter-stage wall-clock speedup factor |
| `--auth-mode` | `shared_secret` | Bask auth mode (`shared_secret` or `hmac_sha256`; carrier always uses HMAC) |
| `--bask-secret` | `BASK_WEBHOOK_SECRETS[0]` | Bask webhook secret |
| `--carrier-secret` | `CARRIER_WEBHOOK_SECRETS[0]` | Carrier webhook HMAC secret |

---

## Configuration & Environment Variables

All environment variables are validated on startup by [`EnvSchema`](apps/api/src/config/env.schema.ts) (see [`.env.example`](.env.example)):

| Group | Variable | Default | Notes |
|---|---|---|---|
| **Runtime** | `NODE_ENV` | `development` | `development` \| `test` \| `production` |
| | `APP_ROLE` | `all` | `all` \| `api` \| `worker` |
| | `PORT` | `3000` | HTTP listen port |
| | `LOG_LEVEL` | `info` | `fatal` \| `error` \| `warn` \| `info` \| `debug` \| `trace` |
| **PostgreSQL** | `DATABASE_URL` | _required_ | App runtime connection (`pipeline_app`) |
| | `MIGRATION_DATABASE_URL` | _optional_ | Schema migration connection (`pipeline_migrator`) |
| **Redis** | `REDIS_HOST` | `localhost` | Redis host for BullMQ & readiness checks |
| | `REDIS_PORT` | `6379` | Redis port |
| | `REDIS_PASSWORD` | _optional_ | Redis auth password |
| **Webhook Auth** | `BASK_WEBHOOK_AUTH_MODE` | `shared_secret` | `shared_secret` \| `hmac_sha256` |
| | `BASK_WEBHOOK_SECRETS` | _required_ | Comma-separated rotated secrets |
| | `CARRIER_WEBHOOK_SECRETS` | _required_ | Comma-separated rotated HMAC secrets |
| | `WEBHOOK_TIMESTAMP_TOLERANCE_SEC` | `300` | Replay protection window (min `10`) |
| **API Auth** | `API_KEYS_JSON` | _required_ | JSON map of `{ "<key>": ["scope", ...] }` (keys ≥ 8 chars) |
| **PHI Crypto** | `PHI_ACTIVE_KEY_VERSION` | _required_ | Active integer key version (must exist in `PHI_ENCRYPTION_KEYS_JSON`) |
| | `PHI_ENCRYPTION_KEYS_JSON` | _required_ | JSON map of `{ "<version>": "<32-byte-base64-key>" }` |
| **Workers & SLA** | `EVENT_WORKER_CONCURRENCY` | `10` | Event worker concurrency config |
| | `NOTIFICATION_WORKER_CONCURRENCY` | `10` | Notification worker concurrency config |
| | `SLA_SCAN_INTERVAL_MS` | `60000` | Repeatable in-flight SLA scan interval (min `1000`) |
| | `SWEEPER_INTERVAL_MS` | `30000` | Ingress & Outbox sweeper interval (min `5000`) |
| **Mock Adapters** | `MOCK_EMAIL_FAIL_RATE` | `0` | Simulated transient failure rate (`0..1`) |
| | `MOCK_SMS_FAIL_RATE` | `0` | Simulated transient failure rate (`0..1`) |
| | `MOCK_CRM_FAIL_RATE` | `0` | Simulated transient failure rate (`0..1`) |
| **Pharmacy Routing** | `ROUTING_HEALTH_WINDOW_HOURS` | `24` | Rolling lookback window for pharmacy SLA breach rate |
| | `ROUTING_BREACH_THRESHOLD_PCT` | `25` | Breach rate % above which a pharmacy is deprioritized |
| | `ROUTING_MAX_ATTEMPTS` | `3` | Max candidate pharmacies attempted per routing run (`1..10`) |
| | `MOCK_PHARMACY_FAIL_JSON` | `{"ph_summit":0.75}` | Per-pharmacy simulated rejection/timeout failure rates (`0..1`) |

---

## Reliability Guarantees & Honest Limits

- **Zero lost accepted events:** `raw_events` is committed in PostgreSQL before returning `200`; failed Redis enqueues return `500` for upstream retry and are also recovered by `IngressSweeperService`.
- **Idempotent side effects:** Email, SMS, and CRM dispatches check `side_effect_log` and use per-adapter circuit breakers + a global BullMQ rate limiter (`50/sec`).
- **Honest limits:**
  - If a worker crashes *after* an external HTTP notification succeeds and *before* `UPDATE side_effect_log SET status = 'sent'`, the retry can send once more (at-least-once external boundary).
  - Redis uses AOF (`appendfsync everysec`) — up to ~1s of queued BullMQ state could be lost on sudden power loss, in which case `IngressSweeperService` (30s) and `OutboxSweeperService` (15s) recover pending database work automatically.

---

## Testing, Load, Chaos & CI

### Automated Tests & Type-Checking

```bash
pnpm lint       # Type-check @pipeline/contracts, @pipeline/api, @pipeline/simulator
pnpm build      # Build @pipeline/contracts and @pipeline/api
pnpm test:unit  # Jest unit + fast-check property-based tests (9 suites)
pnpm test:int   # Testcontainers (Postgres 16 + Redis 7) integration suites (2 suites, requires Docker)
```

- **Unit & property-based suites (`apps/api/test/unit/`):** `audit-hash`, `circuit-breaker`, `phi-crypto`, `prometheus`, `redacting-logger`, `routing-planner`, `sla-calculator`, `state-machine`, `webhooks`.
- **Integration suites (`apps/api/test/integration/`):** `pipeline.int.spec.ts` (full ingress → worker → SLA → side-effect → audit → erasure lifecycle) and `routing.int.spec.ts` (rule matching, breach-rate deprioritization, failover, and decision trail).
- **CI (`.github/workflows/ci.yml`):** Runs on pushes and pull requests to `main` / `master` — builds contracts, generates Prisma client, runs `pnpm lint`, `pnpm build`, `pnpm test:unit`, and `pnpm test:int`.

### Load & Chaos Scenarios (`load/`)

Run against a running Docker Compose stack (`docker compose up -d --build`):

```bash
k6 run load/sustained.js         # 50 RPS for 2m (thresholds: errors <1%, p95 <50ms, p99 <150ms)
k6 run load/spike.js             # Ramp 20 -> 200 -> 20 RPS burst & queue drain (p95 <100ms)
k6 run load/duplicate-storm.js   # 60 RPS for 1m with ~30% duplicate payloads -> 0 duplicate side effects

# Chaos test: kill worker mid-run, restart, then reconcile DB counts, lag percentiles & outbox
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

## Operations Runbook

Operational procedures for dead-letter triage/replay, queue backlog & worker crash recovery, stuck-order investigation, SLA policy updates, manual routing, audit chain verification, PHI erasure, and zero-downtime secret/key rotation are documented in [`docs/runbook.md`](docs/runbook.md).
