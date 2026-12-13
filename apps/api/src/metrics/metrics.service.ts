import { Injectable } from '@nestjs/common';
import { SLA_SEGMENTS } from '@pipeline/contracts';
import { PrismaService } from '../common/prisma/prisma.service';

interface SegmentPercentileRow {
  sample_count: bigint;
  p50_seconds: number | null;
  p90_seconds: number | null;
  p95_seconds: number | null;
  avg_seconds: number | null;
}

interface PharmacyStatsRow {
  pharmacy_id: string;
  pharmacy_name: string;
  total_orders: bigint;
  delivered_orders: bigint;
  avg_fulfill_seconds: number | null;
  p95_fulfill_seconds: number | null;
  breached_orders: bigint;
  breach_rate_pct: number;
}

interface StateVolumeRow {
  ship_state: string;
  order_count: bigint;
}

@Injectable()
export class MetricsService {
  constructor(private readonly prisma: PrismaService) {}

  private parseRange(from?: string, to?: string) {
    const toDate = to ? new Date(to) : new Date();
    const fromDate = from ? new Date(from) : new Date(toDate.getTime() - 30 * 24 * 3600 * 1000);
    return { fromDate, toDate };
  }

  async getStagePercentiles(params: { from?: string; to?: string; pharmacyId?: string }) {
    const { fromDate, toDate } = this.parseRange(params.from, params.to);
    const pharmacyId = params.pharmacyId ?? null;

    const segments = [];
    for (const seg of SLA_SEGMENTS) {
      const rows = await this.prisma.$queryRaw<SegmentPercentileRow[]>`
        SELECT
          COUNT(*)::bigint AS sample_count,
          percentile_cont(0.50) WITHIN GROUP (ORDER BY secs) AS p50_seconds,
          percentile_cont(0.90) WITHIN GROUP (ORDER BY secs) AS p90_seconds,
          percentile_cont(0.95) WITHIN GROUP (ORDER BY secs) AS p95_seconds,
          AVG(secs) AS avg_seconds
        FROM (
          SELECT EXTRACT(EPOCH FROM (b.occurred_at - a.occurred_at)) AS secs
          FROM order_stage_events a
          JOIN order_stage_events b ON a.order_id = b.order_id
          JOIN orders o ON o.id = a.order_id
          WHERE a.stage = ${seg.from}
            AND b.stage = ${seg.to}
            AND b.occurred_at BETWEEN ${fromDate} AND ${toDate}
            AND (${pharmacyId}::text IS NULL OR o.pharmacy_id = ${pharmacyId})
        ) t
        WHERE secs >= 0
      `;

      const row = rows[0];
      segments.push({
        fromStage: seg.from,
        toStage: seg.to,
        sampleCount: Number(row?.sample_count ?? 0),
        p50Seconds: row?.p50_seconds !== null ? Math.round(row.p50_seconds) : null,
        p90Seconds: row?.p90_seconds !== null ? Math.round(row.p90_seconds) : null,
        p95Seconds: row?.p95_seconds !== null ? Math.round(row.p95_seconds) : null,
        avgSeconds: row?.avg_seconds !== null ? Math.round(row.avg_seconds) : null,
      });
    }

    return {
      window: { from: fromDate.toISOString(), to: toDate.toISOString() },
      pharmacyId,
      segments,
    };
  }

  async getPharmacyPerformance(params: { from?: string; to?: string }) {
    const { fromDate, toDate } = this.parseRange(params.from, params.to);

    const rows = await this.prisma.$queryRaw<PharmacyStatsRow[]>`
      WITH order_fulfill AS (
        SELECT
          o.id AS order_id,
          o.pharmacy_id,
          o.current_stage,
          EXTRACT(EPOCH FROM (f.occurred_at - s.occurred_at)) AS fulfill_secs
        FROM orders o
        LEFT JOIN order_stage_events s ON s.order_id = o.id AND s.stage = 'SENT_TO_PHARMACY'
        LEFT JOIN order_stage_events f ON f.order_id = o.id AND f.stage = 'FULFILLED'
        WHERE o.pharmacy_id IS NOT NULL
          AND o.created_at BETWEEN ${fromDate} AND ${toDate}
      ),
      pharmacy_breaches AS (
        SELECT pharmacy_id, COUNT(DISTINCT order_id)::bigint AS breached_orders
        FROM sla_breaches
        WHERE pharmacy_id IS NOT NULL
          AND detected_at BETWEEN ${fromDate} AND ${toDate}
        GROUP BY pharmacy_id
      )
      SELECT
        p.id AS pharmacy_id,
        p.name AS pharmacy_name,
        COUNT(of.order_id)::bigint AS total_orders,
        COUNT(of.order_id) FILTER (WHERE of.current_stage = 'DELIVERED')::bigint AS delivered_orders,
        AVG(of.fulfill_secs) FILTER (WHERE of.fulfill_secs >= 0) AS avg_fulfill_seconds,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY of.fulfill_secs)
          FILTER (WHERE of.fulfill_secs >= 0) AS p95_fulfill_seconds,
        COALESCE(pb.breached_orders, 0)::bigint AS breached_orders,
        CASE
          WHEN COUNT(of.order_id) = 0 THEN 0
          ELSE ROUND((COALESCE(pb.breached_orders, 0)::numeric / COUNT(of.order_id)::numeric) * 100, 2)::double precision
        END AS breach_rate_pct
      FROM pharmacies p
      LEFT JOIN order_fulfill of ON of.pharmacy_id = p.id
      LEFT JOIN pharmacy_breaches pb ON pb.pharmacy_id = p.id
      GROUP BY p.id, p.name, pb.breached_orders
      ORDER BY breach_rate_pct DESC, total_orders DESC
    `;

    return {
      window: { from: fromDate.toISOString(), to: toDate.toISOString() },
      pharmacies: rows.map((r) => ({
        pharmacyId: r.pharmacy_id,
        pharmacyName: r.pharmacy_name,
        totalOrders: Number(r.total_orders),
        deliveredOrders: Number(r.delivered_orders),
        avgFulfillSeconds: r.avg_fulfill_seconds !== null ? Math.round(r.avg_fulfill_seconds) : null,
        p95FulfillSeconds: r.p95_fulfill_seconds !== null ? Math.round(r.p95_fulfill_seconds) : null,
        breachedOrders: Number(r.breached_orders),
        breachRatePct: r.breach_rate_pct,
      })),
    };
  }

  async getOrdersByState(params: { from?: string; to?: string }) {
    const { fromDate, toDate } = this.parseRange(params.from, params.to);

    const rows = await this.prisma.$queryRaw<StateVolumeRow[]>`
      SELECT
        COALESCE(TRIM(ship_state), 'UNKNOWN') AS ship_state,
        COUNT(*)::bigint AS order_count
      FROM orders
      WHERE created_at BETWEEN ${fromDate} AND ${toDate}
      GROUP BY 1
      ORDER BY order_count DESC, ship_state ASC
    `;

    return {
      window: { from: fromDate.toISOString(), to: toDate.toISOString() },
      states: rows.map((r) => ({
        state: r.ship_state,
        orderCount: Number(r.order_count),
      })),
    };
  }
}