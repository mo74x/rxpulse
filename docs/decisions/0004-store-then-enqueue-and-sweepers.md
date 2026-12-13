# ADR 0004: Store-Then-Enqueue with Sweeper Recovery vs. Enqueue-Then-Store and CDC Outbox

- **Status:** Accepted
- **Date:** 2026-12-13

## Context

Webhook ingress must acknowledge valid senders quickly (`200 OK`) without losing accepted events if Redis is temporarily unreachable, and worker processing must enqueue downstream notifications reliably after PostgreSQL commits without publishing phantom jobs if the transaction rolls back.

## Decision

Use **Store-Then-Enqueue** paired with periodic **PostgreSQL-backed sweepers** for both boundaries:

1. **Ingress (`WebhookIngestService` + `IngressSweeperService`):**
   - Persist to `raw_events` (`status = 'received'`) first, then enqueue onto BullMQ `order-events`.
   - If Redis enqueue fails, the HTTP handler returns `500` so the sender retries; on conflict when `status = 'received'`, the retry path re-enqueues.
   - As a safety net if the sender never retries, [`IngressSweeperService`](../../apps/api/src/workers/ingress-sweeper.service.ts) periodically polls `raw_events WHERE status = 'received' AND received_at < now() - interval '30 seconds'` using partial index `idx_raw_events_pending_sweeper` and re-enqueues them.
2. **Side-effect outbox (`OrderEventsProcessor` + `OutboxSweeperService`):**
   - Inside the worker transaction, insert `side_effect_log` rows with `status = 'pending'`.
   - After commit, perform best-effort BullMQ enqueue onto `notifications` (catching and logging Redis errors so the worker job still succeeds).
   - [`OutboxSweeperService`](../../apps/api/src/workers/outbox-sweeper.service.ts) sweeps `side_effect_log WHERE status = 'pending' AND created_at < now() - interval '15 seconds'` (partial index `idx_side_effect_pending`) and runs a boot-time recovery pass 3 seconds after worker startup.

## Consequences

### Pros
- **Zero lost events or lost notifications across Redis blips or worker crashes** between DB commit and BullMQ enqueue.
- **No Debezium/Kafka Connect operational overhead** while keeping partial indexes small (`WHERE status = 'received'` / `WHERE status = 'pending'`).

### Trade-offs
- **Recovery latency bounded by `SWEEPER_INTERVAL_MS` (default 30s) + age threshold (15s–30s):** Best-effort enqueue keeps normal latency sub-second; only failure-window items wait for the sweeper.
- **Polling load at very high scale:** If `SWEEPER_INTERVAL_MS` or batch sizes grow, transitioning to logical replication / Debezium CDC over `side_effect_log` is straightforward because the outbox table already exists.

## References
- [`apps/api/src/webhooks/webhook-ingest.service.ts`](../../apps/api/src/webhooks/webhook-ingest.service.ts)
- [`apps/api/src/workers/ingress-sweeper.service.ts`](../../apps/api/src/workers/ingress-sweeper.service.ts)
- [`apps/api/src/workers/outbox-sweeper.service.ts`](../../apps/api/src/workers/outbox-sweeper.service.ts)
- [`apps/api/prisma/migrations/0001_init/migration.sql`](../../apps/api/prisma/migrations/0001_init/migration.sql)
