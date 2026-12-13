import { createHash } from 'crypto';

export interface AuditHashInput {
  atIso: string;
  actor: string;
  action: string;
  resource: string;
  metadata: Record<string, unknown>;
}

/**
 * Recursively sorts object keys so JSON serialization is 100% deterministic
 * across Node.js and PostgreSQL JSONB round-trips.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function computeAuditHash(prevHash: string, entry: AuditHashInput): string {
  const payload = `${prevHash}|${canonicalJson(entry)}`;
  return createHash('sha256').update(payload).digest('hex');
}