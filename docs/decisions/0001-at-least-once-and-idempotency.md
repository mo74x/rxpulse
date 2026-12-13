# ADR 0001: At-Least-Once Delivery + Database Idempotency vs. Distributed Exactly-Once

- **Status:** Accepted
- **Date:** 2026-12-13

## Context

Webhook senders (Bask Health, shipping carriers) retry on timeouts and 5xx responses, and BullMQ jobs can be re-delivered when a worker crashes mid-job or Redis restarts. Relying on distributed two-phase commit (2PC) across HTTP ingress, Redis, PostgreSQL, and downstream Email/SMS/CRM providers is complex, brittle, and still cannot protect against upstream webhook retries.

## Decision

Adopt **at-least-once delivery** at every transport hop paired with **PostgreSQL-backed idempotent processing** so that every state transition and side effect is **effectively once**:

1. **Ingress barrier (`raw_events`):** `INSERT INTO raw_events ... ON CONFLICT (source, event_id) DO NOTHING` enforces uniqueness on `(source, event_id)`. When `event_id` is absent, [`resolveEventId`](../../apps/api/src/webhooks/resolve-event-id.ts) uses `x-delivery-id`, envelope `id`, or a deterministic SHA-256 fingerprint over `(source, event, orderId, normalizedUtcTimestamp, status)`.
2. **Queue deduplication:** BullMQ jobs use deterministic IDs (`${source}_${eventId}` on `order-events`; `${orderId}_${stage}_${channel}` on `notifications`).
3. **Stage barrier (`order_stage_events`):** Composite primary key `(order_id, stage)` with `ON CONFLICT DO NOTHING` guarantees each stage is recorded once and side-effect rows are inserted only when `RETURNING stage` yields a new row.
4. **Side-effect barrier (`side_effect_log`):** Composite primary key `(order_id, stage, channel)` and a pre-dispatch `status === 'sent'` check prevent duplicate Email/SMS/CRM notifications across retries.

## Consequences

### Pros
- **Zero state corruption under retries and duplicate storms:** Repeated webhooks return `200 { duplicate: true }` without re-running downstream side effects.
- **Simple failure recovery:** Workers can crash and restart safely at any line without leaving partial state.

### Trade-offs
- **Not strictly exactly-once for external side effects if a worker crashes *after* adapter HTTP 200 and *before* `UPDATE side_effect_log SET status = 'sent'`:** Mitigated by keeping the adapter-to-DB window small and making mock/external calls safe to retry where possible.
- **Deterministic IDs require careful scoping:** Including `status` and normalized UTC timestamp in `resolveEventId` prevents accidental collisions across distinct `order.updated` transitions.

## References
- [`apps/api/src/webhooks/resolve-event-id.ts`](../../apps/api/src/webhooks/resolve-event-id.ts)
- [`apps/api/src/webhooks/webhook-ingest.service.ts`](../../apps/api/src/webhooks/webhook-ingest.service.ts)
- [`apps/api/src/workers/order-events.processor.ts`](../../apps/api/src/workers/order-events.processor.ts)
- [`apps/api/src/workers/notifications.processor.ts`](../../apps/api/src/workers/notifications.processor.ts)
