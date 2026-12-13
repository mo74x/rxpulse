import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { WebhookEnvelopeSchema, WebhookSource } from '@pipeline/contracts';
import { PrismaService } from '../common/prisma/prisma.service';
import { PhiCryptoService } from '../common/crypto/phi-crypto.service';
import { AuditService } from '../audit/audit.service';
import { PrometheusService } from '../metrics/prometheus.service';
import { ORDER_EVENTS_QUEUE, OrderEventJobData } from '../workers/queue.constants';
import { resolveEventId } from './resolve-event-id';

export interface IngestResult {
  received: true;
  duplicate: boolean;
  eventId: string;
}

@Injectable()
export class WebhookIngestService {
  private readonly logger = new Logger(WebhookIngestService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly phiCrypto: PhiCryptoService,
    private readonly auditService: AuditService,
    private readonly prom: PrometheusService,
    @InjectQueue(ORDER_EVENTS_QUEUE)
    private readonly orderEventsQueue: Queue<OrderEventJobData>,
  ) {}

  async ingest(
    source: WebhookSource,
    headers: Record<string, string | string[] | undefined>,
    body: unknown,
  ): Promise<IngestResult> {
    const endTimer = this.prom.webhookIngestDurationSeconds.startTimer({ source });
    try {
      const parsed = WebhookEnvelopeSchema.safeParse(body);
      if (!parsed.success) {
        this.prom.webhookRequestsTotal.inc({ source, result: 'invalid_payload' });
        const issues = parsed.error.issues.map((i) => `${i.path.join('.')}:${i.code}`).join(', ');
        this.logger.warn(`Rejected invalid webhook payload (${source}): ${issues}`);
        throw new BadRequestException({ message: 'Invalid webhook payload', issues: parsed.error.issues });
      }

      const payload = parsed.data;
      const eventId = resolveEventId(source, headers, payload);
      const orderId = payload.data.id;

      // Encrypt direct patient identifiers BEFORE writing to PostgreSQL
      const encryptedPayload = this.phiCrypto.encryptEnvelopePhi(payload);

      const inserted = await this.prisma.$queryRaw<Array<{ id: bigint; status: string }>>`
        INSERT INTO raw_events (source, event_id, event_type, order_id, occurred_at, payload, status)
        VALUES (
          ${source},
          ${eventId},
          ${payload.event},
          ${orderId},
          ${payload.occurred_at}::timestamptz,
          ${JSON.stringify(encryptedPayload)}::jsonb,
          'received'
        )
        ON CONFLICT (source, event_id) DO NOTHING
        RETURNING id, status
      `;

      let rawEventId: bigint;
      let isDuplicate = false;

      if (inserted.length > 0) {
        rawEventId = inserted[0].id;
      } else {
        const existing = await this.prisma.$queryRaw<Array<{ id: bigint; status: string }>>`
          SELECT id, status
          FROM raw_events
          WHERE source = ${source} AND event_id = ${eventId}
          LIMIT 1
        `;

        if (existing.length === 0) {
          throw new Error(`Conflict on (${source}, ${eventId}) but row not found`);
        }
        if (existing[0].status !== 'received') {
          this.prom.webhookRequestsTotal.inc({ source, result: 'duplicate' });
          return { received: true, duplicate: true, eventId };
        }

        rawEventId = existing[0].id;
        isDuplicate = true;
      }

      const jobId = `${source}_${eventId}`;
      await this.orderEventsQueue.add(
        'process-order-event',
        {
          rawEventId: rawEventId.toString(),
          source,
          eventId,
          orderId,
        },
        {
          jobId,
          attempts: 5,
          backoff: { type: 'exponential', delay: 1000 },
          removeOnComplete: { age: 3600, count: 1000 },
          removeOnFail: false,
        },
      );

      if (!isDuplicate) {
        await this.auditService.record({
          actor: `webhook:${source}`,
          action: 'event.received',
          resource: `order:${orderId}`,
          metadata: { eventId, eventType: payload.event, rawEventId: rawEventId.toString() },
        });
      }

      this.prom.webhookRequestsTotal.inc({
        source,
        result: isDuplicate ? 'duplicate' : 'accepted',
      });
      return { received: true, duplicate: isDuplicate, eventId };
    } finally {
      endTimer();
    }
  }
}