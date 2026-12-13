# ADR 0005: Raw Event Retention, Field-Level PHI Encryption, and Erasure Trade-Offs

- **Status:** Accepted
- **Date:** 2026-12-13

## Context

Retaining raw webhook payloads in `raw_events` is essential for debugging, dead-letter replay (`POST /admin/events/:id/replay`), and schema evolution. However, raw payloads carry patient identifiers (`email`, `phone`, `full_name`), creating tension between **replayability/auditability** and **PHI minimization / right-to-erasure**.

## Decision

1. **Encrypt PHI before persistence:** [`WebhookIngestService`](../../apps/api/src/webhooks/webhook-ingest.service.ts) calls `PhiCryptoService.encryptEnvelopePhi` (AES-256-GCM with versioned keys `v<n>:<iv>:<tag>:<ciphertext>`) before writing `raw_events.payload`.
2. **Isolate direct identifiers in `patient_pii`:** `orders` and `side_effect_log` store only the pseudonymous `patient_ref`. Plaintext PHI is never stored unencrypted in PostgreSQL or written to logs (`RedactingLoggerService`).
3. **Separate audit trail from PHI:** `audit_log` records `order:<id>` and `patientRef` without storing email/phone/name, and is append-only (`REVOKE UPDATE, DELETE, TRUNCATE` from `pipeline_app`, SHA-256 hash-chained).
4. **Support targeted PHI erasure:** `DELETE /admin/patients/:patientRef/pii` (via [`AuditController`](../../apps/api/src/audit/audit.controller.ts)) scrubs `email_enc`, `phone_enc`, and `full_name_enc` on `patient_pii` (or deletes/nulls encrypted fields) and writes a `patient.pii_erased` audit record.

## Consequences

### Pros
- **Dead-letter replay works cleanly** without storing plaintext PHI in `raw_events.payload`.
- **Key rotation ready:** `PHI_ENCRYPTION_KEYS_JSON` supports multiple key versions concurrently so historical `raw_events` and `patient_pii` rows remain decryptable during rotation.

### Trade-offs
- **Erasure completeness vs. `raw_events` replay:** Scrubbing `patient_pii` removes the canonical patient record, while `raw_events.payload` still holds AES-256-GCM ciphertext unless a scheduled retention/purge job also scrubs or drops aged `raw_events` rows (or per-patient keys are crypto-shredded).
- **Unbounded `raw_events` growth:** In production, `raw_events` should be monthly range-partitioned with a retention window (e.g., 30–90 days for processed payloads) after which old partitions are archived or dropped.

## References
- [`apps/api/src/common/crypto/phi-crypto.service.ts`](../../apps/api/src/common/crypto/phi-crypto.service.ts)
- [`apps/api/src/common/logger/redacting-logger.service.ts`](../../apps/api/src/common/logger/redacting-logger.service.ts)
- [`apps/api/src/audit/audit.service.ts`](../../apps/api/src/audit/audit.service.ts)
- [`docker/postgres/init-roles.sql`](../../docker/postgres/init-roles.sql)
