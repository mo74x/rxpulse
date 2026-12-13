import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { PrismaService } from '../common/prisma/prisma.service';
import { EmailAdapter } from '../adapters/email.adapter';
import { SmsAdapter } from '../adapters/sms.adapter';
import { CrmAdapter } from '../adapters/crm.adapter';
import { NotificationAdapter } from '../adapters/notification-adapter.interface';
import { PrometheusService } from '../metrics/prometheus.service';
import {
  NOTIFICATIONS_QUEUE,
  NotificationChannel,
  NotificationJobData,
} from './queue.constants';

interface SideEffectRow {
  status: string;
}

interface OrderContextRow {
  patient_ref: string;
  pharmacy_id: string | null;
}

@Processor(NOTIFICATIONS_QUEUE, {
  concurrency: 10,
  // Global Redis-backed rate limit: max 50 outbound notifications per second
  limiter: { max: 50, duration: 1000 },
})
export class NotificationsProcessor extends WorkerHost {
  private readonly logger = new Logger(NotificationsProcessor.name);
  private readonly adapters: Record<NotificationChannel, NotificationAdapter>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly prom: PrometheusService,
    emailAdapter: EmailAdapter,
    smsAdapter: SmsAdapter,
    crmAdapter: CrmAdapter,
  ) {
    super();
    this.adapters = {
      email: emailAdapter,
      sms: smsAdapter,
      crm: crmAdapter,
    };
  }

  async process(job: Job<NotificationJobData>): Promise<{ outcome: string }> {
    const { orderId, stage, channel } = job.data;

    // 1. Idempotency barrier: never send twice even if a job is re-enqueued or retried after commit
    const rows = await this.prisma.$queryRaw<SideEffectRow[]>`
      SELECT status
      FROM side_effect_log
      WHERE order_id = ${orderId} AND stage = ${stage} AND channel = ${channel}
      LIMIT 1
    `;

    if (rows.length === 0) {
      return { outcome: 'noop:missing_outbox_row' };
    }
    if (rows[0].status === 'sent') {
      return { outcome: 'noop:already_sent' };
    }

    // 2. Load pseudonymous order context (no plaintext PHI needed for mock dispatch)
    const orders = await this.prisma.$queryRaw<OrderContextRow[]>`
      SELECT patient_ref, pharmacy_id
      FROM orders
      WHERE id = ${orderId}
      LIMIT 1
    `;
    if (orders.length === 0) {
      return { outcome: 'noop:order_missing' };
    }

    // 3. Dispatch through the channel's adapter + circuit breaker
    const adapter = this.adapters[channel];
    const receipt = await adapter.send({
      orderId,
      stage,
      patientRef: orders[0].patient_ref,
      pharmacyId: orders[0].pharmacy_id,
    });

    // 4. Mark sent in side_effect_log
    await this.prisma.$executeRaw`
      UPDATE side_effect_log
      SET status = 'sent',
          attempts = ${job.attemptsMade + 1},
          last_error = NULL,
          updated_at = now()
      WHERE order_id = ${orderId} AND stage = ${stage} AND channel = ${channel}
    `;

    this.prom.sideEffectTotal.inc({ channel, status: 'sent' });

    return { outcome: `sent:${receipt.providerMessageId}` };
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job<NotificationJobData> | undefined, err: Error) {
    if (!job) return;

    const { orderId, stage, channel } = job.data;
    const maxAttempts = job.opts.attempts ?? 1;
    const isFinal = job.attemptsMade >= maxAttempts;

    this.logger.warn(
      `Notification failed (orderId=${orderId}, stage=${stage}, channel=${channel}, attempt=${job.attemptsMade}/${maxAttempts}, final=${isFinal}): ${err.message}`,
    );

    // Keep status='pending' during retries; mark 'failed' once retries are exhausted
    // so the outbox sweeper does not infinitely re-enqueue permanently failing notifications.
    await this.prisma.$executeRaw`
      UPDATE side_effect_log
      SET status = ${isFinal ? 'failed' : 'pending'},
          attempts = ${job.attemptsMade},
          last_error = ${err.message.slice(0, 1000)},
          updated_at = now()
      WHERE order_id = ${orderId} AND stage = ${stage} AND channel = ${channel}
        AND status <> 'sent'
    `;

    this.prom.sideEffectTotal.inc({
      channel,
      status: isFinal ? 'failed' : 'retrying',
    });
  }
}