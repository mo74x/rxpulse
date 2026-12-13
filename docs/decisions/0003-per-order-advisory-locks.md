# ADR 0003: Per-Order PostgreSQL Advisory Locks for Worker Concurrency

- **Status:** Accepted
- **Date:** 2026-12-13

## Context

Two webhooks for the same `order_id` (e.g., `order.created` and `order.updated`, or a concurrent duplicate/replay) can be picked up simultaneously by different BullMQ worker slots (`EVENT_WORKER_CONCURRENCY=10`). Without per-order serialization, concurrent transactions can race when reading `order_stage_events`, deriving `orders.current_stage`, evaluating SLA breaches, or inserting `orders`.

Alternatives considered:
1. **Redis distributed locks (Redlock / `SET NX PX`):** Introduces lock-TTL expiry edge cases where a paused GC/slow DB transaction loses its lock mid-flight while still committing to Postgres.
2. **Queue partitioning by `order_id`:** Requires managing N separate BullMQ queues/workers and sacrifices dynamic concurrency balance across partitions.
3. **PostgreSQL transaction-scoped advisory locks (`pg_advisory_xact_lock`):** Held inside the exact database transaction that reads and mutates order state, and automatically released on `COMMIT` or `ROLLBACK`.

## Decision

Acquire `SELECT pg_advisory_xact_lock(hashtext(${orderId}))` as the first statement inside `this.prisma.$transaction(...)` in [`OrderEventsProcessor`](../../apps/api/src/workers/order-events.processor.ts).

## Consequences

### Pros
- **Zero lock-lease drift:** Because the lock lifetime equals the PostgreSQL transaction lifetime, a crashed worker's lock is released immediately when the DB connection drops and the transaction rolls back.
- **High overall throughput:** Different orders execute concurrently across all worker slots; only concurrent events for the *same* `order_id` wait briefly in line.
- **No extra infrastructure:** Uses PostgreSQL built-ins with zero Redis lock round-trips.

### Trade-offs
- **32-bit `hashtext` hash collisions:** Different `order_id` strings can rarely hash to the same 32-bit integer, causing harmless brief serialization between two unrelated orders. (Could switch to 64-bit `hashtextextended` or a two-int key if collision rates ever mattered.)
- **Hot-order bottleneck:** A single order receiving a burst of events serializes on that lock, holding a DB connection from the pool while waiting.

## References
- [`apps/api/src/workers/order-events.processor.ts`](../../apps/api/src/workers/order-events.processor.ts)
- [`apps/api/src/audit/audit.service.ts`](../../apps/api/src/audit/audit.service.ts) (uses the same pattern for `audit_log` hash-chain serialization)
