import { createHash } from 'crypto';
import { WebhookEnvelope } from '@pipeline/contracts';

export function resolveEventId(
  source: string,
  headers: Record<string, string | string[] | undefined>,
  payload: WebhookEnvelope,
): string {
  // 1. Explicit transport delivery header
  const headerId = headers['x-delivery-id'] ?? headers['x-event-id'];
  if (typeof headerId === 'string' && headerId.trim().length > 0) {
    return headerId.trim();
  }

  // 2. Explicit envelope ID
  if (payload.id && payload.id.trim().length > 0) {
    return payload.id.trim();
  }

  // 3. Deterministic content fingerprint (normalizes timestamp to UTC ISO ms)
  const normalizedTime = new Date(payload.occurred_at).toISOString();
  const status = (payload.data.status ?? '').toLowerCase();
  const canonical = `${source}|${payload.event}|${payload.data.id}|${status}|${normalizedTime}`;

  return `gen_${createHash('sha256').update(canonical).digest('hex').slice(0, 32)}`;
}