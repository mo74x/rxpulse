import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import { computeAuditHash } from './audit-hash';

export interface RecordAuditParams {
  actor: string;
  action: string;
  resource: string;
  metadata?: Record<string, unknown>;
}

interface AuditRow {
  id: bigint;
  at: Date;
  actor: string;
  action: string;
  resource: string;
  metadata: Record<string, unknown>;
  prev_hash: string;
  hash: string;
}

@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Appends a hash-chained audit entry inside a serialized transaction so
   * concurrent writers never fork prev_hash.
   */
  async record(params: RecordAuditParams): Promise<{ id: string; hash: string }> {
    const metadata = params.metadata ?? {};
    const at = new Date();
    const atIso = at.toISOString();

    return this.prisma.$transaction(async (tx) => {
      // Serialize chain tip reads/writes
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('audit_log_chain'))`;

      const latest = await tx.$queryRaw<Array<{ hash: string }>>`
        SELECT hash
        FROM audit_log
        ORDER BY id DESC
        LIMIT 1
      `;

      const prevHash = latest[0]?.hash ?? 'GENESIS';
      const hash = computeAuditHash(prevHash, {
        atIso,
        actor: params.actor,
        action: params.action,
        resource: params.resource,
        metadata,
      });

      const inserted = await tx.$queryRaw<Array<{ id: bigint }>>`
        INSERT INTO audit_log (at, actor, action, resource, metadata, prev_hash, hash)
        VALUES (
          ${atIso}::timestamptz,
          ${params.actor},
          ${params.action},
          ${params.resource},
          ${JSON.stringify(metadata)}::jsonb,
          ${prevHash},
          ${hash}
        )
        RETURNING id
      `;

      return { id: inserted[0].id.toString(), hash };
    });
  }

  /**
   * Walks the entire audit_log chain in batches and verifies both prev_hash linkage
   * and SHA-256 content integrity for every row.
   */
  async verifyChain(): Promise<{
    valid: boolean;
    totalChecked: number;
    brokenAtId?: string;
    reason?: string;
  }> {
    const batchSize = 500;
    let lastId = BigInt(0);
    let expectedPrevHash = 'GENESIS';
    let totalChecked = 0;

    while (true) {
      const rows = await this.prisma.$queryRaw<AuditRow[]>`
        SELECT id, at, actor, action, resource, metadata, prev_hash, hash
        FROM audit_log
        WHERE id > ${lastId}
        ORDER BY id ASC
        LIMIT ${batchSize}
      `;

      if (rows.length === 0) break;

      for (const row of rows) {
        totalChecked += 1;

        if (row.prev_hash !== expectedPrevHash) {
          return {
            valid: false,
            totalChecked,
            brokenAtId: row.id.toString(),
            reason: `prev_hash mismatch (expected ${expectedPrevHash.slice(0, 12)}..., got ${row.prev_hash.slice(0, 12)}...)`,
          };
        }

        const expectedHash = computeAuditHash(row.prev_hash, {
          atIso: row.at.toISOString(),
          actor: row.actor,
          action: row.action,
          resource: row.resource,
          metadata: (row.metadata ?? {}) as Record<string, unknown>,
        });

        if (row.hash !== expectedHash) {
          return {
            valid: false,
            totalChecked,
            brokenAtId: row.id.toString(),
            reason: 'Row content hash mismatch (tampering detected)',
          };
        }

        expectedPrevHash = row.hash;
        lastId = row.id;
      }
    }

    return { valid: true, totalChecked };
  }

  async listRecent(limit = 50, resource?: string) {
    const take = Math.min(Math.max(limit, 1), 200);
    const rows = await this.prisma.auditLog.findMany({
      where: resource ? { resource } : undefined,
      orderBy: { id: 'desc' },
      take,
    });

    return {
      count: rows.length,
      items: rows.map((r) => ({ ...r, id: r.id.toString() })),
    };
  }

  /**
   * PHI erasure (right-to-erasure / retention purge):
   * Scrubs encrypted PII columns in-place so operational order/SLA referential
   * integrity remains intact while direct patient identifiers are permanently destroyed.
   */
  async erasePatientPii(patientRef: string, actor: string) {
    const existing = await this.prisma.patientPii.findUnique({ where: { patientRef } });
    if (!existing) {
      throw new NotFoundException(`Patient ${patientRef} not found`);
    }

    await this.prisma.patientPii.update({
      where: { patientRef },
      data: { emailEnc: null, phoneEnc: null, fullNameEnc: null },
    });

    await this.record({
      actor,
      action: 'patient.pii_erased',
      resource: `patient:${patientRef}`,
      metadata: { method: 'in_place_scrub' },
    });

    return { erased: true, patientRef };
  }
}