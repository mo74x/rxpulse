import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { OrderStage } from '@pipeline/contracts';
import { AppConfigService } from '../config/app-config.service';
import { PrismaService } from '../common/prisma/prisma.service';
import {
  NOTIFICATIONS_QUEUE,
  NotificationChannel,
  NotificationJobData,
} from './queue.constants';

interface PendingSideEffectRow {
  order_id: string;
  stage: OrderStage;
  channel: NotificationChannel;
}

@Injectable()
export class OutboxSweeperService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxSweeperService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfigService,
    @InjectQueue(NOTIFICATIONS_QUEUE)
    private readonly notificationsQueue: Queue<NotificationJobData>,
  ) {}

  onModuleInit() {
    const intervalMs = this.config.get('SWEEPER_INTERVAL_MS');
    // Run one quick recovery pass 3s after boot to drain any rows orphaned before restart
    setTimeout(() => void this.sweep(), 3000).unref();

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
      // Uses partial index idx_side_effect_pending (WHERE status = 'pending')
      const pending = await this.prisma.$queryRaw<PendingSideEffectRow[]>`
        SELECT order_id, stage, channel
        FROM side_effect_log
        WHERE status = 'pending'
          AND created_at < now() - interval '15 seconds'
        ORDER BY created_at ASC
        LIMIT 200
      `;

      for (const row of pending) {
        const jobId = `${row.order_id}_${row.stage}_${row.channel}`;
        await this.notificationsQueue.add(
          'send-notification',
          {
            orderId: row.order_id,
            stage: row.stage,
            channel: row.channel,
          },
          {
            jobId,
            attempts: 5,
            backoff: { type: 'exponential', delay: 2000 },
            removeOnComplete: { age: 3600, count: 1000 },
            removeOnFail: false,
          },
        );
      }

      if (pending.length > 0) {
        this.logger.log(`Outbox sweeper enqueued ${pending.length} pending side_effect_log rows`);
      }
      return pending.length;
    } catch (err) {
      this.logger.error(`Outbox sweeper error: ${(err as Error).message}`);
      return 0;
    } finally {
      this.running = false;
    }
  }
}