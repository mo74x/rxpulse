# Operations Runbook

Quick-reference procedures for triaging incidents, recovering stuck work, verifying audit integrity, and rotating secrets in Telehealth Order Pipeline.

Default local admin API key (from `.env.example`): `dev_admin_key`. Replace `<API_KEY>` and `http://localhost:3000` with your environment values.

---

## 1. Dead-Letter Events (`raw_events.status = 'dead'`)

Events enter `dead` when they fail permanently (`UnknownEventMappingError`, schema mismatch, FK/constraint errors `23503`/`22P02`) or exhaust 5 BullMQ retries.

### Inspect dead events
```bash
curl -s -H "x-api-key: <API_KEY>" "http://localhost:3000/admin/events?status=dead&limit=50"
```

Note: Raw payloads are intentionally omitted from `/admin/events` to avoid leaking encrypted/sensitive envelopes. Check `lastError`, `eventId`, `orderId`, and `attempts`.

### Replay a single event (after fixing root cause or bad mapping)
```bash
curl -s -X POST -H "x-api-key: <API_KEY>" "http://localhost:3000/admin/events/<RAW_EVENT_ID>/replay"
```

### Bulk replay dead events
```bash
curl -s -X POST -H "x-api-key: <API_KEY>" -H "Content-Type: application/json" \
  -d '{"limit": 100}' \
  "http://localhost:3000/admin/events/replay-dead"
```

Both replay endpoints reset `raw_events.status = 'received'`, remove any stale BullMQ job, re-enqueue onto `order-events`, and record `event.replayed` in `audit_log`.

---

## 2. Queue Backlog & Worker Crash Recovery

### Check service health & Prometheus queue gauges
```bash
curl -s http://localhost:3000/ready
curl -s http://localhost:3000/metrics | grep -E "queue_depth|queue_active|queue_failed_total|events_dead_total"
```

### Reconcile PostgreSQL `raw_events` (verify zero lost events)
```bash
docker exec -i pipeline-postgres psql -U pipeline_app -d telehealth_pipeline -c "
SELECT
  COUNT(*) AS total,
  COUNT(*) FILTER (WHERE status = 'processed') AS processed,
  COUNT(*) FILTER (WHERE status = 'dead') AS dead,
  COUNT(*) FILTER (WHERE status = 'ignored') AS ignored,
  COUNT(*) FILTER (WHERE status IN ('received', 'processing', 'failed')) AS in_flight
FROM raw_events;
"
```

### Recover after a worker or Redis restart
- **Worker restart:** `docker compose restart worker` (or scale workers). Unfinished BullMQ jobs are stalled-recovered automatically; orphaned `raw_events` (`status = 'received'` > 30s) and `side_effect_log` (`status = 'pending'` > 15s) are re-enqueued by `IngressSweeperService` and `OutboxSweeperService` (every `SWEEPER_INTERVAL_MS`, default 30s).
- **Verify zero duplicate side effects:**
  ```bash
  docker exec -i pipeline-postgres psql -U pipeline_app -d telehealth_pipeline -c "
  SELECT order_id, stage, channel, COUNT(*)
  FROM side_effect_log
  GROUP BY order_id, stage, channel
  HAVING COUNT(*) > 1;
  "
  ```

---

## 3. Stuck Orders & SLA Breaches

### List currently stuck in-flight orders
```bash
curl -s -H "x-api-key: <API_KEY>" "http://localhost:3000/orders/stuck?limit=50"
```

### List unresolved SLA breaches & trigger an immediate scan
```bash
curl -s -H "x-api-key: <API_KEY>" "http://localhost:3000/sla/breaches?resolved=false&limit=50"
curl -s -X POST -H "x-api-key: <API_KEY>" "http://localhost:3000/sla/scan"
```

### Update an SLA policy target
```bash
curl -s -X PUT -H "x-api-key: <API_KEY>" -H "Content-Type: application/json" \
  -d '{"fromStage":"SENT_TO_PHARMACY","toStage":"FULFILLED","pharmacyId":"ph_northline","targetSeconds":43200}' \
  "http://localhost:3000/sla/policies"
```

### Inspect or manually trigger pharmacy routing for an unassigned order
```bash
curl -s -H "x-api-key: <API_KEY>" "http://localhost:3000/orders/<ORDER_ID>/routing"
curl -s -X POST -H "x-api-key: <API_KEY>" "http://localhost:3000/orders/<ORDER_ID>/route"
```

---

## 4. Audit Chain Verification & PHI Erasure

### Verify `audit_log` hash-chain integrity
```bash
curl -s -H "x-api-key: <API_KEY>" "http://localhost:3000/admin/audit/verify"
```
Expected healthy response: `{ "valid": true, "checked": <N> }`. If `valid: false`, inspect the reported `brokenAtId` and `reason` (`prevHash mismatch` vs `hash mismatch`)—this indicates direct superuser/SQL tampering bypassing the `pipeline_app` role.

### Scrub encrypted PHI for a patient (`patient_ref`)
```bash
curl -s -X DELETE -H "x-api-key: <API_KEY>" "http://localhost:3000/admin/patients/<PATIENT_REF>/pii"
```
This clears encrypted contact fields on `patient_pii` and appends a `patient.pii_erased` record to `audit_log`.

---

## 5. Secret & Key Rotation

### Webhook secrets (`BASK_WEBHOOK_SECRETS`, `CARRIER_WEBHOOK_SECRETS`)
Both accept comma-separated secrets ordered newest-first (any listed secret is accepted):
1. Prepend the new secret: `BASK_WEBHOOK_SECRETS="new_secret,old_secret"`.
2. Restart `api` (`docker compose up -d api`).
3. Update the sender (Bask / carrier) to use `new_secret`.
4. Remove `old_secret` once traffic on the old secret drains, and restart `api`.

### PHI encryption keys (`PHI_ENCRYPTION_KEYS_JSON`, `PHI_ACTIVE_KEY_VERSION`)
Keys are 32-byte base64 strings keyed by integer version:
1. Add the new version to `PHI_ENCRYPTION_KEYS_JSON` while keeping older versions present (e.g. `'{"1":"<old_b64>","2":"<new_b64>"}'`).
2. Set `PHI_ACTIVE_KEY_VERSION=2`.
3. Restart `api` and `worker`. New writes use `v2:...`; existing `v1:...` rows continue to decrypt automatically.
