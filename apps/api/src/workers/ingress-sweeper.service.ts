import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { WebhookSource } from '@pipeline/contracts';
import { AppConfigService } from '../config/app-config.service';
import { PrismaService } from '../common/prisma/prisma.service';
import { ORDER_EVENTS_QUEUE, OrderEventJobData } from './queue.constants';

interface StuckEventRow {
  id: bigint;
  source: string;
  event_id: string;
  order_id: string;
}

@Injectable()
export class IngressSweeperService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(IngressSweeperService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfigService,
    @InjectQueue(ORDER_EVENTS_QUEUE)
    private readonly orderEventsQueue: Queue<OrderEventJobData>,
  ) {}

  onModuleInit() {
    const intervalMs = this.config.get('SWEEPER_INTERVAL_MS');
    this.timer = setInterval(() => {
      void this.sweep();
    }, intervalMs);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async sweep(): Promise<number> {
    if (this.running) return 0;
    this.running = true;

    try {
      const stuck = await this.prisma.$queryRaw<StuckEventRow[]>`
        SELECT id, source, event_id, order_id
        FROM raw_events
        WHERE status = 'received'
          AND received_at < now() - interval '30 seconds'
        ORDER BY received_at ASC
        LIMIT 100
      `;

      for (const row of stuck) {
        const jobId = `${row.source}_${row.event_id}`;
        await this.orderEventsQueue.add(
          'process-order-event',
          {
            rawEventId: row.id.toString(),
            source: row.source as WebhookSource,
            eventId: row.event_id,
            orderId: row.order_id,
          },
          {
            jobId,
            attempts: 5,
            backoff: { type: 'exponential', delay: 1000 },
            removeOnComplete: { age: 3600, count: 1000 },
            removeOnFail: false,
          },
        );
      }

      if (stuck.length > 0) {
        this.logger.warn(`Ingress sweeper re-enqueued ${stuck.length} stuck raw_events`);
      }
      return stuck.length;
    } catch (err) {
      this.logger.error(`Ingress sweeper error: ${(err as Error).message}`);
      return 0;
    } finally {
      this.running = false;
    }
  }
}