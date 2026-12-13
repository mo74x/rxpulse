# Architecture

Telehealth Order Pipeline is an event-driven order lifecycle processor, SLA monitor, and health-aware pharmacy router built with NestJS, TypeScript, PostgreSQL 16 (Prisma 7 + `@prisma/adapter-pg`), Redis 7 (BullMQ), Prometheus, and Grafana. All patient and order data in this repository is synthetic.

---

## 1. System Topology

```text
┌─────────────────────┐   signed webhooks   ┌──────────────────────────────────┐
│ Simulator / k6      │ ──────────────────▶ │ API Service (APP_ROLE=api)       │
│ packages/simulator  │   POST /webhooks/   │ - WebhookAuthGuard (HMAC/secret) │
│ load/*.js           │   {bask|carrier}    │ - PhiCryptoService (AES-256-GCM) │
└─────────────────────┘                     │ - RawEvent insert (dedupe)       │
                                            │ - AuditService (event.received)  │
                                            │ - Query, SLA, Metrics, Routing   │
                                            └───────────┬──────────────┬───────┘
                                                        │              │
                              enqueue (jobId=src_evtId) │              │ SQL / TX
                                                        ▼              ▼
                                            ┌────────────────┐  ┌──────────────────┐
                                            │ Redis / BullMQ │  │ PostgreSQL 16    │
                                            │ - order-events │  │ - raw_events     │
                                            │ - notifications│  │ - patient_pii    │
                                            │ - sla-scanner  │  │ - orders         │
                                            └───────┬────────┘  │ - order_stage_   │
                                                    │           │   events         │
                                                    ▼           │ - sla_policies   │
┌──────────────────────────────────────────────────────────┐    │ - sla_breaches   │
│ Worker Service (APP_ROLE=worker)                         │◀──▶│ - side_effect_   │
│ - OrderEventsProcessor (pg_advisory_xact_lock + state)   │    │   log            │
│ - NotificationsProcessor (Email/SMS/CRM + circuit break) │    │ - audit_log      │
│ - SlaScannerProcessor (repeatable in-flight breach scan) │    │ - routing_rules  │
│ - IngressSweeperService (re-enqueues stuck 'received')   │    │ - routing_       │
│ - OutboxSweeperService (re-enqueues 'pending' effects)   │    │   decisions      │
└───────────────────────────┬──────────────────────────────┘    └──────────────────┘
                            │
                            │ scrape GET /metrics
                            ▼
                 ┌──────────────────────┐        ┌───────────────────┐
                 │ Prometheus           │ ─────▶ │ Grafana           │
                 │ :9090                │        │ :3001             │
                 └──────────────────────┘        └───────────────────┘
```

### Process Roles (`APP_ROLE`)

The same NestJS codebase runs in three modes controlled by `APP_ROLE` ([`apps/api/src/config/env.schema.ts`](../apps/api/src/config/env.schema.ts)):

- `APP_ROLE=api` — HTTP ingress, query/metrics/admin/routing APIs, and `/metrics` endpoint. Does not load `WorkersModule` or schedule BullMQ processors.
- `APP_ROLE=worker` — Headless worker runtime (`NestFactory.createApplicationContext`) running BullMQ processors, SLA repeatable scanner, and sweeper loops.
- `APP_ROLE=all` (default for local dev) — Runs HTTP API and workers in a single process.

---

## 2. End-to-End Event Lifecycle

### Step 1: Webhook Ingress (`POST /webhooks/:source`)

Handled by [`WebhooksController`](../apps/api/src/webhooks/webhooks.controller.ts), [`WebhookAuthGuard`](../apps/api/src/webhooks/webhook-auth.guard.ts), and [`WebhookIngestService`](../apps/api/src/webhooks/webhook-ingest.service.ts):

1. **Raw body capture & auth:** NestJS is booted with `rawBody: true`.
   - `source = 'bask'` verifies either `x-bask-secret` (`shared_secret` mode) or `x-webhook-signature` / `x-bask-signature` (`hmac_sha256` mode: `t=<unix>,v1=<hex>`).
   - `source = 'carrier'` always enforces `hmac_sha256` over `${timestamp}.${rawBody}`.
   - Uses `crypto.timingSafeEqual`, supports multiple comma-separated secrets for zero-downtime rotation, and enforces `WEBHOOK_TIMESTAMP_TOLERANCE_SEC` (default `300s`) for replay protection.
2. **Envelope validation:** Validates payload against `WebhookEnvelopeSchema` (`@pipeline/contracts`). Invalid payloads return `400` without touching PostgreSQL.
3. **Field-level PHI encryption:** `PhiCryptoService.encryptEnvelopePhi` encrypts `patient.email`, `patient.phone`, and `patient.full_name` using AES-256-GCM before `raw_events` persistence.
4. **Idempotency barrier:** `INSERT INTO raw_events ... ON CONFLICT (source, event_id) DO NOTHING RETURNING id, status`.
   - If inserted, enqueues `process-order-event` onto `order-events` with `jobId = "${source}_${eventId}"`, writes `event.received` to `audit_log`, and returns `200 { received: true, duplicate: false, eventId }`.
   - On conflict, checks existing status: if already `processed` / `processing` / `dead` / `ignored`, returns `200 { received: true, duplicate: true, eventId }`. If still `received` (e.g., a prior enqueue failed), re-enqueues safely.

### Step 2: Order Event Worker (`OrderEventsProcessor`)

Implemented in [`OrderEventsProcessor`](../apps/api/src/workers/order-events.processor.ts):

1. Opens a PostgreSQL transaction and acquires a transaction-scoped advisory lock: `SELECT pg_advisory_xact_lock(hashtext(orderId))`.
2. Reads `raw_events` row; exits as a no-op if status is already `processed`, `dead`, or `ignored`.
3. Validates `raw.payload` against `StoredWebhookEnvelopeSchema`, maps `(source, event, status)` via `mapWebhookToTransition`, and upserts encrypted patient identifiers into `patient_pii`.
4. If the order already has a terminal status (`CANCELLED` or `RX_DENIED`) and the incoming event is a non-terminal stage transition, marks `raw_events.status = 'ignored'` and commits.
5. Otherwise:
   - Inserts `orders` if absent (including `skus` extracted from `data.items`).
   - On terminal events, sets `terminal_status` and `terminal_at` (without overwriting an existing terminal status).
   - On stage events, inserts `(order_id, stage, stage_rank, occurred_at, raw_event_id)` into `order_stage_events` with `ON CONFLICT (order_id, stage) DO NOTHING`.
   - Loads all recorded stage facts for `order_id` and recomputes `current_stage`, `current_rank`, and `last_stage_at` via [`deriveOrderState`](../apps/api/src/orders/order-state-machine.ts) (`max(stage_rank)` across recorded facts).
   - Evaluates SLA segments via [`SlaService.evaluateOnStageRecorded`](../apps/api/src/sla/sla.service.ts).
   - If the stage row was newly inserted, writes `pending` rows to `side_effect_log` for each configured channel (`email`, `sms`, `crm`).
   - Marks `raw_events.status = 'processed'` and commits.
6. **Post-commit actions:**
   - If `PRESCRIBED` newly landed and no `pharmacy_id` is assigned, invokes [`RoutingService.routeOrder`](../apps/api/src/routing/routing.service.ts) to assign a pharmacy.
   - Enqueues notification jobs onto `notifications` with `jobId = "${orderId}_${stage}_${channel}"`. If Redis enqueue fails temporarily, `OutboxSweeperService` recovers `pending` rows.

### Step 3: Side Effects & Sweepers

- [`NotificationsProcessor`](../apps/api/src/workers/notifications.processor.ts): Rate-limited (`50/sec`), checks `side_effect_log.status !== 'sent'` before dispatching through `EmailAdapter`, `SmsAdapter`, or `CrmAdapter` (each wrapped in a [`CircuitBreaker`](../apps/api/src/adapters/circuit-breaker.ts)).
- [`IngressSweeperService`](../apps/api/src/workers/ingress-sweeper.service.ts): Scans `raw_events WHERE status = 'received'` older than 30s and re-enqueues them.
- [`OutboxSweeperService`](../apps/api/src/workers/outbox-sweeper.service.ts): Scans `side_effect_log WHERE status = 'pending'` older than 15s and re-enqueues them.

### Step 4: SLA Monitoring & Pharmacy Routing

- **Completed segments:** Evaluated inside the worker transaction whenever a stage lands, including skipped-stage **derived** segments (`evaluateCompletedSegments` in [`sla-calculator.ts`](../apps/api/src/sla/sla-calculator.ts)). Any matching open in-flight breach is resolved with `actual_seconds` and `resolved_at`.
- **In-flight scanner:** [`SlaScannerProcessor`](../apps/api/src/sla/sla-scanner.processor.ts) runs on a repeatable BullMQ job (`SLA_SCAN_INTERVAL_MS`, default 60s) and inserts unresolved breaches (`actual_seconds = NULL`, `resolved_at = NULL`) for active orders exceeding their next-stage target.
- **Health-aware routing:** [`RoutingService`](../apps/api/src/routing/routing.service.ts) + [`buildRoutingPlan`](../apps/api/src/routing/routing-planner.ts) match `ship_state`, `skus`, and pharmacy `capabilities`, query recent SLA breach rates (`ROUTING_HEALTH_WINDOW_HOURS`), deprioritize unhealthy pharmacies above `ROUTING_BREACH_THRESHOLD_PCT`, attempt dispatch via `PharmacyAdapter` with failover up to `ROUTING_MAX_ATTEMPTS`, and log every decision in `routing_decisions`.

---

## 3. Data Model Summary

Defined in [`apps/api/prisma/schema.prisma`](../apps/api/prisma/schema.prisma) and SQL migrations `0001_init` / `0002_pharmacy_routing`:

| Table | Purpose | Key Constraints / Indexes |
|---|---|---|
| `raw_events` | Immutable inbound event log + dedupe barrier | `UNIQUE(source, event_id)`, partial index on `status = 'received'` |
| `patient_pii` | Encrypted patient email, phone, full name + `key_version` | PK `patient_ref` (pseudonymous key) |
| `orders` | Derived order snapshot (`current_stage`, `pharmacy_id`, `skus`, `terminal_status`) | Partial index `idx_orders_inflight_sla` on active orders |
| `order_stage_events` | Timestamp facts per `(order_id, stage)` | Composite PK `(order_id, stage)` |
| `pharmacies` | Pharmacy catalog + capability tags (`compounding`, `cold_chain`, `specialty`) | PK `id` |
| `sla_policies` | Default (`pharmacy_id IS NULL`) & pharmacy-specific segment targets | `UNIQUE NULLS NOT DISTINCT (from_stage, to_stage, pharmacy_id)` |
| `sla_breaches` | Completed and in-flight SLA violations (`derived`, `resolved_at`) | `UNIQUE(order_id, from_stage, to_stage)`, partial index on `resolved_at IS NULL` |
| `side_effect_log` | Notification outbox & idempotency barrier | Composite PK `(order_id, stage, channel)`, partial index on `status = 'pending'` |
| `audit_log` | Append-only SHA-256 hash-chained security/audit ledger | `REVOKE UPDATE, DELETE, TRUNCATE` from `pipeline_app` |
| `routing_rules` | Priority-ordered routing rules (`ship_state`, `sku_pattern`, `required_capability`) | Partial index on `(priority, id) WHERE active = true` |
| `routing_decisions` | Audit trail of `assigned`, `rejected`, `timeout`, and `deprioritized` outcomes | Index `(order_id, id ASC)` |

---

## 4. Security & PHI-Aware Engineering

- **Least-privilege DB roles ([`init-roles.sql`](../docker/postgres/init-roles.sql)):** `pipeline_migrator` owns schema DDL (`MIGRATION_DATABASE_URL`); `pipeline_app` (`DATABASE_URL`) has `SELECT, INSERT, UPDATE` only, plus explicit `DELETE` on `patient_pii` for right-to-erasure and `REVOKE UPDATE, DELETE, TRUNCATE` on `audit_log`.
- **Field-level AES-256-GCM encryption ([`phi-crypto.service.ts`](../apps/api/src/common/crypto/phi-crypto.service.ts)):** Encrypts patient contact fields before DB write using versioned keys (`v<n>:<iv>:<tag>:<ciphertext>`).
- **Log redaction ([`redacting-logger.service.ts`](../apps/api/src/common/logger/redacting-logger.service.ts)):** Redacts structured PHI/header paths via Pino and scrubs inline emails/US phone numbers.
- **Tamper-evident audit log ([`audit.service.ts`](../apps/api/src/audit/audit.service.ts)):** Serializes writes with a transaction advisory lock (`hashtext('audit_log_chain')`) and chains SHA-256 hashes over `(prevHash, id, at, actor, action, resource, metadata)`.
- **Scoped API keys ([`api-key.guard.ts`](../apps/api/src/common/guards/api-key.guard.ts)):** Constant-time digest comparison with per-route scope enforcement (`read:orders`, `read:metrics`, `admin:replay`, `admin:sla`, `admin:audit`).

---

## 5. Scaling Limits & Next Bottlenecks (10x Scale)

1. **`raw_events` table growth:** Unbounded `JSONB` payload retention will bloat indexes and backups; partition `raw_events` monthly by `received_at` and archive/purge aged payloads.
2. **Percentile queries on `order_stage_events`:** `percentile_cont` scans grow linearly with order volume; move historical analytics to hourly/daily materialized rollups.
3. **Single-row advisory lock contention on `audit_log`:** Every `auditService.record` acquires a global chain lock; at high webhook RPS, move audit writes to a batched/async ledger or per-partition hash chains.
4. **Single Redis instance:** BullMQ queues share one Redis instance; split queues or shard workers if notification bursts compete with ingress processing.
