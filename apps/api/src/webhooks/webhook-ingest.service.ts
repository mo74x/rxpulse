import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { WebhookEnvelopeSchema, WebhookSource } from '@pipeline/contracts';
import { PrismaService } from '../common/prisma/prisma.service';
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
    @InjectQueue(ORDER_EVENTS_QUEUE)
    private readonly orderEventsQueue: Queue<OrderEventJobData>,
  ) {}

  async ingest(
    source: WebhookSource,
    headers: Record<string, string | string[] | undefined>,
    body: unknown,
  ): Promise<IngestResult> {
    const parsed = WebhookEnvelopeSchema.safeParse(body);
    if (!parsed.success) {
      // Log only field paths/codes (never raw payload values that may contain PHI)
      const issues = parsed.error.issues.map((i) => `${i.path.join('.')}:${i.code}`).join(', ');
      this.logger.warn(`Rejected invalid webhook payload (${source}): ${issues}`);
      throw new BadRequestException({ message: 'Invalid webhook payload', issues: parsed.error.issues });
    }

    const payload = parsed.data;
    const eventId = resolveEventId(source, headers, payload);
    const orderId = payload.data.id;

    // Persist raw event as the idempotency barrier
    const inserted = await this.prisma.$queryRaw<Array<{ id: bigint; status: string }>>`
      INSERT INTO raw_events (source, event_id, event_type, order_id, occurred_at, payload, status)
      VALUES (
        ${source},
        ${eventId},
        ${payload.event},
        ${orderId},
        ${payload.occurred_at}::timestamptz,
        ${JSON.stringify(payload)}::jsonb,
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
      // Conflict path: check if a previous attempt crashed before enqueuing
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
        // Already processing, processed, dead, or ignored -> safe no-op
        return { received: true, duplicate: true, eventId };
      }

      // Row is still 'received' -> re-enqueue to recover from a prior Redis/enqueue failure
      rawEventId = existing[0].id;
      isDuplicate = true;
    }

    // Enqueue into BullMQ (jobId must not contain ':' in BullMQ)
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

    return { received: true, duplicate: isDuplicate, eventId };
  }
}