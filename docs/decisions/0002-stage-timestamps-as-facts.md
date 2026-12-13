# ADR 0002: Stage Timestamps as Immutable Facts and Derived Order Status

- **Status:** Accepted
- **Date:** 2026-12-13

## Context

In distributed webhooks (especially when carrier delivery events and Bask pharmacy updates arrive asynchronously), events frequently arrive out of chronological order—for example, `order.shipped` may arrive before `order.updated (fulfilled)` or `order.updated (sent_to_pharmacy)`. If a worker blindly overwrites `orders.current_stage = incomingStage`, late events regress order status and corrupt stage-duration analytics.

## Decision

Model order lifecycle timestamps as **immutable facts** and derive the order's current status purely from the accumulated set of facts:

1. Store each stage arrival once in `order_stage_events(order_id, stage, stage_rank, occurred_at, raw_event_id)` with `PRIMARY KEY (order_id, stage)`.
2. After inserting a stage fact, run [`deriveOrderState`](../../apps/api/src/orders/order-state-machine.ts) over all recorded `order_stage_events` for that order:
   - `current_stage` = stage with the highest `stage_rank` (`1=ORDERED` through `7=DELIVERED`).
   - `last_stage_at` = `occurred_at` of that highest-ranked stage.
3. Keep `terminal_status` (`CANCELLED`, `RX_DENIED`) and `terminal_at` orthogonal. Once an order is terminal, subsequent non-terminal stage webhooks are persisted in `raw_events` with `status = 'ignored'` and excluded from transitions and in-flight SLA scans.
4. Compute stage-to-stage durations (`order_stage_events b.occurred_at - a.occurred_at`) from event `occurred_at` timestamps, tagging skipped-stage segments as `derived = true`.

## Consequences

### Pros
- **Order-independent convergence:** Any permutation of valid stage webhooks produces the exact same `current_stage`, `last_stage_at`, and SLA segment durations (verified via `fast-check` property tests in [`state-machine.spec.ts`](../../apps/api/test/unit/state-machine.spec.ts)).
- **Complete timeline auditability:** Late-arriving events still backfill their true `occurred_at` timestamp for SLA analytics without regressing customer-facing status.

### Trade-offs
- **Reads all stage rows per event (up to 7 rows per order):** Negligible cost given at most 7 stages per order, indexed by PK `(order_id, stage)`.
- **Requires explicit handling of skipped stages:** [`evaluateCompletedSegments`](../../apps/api/src/sla/sla-calculator.ts) scans nearest earlier recorded stages rather than assuming every predecessor arrived first.

## References
- [`packages/contracts/src/stages.ts`](../../packages/contracts/src/stages.ts)
- [`apps/api/src/orders/order-state-machine.ts`](../../apps/api/src/orders/order-state-machine.ts)
- [`apps/api/src/sla/sla-calculator.ts`](../../apps/api/src/sla/sla-calculator.ts)
- [`apps/api/test/unit/state-machine.spec.ts`](../../apps/api/test/unit/state-machine.spec.ts)
