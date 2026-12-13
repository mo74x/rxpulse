#!/usr/bin/env bash
set -euo pipefail

echo "=== 1. Reconciliation Check: raw_events ==="
docker exec -i pipeline-postgres psql -U pipeline_app -d telehealth_pipeline <<'SQL'
SELECT
  COUNT(*) AS total_received,
  COUNT(*) FILTER (WHERE status = 'processed') AS processed,
  COUNT(*) FILTER (WHERE status = 'dead') AS dead,
  COUNT(*) FILTER (WHERE status = 'ignored') AS ignored,
  COUNT(*) FILTER (WHERE status IN ('received', 'processing', 'failed')) AS still_in_flight_or_lost
FROM raw_events;
SQL

echo "=== 2. End-to-End Lag Percentiles (received_at -> processed_at) ==="
docker exec -i pipeline-postgres psql -U pipeline_app -d telehealth_pipeline <<'SQL'
SELECT
  ROUND(percentile_cont(0.50) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (processed_at - received_at)) * 1000)::numeric, 2) AS e2e_p50_ms,
  ROUND(percentile_cont(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (processed_at - received_at)) * 1000)::numeric, 2) AS e2e_p95_ms,
  ROUND(percentile_cont(0.99) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (processed_at - received_at)) * 1000)::numeric, 2) AS e2e_p99_ms
FROM raw_events
WHERE status = 'processed' AND processed_at IS NOT NULL;
SQL

echo "=== 3. Duplicate Side-Effect Check (MUST return 0 rows) ==="
docker exec -i pipeline-postgres psql -U pipeline_app -d telehealth_pipeline <<'SQL'
SELECT order_id, stage, channel, COUNT(*)
FROM side_effect_log
GROUP BY order_id, stage, channel
HAVING COUNT(*) > 1;
SQL

echo "=== 4. Pending Outbox Check (should drain to 0) ==="
docker exec -i pipeline-postgres psql -U pipeline_app -d telehealth_pipeline <<'SQL'
SELECT status, COUNT(*) FROM side_effect_log GROUP BY status;
SQL