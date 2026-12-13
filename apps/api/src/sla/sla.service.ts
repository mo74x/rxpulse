import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ORDER_STAGES, OrderStage, STAGE_RANK } from '@pipeline/contracts';
import { Prisma } from '../generated/prisma/client';
import { z } from 'zod';
import { PrismaService } from '../common/prisma/prisma.service';
import { PrometheusService } from '../metrics/prometheus.service';
import { StageFact } from '../orders/order-state-machine';
import { evaluateCompletedSegments, SlaPolicyRule } from './sla-calculator';

const UpsertPolicySchema = z
  .object({
    fromStage: z.enum(ORDER_STAGES),
    toStage: z.enum(ORDER_STAGES),
    pharmacyId: z.string().min(1).nullable().optional(),
    targetSeconds: z.number().int().positive(),
  })
  .refine(
    (d) => STAGE_RANK[d.toStage] === STAGE_RANK[d.fromStage] + 1,
    'Policies must target adjacent stages (e.g., SENT_TO_PHARMACY -> FULFILLED)',
  );

interface PolicyDbRow {
  from_stage: OrderStage;
  to_stage: OrderStage;
  pharmacy_id: string | null;
  target_seconds: number;
}

interface InFlightBreachCandidate {
  order_id: string;
  from_stage: OrderStage;
  to_stage: OrderStage;
  pharmacy_id: string | null;
  target_seconds: number;
  elapsed_seconds: number;
}

@Injectable()
export class SlaService {
  private readonly logger = new Logger(SlaService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly prom: PrometheusService,
  ) {}

  /**
   * Called inside the OrderEventsProcessor transaction whenever a stage fact lands.
   * Records completion-time breaches and resolves any matching in-flight breaches.
   */
  async evaluateOnStageRecorded(
    tx: Prisma.TransactionClient,
    orderId: string,
    landedStage: OrderStage,
    pharmacyId: string | null,
    allFacts: ReadonlyArray<StageFact>,
  ): Promise<void> {
    const policyRows = await tx.$queryRaw<PolicyDbRow[]>`
      SELECT from_stage, to_stage, pharmacy_id, target_seconds
      FROM sla_policies
    `;

    const policies: SlaPolicyRule[] = policyRows.map((r) => ({
      fromStage: r.from_stage,
      toStage: r.to_stage,
      pharmacyId: r.pharmacy_id,
      targetSeconds: r.target_seconds,
    }));

    const segments = evaluateCompletedSegments(landedStage, allFacts, pharmacyId, policies);

    for (const seg of segments) {
      if (seg.breached) {
        await tx.$executeRaw`
          INSERT INTO sla_breaches (
            order_id, from_stage, to_stage, pharmacy_id,
            target_seconds, actual_seconds, derived, resolved_at
          )
          VALUES (
            ${orderId}, ${seg.fromStage}, ${seg.toStage}, ${pharmacyId},
            ${seg.targetSeconds}, ${seg.actualSeconds}, ${seg.derived}, now()
          )
          ON CONFLICT (order_id, from_stage, to_stage)
          DO UPDATE SET
            pharmacy_id = COALESCE(EXCLUDED.pharmacy_id, sla_breaches.pharmacy_id),
            target_seconds = EXCLUDED.target_seconds,
            actual_seconds = EXCLUDED.actual_seconds,
            derived = EXCLUDED.derived,
            resolved_at = now()
        `;

        this.prom.slaBreachesTotal.inc({
          segment: `${seg.fromStage}->${seg.toStage}`,
          pharmacy: pharmacyId ?? 'unassigned',
          mode: 'completed',
        });
      } else {
        // Resolve any previously opened in-flight breach for this segment
        await tx.$executeRaw`
          UPDATE sla_breaches
          SET actual_seconds = ${seg.actualSeconds},
              resolved_at = now()
          WHERE order_id = ${orderId}
            AND from_stage = ${seg.fromStage}
            AND to_stage = ${seg.toStage}
            AND resolved_at IS NULL
        `;
      }
    }

    // If order progressed past an earlier in-flight breach (e.g., skipped stage), resolve it
    const landedRank = STAGE_RANK[landedStage];
    await tx.$executeRaw`
      UPDATE sla_breaches
      SET resolved_at = now()
      WHERE order_id = ${orderId}
        AND resolved_at IS NULL
        AND CASE to_stage
          WHEN 'REVIEWED' THEN 2
          WHEN 'PRESCRIBED' THEN 3
          WHEN 'SENT_TO_PHARMACY' THEN 4
          WHEN 'FULFILLED' THEN 5
          WHEN 'SHIPPED' THEN 6
          WHEN 'DELIVERED' THEN 7
          ELSE 99
        END <= ${landedRank}
    `;
  }

  /**
   * Scans active (non-terminal, non-delivered) orders whose time since last_stage_at
   * exceeds the SLA target for their next expected segment.
   */
  async scanInFlightOrders(): Promise<{ detected: number }> {
    const candidates = await this.prisma.$queryRaw<InFlightBreachCandidate[]>`
      WITH stage_transitions (from_stage, to_stage) AS (
        VALUES
          ('ORDERED', 'REVIEWED'),
          ('REVIEWED', 'PRESCRIBED'),
          ('PRESCRIBED', 'SENT_TO_PHARMACY'),
          ('SENT_TO_PHARMACY', 'FULFILLED'),
          ('FULFILLED', 'SHIPPED'),
          ('SHIPPED', 'DELIVERED')
      )
      SELECT
        o.id AS order_id,
        st.from_stage,
        st.to_stage,
        o.pharmacy_id,
        COALESCE(ph_pol.target_seconds, def_pol.target_seconds)::int AS target_seconds,
        EXTRACT(EPOCH FROM (now() - o.last_stage_at))::int AS elapsed_seconds
      FROM orders o
      JOIN stage_transitions st ON st.from_stage = o.current_stage
      LEFT JOIN sla_policies ph_pol
        ON ph_pol.from_stage = st.from_stage
       AND ph_pol.to_stage = st.to_stage
       AND ph_pol.pharmacy_id = o.pharmacy_id
      LEFT JOIN sla_policies def_pol
        ON def_pol.from_stage = st.from_stage
       AND def_pol.to_stage = st.to_stage
       AND def_pol.pharmacy_id IS NULL
      WHERE o.terminal_status IS NULL
        AND o.current_stage <> 'DELIVERED'
        AND COALESCE(ph_pol.target_seconds, def_pol.target_seconds) IS NOT NULL
        AND EXTRACT(EPOCH FROM (now() - o.last_stage_at)) > COALESCE(ph_pol.target_seconds, def_pol.target_seconds)
    `;

    let detected = 0;
    for (const c of candidates) {
      const inserted = await this.prisma.$queryRaw<Array<{ id: bigint }>>`
        INSERT INTO sla_breaches (
          order_id, from_stage, to_stage, pharmacy_id,
          target_seconds, actual_seconds, derived, resolved_at
        )
        VALUES (
          ${c.order_id}, ${c.from_stage}, ${c.to_stage}, ${c.pharmacy_id},
          ${c.target_seconds}, NULL, false, NULL
        )
        ON CONFLICT (order_id, from_stage, to_stage) DO NOTHING
        RETURNING id
      `;

      if (inserted.length > 0) {
        detected += 1;
        this.prom.slaBreachesTotal.inc({
          segment: `${c.from_stage}->${c.to_stage}`,
          pharmacy: c.pharmacy_id ?? 'unassigned',
          mode: 'in_flight',
        });
        this.logger.warn(
          `In-flight SLA breach detected: orderId=${c.order_id}, segment=${c.from_stage}->${c.to_stage}, pharmacy=${c.pharmacy_id ?? 'none'}, elapsed=${c.elapsed_seconds}s > target=${c.target_seconds}s`,
        );
      }
    }

    return { detected };
  }

  async listBreaches(params: { resolved?: boolean; pharmacyId?: string; limit?: number }) {
    const take = Math.min(Math.max(params.limit ?? 50, 1), 200);
    const rows = await this.prisma.slaBreach.findMany({
      where: {
        ...(params.resolved === true ? { resolvedAt: { not: null } } : {}),
        ...(params.resolved === false ? { resolvedAt: null } : {}),
        ...(params.pharmacyId ? { pharmacyId: params.pharmacyId } : {}),
      },
      orderBy: { detectedAt: 'desc' },
      take,
    });

    return {
      count: rows.length,
      items: rows.map((r) => ({ ...r, id: r.id.toString() })),
    };
  }

  async listPolicies() {
    const items = await this.prisma.slaPolicy.findMany({
      orderBy: [{ fromStage: 'asc' }, { pharmacyId: 'asc' }],
    });
    return { count: items.length, items };
  }

  async upsertPolicy(body: unknown) {
    const parsed = UpsertPolicySchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({ message: 'Invalid SLA policy', issues: parsed.error.issues });
    }

    const { fromStage, toStage, targetSeconds } = parsed.data;
    const pharmacyId = parsed.data.pharmacyId ?? null;

    const rows = await this.prisma.$queryRaw<
      Array<{ id: number; from_stage: string; to_stage: string; pharmacy_id: string | null; target_seconds: number }>
    >`
      INSERT INTO sla_policies (from_stage, to_stage, pharmacy_id, target_seconds)
      VALUES (${fromStage}, ${toStage}, ${pharmacyId}, ${targetSeconds})
      ON CONFLICT (from_stage, to_stage, pharmacy_id)
      DO UPDATE SET target_seconds = EXCLUDED.target_seconds, updated_at = now()
      RETURNING id, from_stage, to_stage, pharmacy_id, target_seconds
    `;

    return rows[0];
  }
}