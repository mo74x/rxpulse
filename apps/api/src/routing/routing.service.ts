import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { AppConfigService } from '../config/app-config.service';
import { PrismaService } from '../common/prisma/prisma.service';
import { PharmacyAdapter } from '../adapters/pharmacy.adapter';
import { AuditService } from '../audit/audit.service';
import { PrometheusService } from '../metrics/prometheus.service';
import { buildRoutingPlan, CandidateRule } from './routing-planner';

interface OrderForRoutingRow {
  id: string;
  pharmacy_id: string | null;
  ship_state: string | null;
  skus: string[];
  terminal_status: string | null;
}

interface RuleJoinRow {
  rule_id: number;
  rule_name: string;
  priority: number;
  ship_state: string | null;
  sku_pattern: string | null;
  required_capability: string | null;
  pharmacy_id: string;
  pharmacy_active: boolean;
  pharmacy_capabilities: string[];
}

interface HealthRow {
  pharmacy_id: string;
  breach_rate_pct: number;
}

@Injectable()
export class RoutingService {
  private readonly logger = new Logger(RoutingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfigService,
    private readonly pharmacyAdapter: PharmacyAdapter,
    private readonly auditService: AuditService,
    private readonly prom: PrometheusService,
  ) {}

  async routeOrder(orderId: string, actor = 'system:router') {
    const orders = await this.prisma.$queryRaw<OrderForRoutingRow[]>`
      SELECT id, pharmacy_id, ship_state, skus, terminal_status
      FROM orders
      WHERE id = ${orderId}
      LIMIT 1
    `;

    if (orders.length === 0) {
      throw new NotFoundException(`Order ${orderId} not found`);
    }

    const order = orders[0];
    if (order.terminal_status) {
      return { routed: false, reason: `order_terminal:${order.terminal_status}`, pharmacyId: order.pharmacy_id };
    }
    if (order.pharmacy_id) {
      return { routed: true, reason: 'already_assigned', pharmacyId: order.pharmacy_id };
    }

    const windowHours = this.config.get('ROUTING_HEALTH_WINDOW_HOURS');
    const thresholdPct = this.config.get('ROUTING_BREACH_THRESHOLD_PCT');
    const maxAttempts = this.config.get('ROUTING_MAX_ATTEMPTS');

    // 1. Load active rules + pharmacy capabilities
    const ruleRows = await this.prisma.$queryRaw<RuleJoinRow[]>`
      SELECT
        r.id AS rule_id,
        r.name AS rule_name,
        r.priority,
        r.ship_state,
        r.sku_pattern,
        r.required_capability,
        r.pharmacy_id,
        p.active AS pharmacy_active,
        p.capabilities AS pharmacy_capabilities
      FROM routing_rules r
      JOIN pharmacies p ON p.id = r.pharmacy_id
      WHERE r.active = true
      ORDER BY r.priority ASC, r.id ASC
    `;

    const rules: CandidateRule[] = ruleRows.map((r) => ({
      ruleId: r.rule_id,
      ruleName: r.rule_name,
      priority: r.priority,
      shipState: r.ship_state,
      skuPattern: r.sku_pattern,
      requiredCapability: r.required_capability,
      pharmacyId: r.pharmacy_id,
      pharmacyActive: r.pharmacy_active,
      pharmacyCapabilities: r.pharmacy_capabilities ?? [],
    }));

    // 2. Compute rolling SLA breach rate per pharmacy over the last N hours
    const healthRows = await this.prisma.$queryRaw<HealthRow[]>`
      WITH recent_orders AS (
        SELECT pharmacy_id, COUNT(*)::numeric AS total_cnt
        FROM orders
        WHERE pharmacy_id IS NOT NULL
          AND created_at >= now() - make_interval(hours => ${windowHours})
        GROUP BY pharmacy_id
      ),
      recent_breaches AS (
        SELECT pharmacy_id, COUNT(DISTINCT order_id)::numeric AS breach_cnt
        FROM sla_breaches
        WHERE pharmacy_id IS NOT NULL
          AND detected_at >= now() - make_interval(hours => ${windowHours})
        GROUP BY pharmacy_id
      )
      SELECT
        ro.pharmacy_id,
        CASE
          WHEN ro.total_cnt = 0 THEN 0
          ELSE ROUND((COALESCE(rb.breach_cnt, 0) / ro.total_cnt) * 100, 2)::double precision
        END AS breach_rate_pct
      FROM recent_orders ro
      LEFT JOIN recent_breaches rb ON rb.pharmacy_id = ro.pharmacy_id
    `;

    const breachMap = new Map<string, number>();
    for (const h of healthRows) {
      breachMap.set(h.pharmacy_id, h.breach_rate_pct);
    }

    const plan = buildRoutingPlan(
      { orderId: order.id, shipState: order.ship_state, skus: order.skus ?? [] },
      rules,
      breachMap,
      thresholdPct,
    );

    // 3. Record explicit 'deprioritized' decisions so the trail explains skipped unhealthy pharmacies
    for (const skipped of plan.deprioritizedSkipped) {
      await this.prisma.$executeRaw`
        INSERT INTO routing_decisions (order_id, rule_id, pharmacy_id, attempt, outcome, reason, breach_rate_pct)
        VALUES (
          ${orderId},
          ${skipped.ruleId},
          ${skipped.pharmacyId},
          0,
          'deprioritized',
          ${`SLA breach rate ${skipped.breachRatePct}% exceeds ${thresholdPct}% threshold over last ${windowHours}h; moved behind healthy candidates`},
          ${skipped.breachRatePct}
        )
      `;
    }

    // 4. Attempt dispatch with failover up to maxAttempts
    const candidatesToTry = plan.orderedCandidates.slice(0, maxAttempts);
    let attemptNum = 0;

    for (const candidate of candidatesToTry) {
      attemptNum += 1;
      const res = await this.pharmacyAdapter.submitOrder({
        orderId,
        pharmacyId: candidate.pharmacyId,
        shipState: order.ship_state,
        skus: order.skus ?? [],
      });

      if (res.accepted) {
        const reason = `Matched rule "${candidate.ruleName}" (priority=${candidate.priority}, breachRate=${candidate.breachRatePct}%, ref=${res.externalRxRef})`;

        await this.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orderId}))`;

          await tx.$executeRaw`
            INSERT INTO routing_decisions (order_id, rule_id, pharmacy_id, attempt, outcome, reason, breach_rate_pct)
            VALUES (
              ${orderId},
              ${candidate.ruleId},
              ${candidate.pharmacyId},
              ${attemptNum},
              'assigned',
              ${reason},
              ${candidate.breachRatePct}
            )
          `;

          await tx.$executeRaw`
            UPDATE orders
            SET pharmacy_id = COALESCE(pharmacy_id, ${candidate.pharmacyId}),
                updated_at = now()
            WHERE id = ${orderId}
          `;
        });

        this.prom.routingDecisionsTotal.inc({ pharmacy: candidate.pharmacyId, outcome: 'assigned' });
        await this.auditService.record({
          actor,
          action: 'order.routed',
          resource: `order:${orderId}`,
          metadata: {
            pharmacyId: candidate.pharmacyId,
            ruleId: candidate.ruleId,
            attempt: attemptNum,
            breachRatePct: candidate.breachRatePct,
          },
        });

        return {
          routed: true,
          pharmacyId: candidate.pharmacyId,
          attempt: attemptNum,
          externalRxRef: res.externalRxRef,
        };
      }

      // Candidate rejected or timed out -> log failure and failover to next candidate
      const failOutcome = res.code === 'TIMEOUT' ? 'timeout' : 'rejected';
      await this.prisma.$executeRaw`
        INSERT INTO routing_decisions (order_id, rule_id, pharmacy_id, attempt, outcome, reason, breach_rate_pct)
        VALUES (
          ${orderId},
          ${candidate.ruleId},
          ${candidate.pharmacyId},
          ${attemptNum},
          ${failOutcome},
          ${res.reason},
          ${candidate.breachRatePct}
        )
      `;
      this.prom.routingDecisionsTotal.inc({ pharmacy: candidate.pharmacyId, outcome: failOutcome });
    }

    this.logger.error(`All routing attempts exhausted for order ${orderId} (attempts=${attemptNum})`);
    await this.auditService.record({
      actor,
      action: 'routing.exhausted',
      resource: `order:${orderId}`,
      metadata: { attempts: attemptNum },
    });

    return { routed: false, reason: 'candidates_exhausted', attempts: attemptNum };
  }

  async getDecisionTrail(orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, pharmacyId: true, shipState: true, skus: true, currentStage: true },
    });

    if (!order) {
      throw new NotFoundException(`Order ${orderId} not found`);
    }

    const decisions = await this.prisma.routingDecision.findMany({
      where: { orderId },
      orderBy: { id: 'asc' },
      include: {
        rule: { select: { name: true, priority: true } },
      },
    });

    return {
      orderId: order.id,
      assignedPharmacyId: order.pharmacyId,
      shipState: order.shipState?.trim() ?? null,
      skus: order.skus,
      currentStage: order.currentStage,
      decisionCount: decisions.length,
      decisions: decisions.map((d) => ({
        id: d.id.toString(),
        attempt: d.attempt,
        pharmacyId: d.pharmacyId,
        ruleId: d.ruleId,
        ruleName: d.rule?.name ?? null,
        priority: d.rule?.priority ?? null,
        outcome: d.outcome,
        breachRatePct: d.breachRatePct,
        reason: d.reason,
        at: d.at,
      })),
    };
  }
}