import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';
import { PrismaService } from '../common/prisma/prisma.service';
import {
  NOTIFICATIONS_QUEUE,
  ORDER_EVENTS_QUEUE,
  SLA_SCANNER_QUEUE,
} from '../workers/queue.constants';

@Injectable()
export class PrometheusService {
  readonly registry: Registry;

  readonly webhookRequestsTotal: Counter<'source' | 'result'>;
  readonly webhookIngestDurationSeconds: Histogram<'source'>;
  readonly eventProcessingDurationSeconds: Histogram<'event_type'>;
  readonly eventsDeadTotal: Counter<'source'>;
  readonly slaBreachesTotal: Counter<'segment' | 'pharmacy' | 'mode'>;
  readonly sideEffectTotal: Counter<'channel' | 'status'>;
  readonly routingDecisionsTotal: Counter<'pharmacy' | 'outcome'>;

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(ORDER_EVENTS_QUEUE) private readonly orderEventsQueue: Queue,
    @InjectQueue(NOTIFICATIONS_QUEUE) private readonly notificationsQueue: Queue,
    @InjectQueue(SLA_SCANNER_QUEUE) private readonly slaScannerQueue: Queue,
  ) {
    this.registry = new Registry();
    this.registry.setDefaultLabels({ service: 'telehealth-order-pipeline' });
    collectDefaultMetrics({ register: this.registry });

    this.webhookRequestsTotal = new Counter({
      name: 'webhook_requests_total',
      help: 'Total inbound webhook requests partitioned by source and outcome',
      labelNames: ['source', 'result'],
      registers: [this.registry],
    });

    this.webhookIngestDurationSeconds = new Histogram({
      name: 'webhook_ingest_duration_seconds',
      help: 'Webhook HTTP ingress latency in seconds',
      labelNames: ['source'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
      registers: [this.registry],
    });

    this.eventProcessingDurationSeconds = new Histogram({
      name: 'event_processing_duration_seconds',
      help: 'Order event worker transaction and processing duration in seconds',
      labelNames: ['event_type'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
      registers: [this.registry],
    });

    this.eventsDeadTotal = new Counter({
      name: 'events_dead_total',
      help: 'Total order events transitioned to dead-letter status',
      labelNames: ['source'],
      registers: [this.registry],
    });

    this.slaBreachesTotal = new Counter({
      name: 'sla_breaches_total',
      help: 'Total SLA breaches detected (completed or in-flight)',
      labelNames: ['segment', 'pharmacy', 'mode'],
      registers: [this.registry],
    });

    this.sideEffectTotal = new Counter({
      name: 'side_effect_total',
      help: 'Total outbound side-effect notification attempts by channel and status',
      labelNames: ['channel', 'status'],
      registers: [this.registry],
    });

    this.routingDecisionsTotal = new Counter({
      name: 'routing_decisions_total',
      help: 'Total pharmacy routing decisions by pharmacy and outcome',
      labelNames: ['pharmacy', 'outcome'],
      registers: [this.registry],
    });

    const queues: Array<{ name: string; queue: Queue }> = [
      { name: ORDER_EVENTS_QUEUE, queue: this.orderEventsQueue },
      { name: NOTIFICATIONS_QUEUE, queue: this.notificationsQueue },
      { name: SLA_SCANNER_QUEUE, queue: this.slaScannerQueue },
    ];

    // On-scrape async collectors for BullMQ queue depth, active, and failed counts
    const queueDepth = new Gauge({
      name: 'queue_depth',
      help: 'Current waiting + delayed jobs per BullMQ queue',
      labelNames: ['queue'],
      registers: [this.registry],
      async collect() {
        for (const { name, queue } of queues) {
          const counts = await queue.getJobCounts('waiting', 'delayed');
          queueDepth.set({ queue: name }, (counts.waiting ?? 0) + (counts.delayed ?? 0));
        }
      },
    });

    const queueActive = new Gauge({
      name: 'queue_active',
      help: 'Currently active jobs per BullMQ queue',
      labelNames: ['queue'],
      registers: [this.registry],
      async collect() {
        for (const { name, queue } of queues) {
          const counts = await queue.getJobCounts('active');
          queueActive.set({ queue: name }, counts.active ?? 0);
        }
      },
    });

    const queueFailed = new Gauge({
      name: 'queue_failed_total',
      help: 'Current failed jobs retained per BullMQ queue',
      labelNames: ['queue'],
      registers: [this.registry],
      async collect() {
        for (const { name, queue } of queues) {
          const counts = await queue.getJobCounts('failed');
          queueFailed.set({ queue: name }, counts.failed ?? 0);
        }
      },
    });

    const stuckOrdersGauge = new Gauge({
      name: 'stuck_orders_current',
      help: 'Current count of active in-flight orders past their SLA target',
      registers: [this.registry],
      async collect() {
        const rows = await prisma.$queryRaw<Array<{ cnt: bigint }>>`
          SELECT COUNT(DISTINCT b.order_id)::bigint AS cnt
          FROM sla_breaches b
          JOIN orders o ON o.id = b.order_id
          WHERE b.resolved_at IS NULL
            AND o.terminal_status IS NULL
            AND o.current_stage <> 'DELIVERED'
        `;
        stuckOrdersGauge.set(Number(rows[0]?.cnt ?? 0));
      },
    });
  }

  getContentType(): string {
    return this.registry.contentType;
  }

  async scrape(): Promise<string> {
    return this.registry.metrics();
  }
}