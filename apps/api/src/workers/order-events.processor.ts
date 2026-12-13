import { InjectQueue, OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { SlaService } from '../sla/sla.service';
import { RoutingService } from '../routing/routing.service';
import { Job, Queue, UnrecoverableError } from 'bullmq';
import { OrderStage, TerminalStatus, WebhookSource } from '@pipeline/contracts';
import { PrismaService } from '../common/prisma/prisma.service';
import { PhiCryptoService } from '../common/crypto/phi-crypto.service';
import { StoredWebhookEnvelopeSchema } from '../common/crypto/stored-envelope.schema';
import { AuditService } from '../audit/audit.service';
import { PrometheusService } from '../metrics/prometheus.service';
import {
  deriveOrderState,
  mapWebhookToTransition,
  STAGE_NOTIFICATION_CHANNELS,
  UnknownEventMappingError,
} from '../orders/order-state-machine';
import {
  NOTIFICATIONS_QUEUE,
  NotificationChannel,
  NotificationJobData,
  ORDER_EVENTS_QUEUE,
  OrderEventJobData,
} from './queue.constants';

interface RawEventRow {
  id: bigint;
  source: string;
  event_id: string;
  event_type: string;
  order_id: string;
  occurred_at: Date;
  payload: unknown;
  status: string;
}

interface OrderRow {
  id: string;
  pharmacy_id: string | null;
  terminal_status: TerminalStatus | null;
  terminal_at: Date | null;
}

interface StageEventRow {
  stage: OrderStage;
  stage_rank: number;
  occurred_at: Date;
}

@Processor(ORDER_EVENTS_QUEUE, { concurrency: 10 })
export class OrderEventsProcessor extends WorkerHost {
  private readonly logger = new Logger(OrderEventsProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly slaService: SlaService,
    private readonly phiCrypto: PhiCryptoService,
    private readonly auditService: AuditService,
    private readonly prom: PrometheusService,
    private readonly routingService: RoutingService,
    @InjectQueue(NOTIFICATIONS_QUEUE)
    private readonly notificationsQueue: Queue<NotificationJobData>,
  ) {
    super();
  }

  async process(job: Job<OrderEventJobData>): Promise<{ outcome: string }> {
    const rawEventId = BigInt(job.data.rawEventId);
    const { orderId } = job.data;

    const startNs = process.hrtime.bigint();
    let eventTypeLabel = 'unknown';
    try {
      const txResult = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orderId}))`;

        const rows = await tx.$queryRaw<RawEventRow[]>`
          SELECT id, source, event_id, event_type, order_id, occurred_at, payload, status
          FROM raw_events
          WHERE id = ${rawEventId}
          LIMIT 1
        `;

        if (rows.length === 0) {
          throw new UnrecoverableError(`raw_events row ${rawEventId.toString()} not found`);
        }

        const raw = rows[0];
        eventTypeLabel = raw.event_type;
        if (raw.status === 'processed' || raw.status === 'dead' || raw.status === 'ignored') {
          return {
            outcome: `noop:${raw.status}`,
            toEnqueue: [] as NotificationJobData[],
            shouldRoute: false,
          };
        }

        const parsed = StoredWebhookEnvelopeSchema.safeParse(raw.payload);
        if (!parsed.success) {
          throw new UnrecoverableError(`Invalid stored payload for raw_event ${raw.id.toString()}`);
        }

        const envelope = parsed.data;
        const transition = mapWebhookToTransition(raw.source as WebhookSource, envelope);

        // Persist encrypted PHI into patient_pii (handles already-encrypted payloads + legacy rows)
        const patient = envelope.data.patient;
        const emailEnc = patient.email
          ? PhiCryptoService.isEncrypted(patient.email)
            ? patient.email
            : this.phiCrypto.encrypt(patient.email)
          : null;
        const phoneEnc = patient.phone
          ? PhiCryptoService.isEncrypted(patient.phone)
            ? patient.phone
            : this.phiCrypto.encrypt(patient.phone)
          : null;
        const fullNameEnc = patient.full_name
          ? PhiCryptoService.isEncrypted(patient.full_name)
            ? patient.full_name
            : this.phiCrypto.encrypt(patient.full_name)
          : null;
        const keyVersion = this.phiCrypto.getActiveKeyVersion();

        await tx.$executeRaw`
          INSERT INTO patient_pii (patient_ref, email_enc, phone_enc, full_name_enc, key_version)
          VALUES (${patient.id}, ${emailEnc}, ${phoneEnc}, ${fullNameEnc}, ${keyVersion})
          ON CONFLICT (patient_ref)
          DO UPDATE SET
            email_enc = COALESCE(EXCLUDED.email_enc, patient_pii.email_enc),
            phone_enc = COALESCE(EXCLUDED.phone_enc, patient_pii.phone_enc),
            full_name_enc = COALESCE(EXCLUDED.full_name_enc, patient_pii.full_name_enc),
            key_version = EXCLUDED.key_version,
            updated_at = now()
        `;

        const patientRef = patient.id;

        const existingOrders = await tx.$queryRaw<OrderRow[]>`
          SELECT id, pharmacy_id, terminal_status, terminal_at
          FROM orders
          WHERE id = ${orderId}
          LIMIT 1
        `;
        const existingOrder = existingOrders[0] ?? null;

        if (existingOrder?.terminal_status && transition.kind === 'stage') {
          await tx.$executeRaw`
            UPDATE raw_events
            SET status = 'ignored',
                attempts = ${job.attemptsMade + 1},
                processed_at = now(),
                last_error = NULL
            WHERE id = ${rawEventId}
          `;
          return {
            outcome: 'ignored:order_terminal',
            toEnqueue: [] as NotificationJobData[],
            shouldRoute: false,
          };
        }

        const pharmacyId = envelope.data.pharmacy_id ?? null;
        const shipState = envelope.data.ship_state ?? null;
        const skus = envelope.data.items?.map((i) => i.sku) ?? [];

        if (!existingOrder) {
          const initStage = transition.kind === 'stage' ? transition.stage : 'ORDERED';
          const initRank = transition.kind === 'stage' ? transition.rank : 0;
          const initTerminal = transition.kind === 'terminal' ? transition.terminalStatus : null;
          const initTerminalAt = transition.kind === 'terminal' ? raw.occurred_at : null;

          await tx.$executeRaw`
            INSERT INTO orders (
              id, patient_ref, pharmacy_id, ship_state, skus,
              current_stage, current_rank,
              terminal_status, terminal_at, last_stage_at
            )
            VALUES (
              ${orderId}, ${patientRef}, ${pharmacyId}, ${shipState}, ${skus}::text[],
              ${initStage}, ${initRank},
              ${initTerminal}, ${initTerminalAt}, ${raw.occurred_at}
            )
          `;
        }

        const toEnqueue: NotificationJobData[] = [];
        let shouldRoute = false;

        if (transition.kind === 'terminal') {
          if (!existingOrder?.terminal_status) {
            await tx.$executeRaw`
              UPDATE orders
              SET terminal_status = ${transition.terminalStatus},
                  terminal_at = ${raw.occurred_at},
                  pharmacy_id = COALESCE(${pharmacyId}, pharmacy_id),
                  ship_state = COALESCE(${shipState}, ship_state),
                  skus = CASE WHEN cardinality(${skus}::text[]) > 0 THEN ${skus}::text[] ELSE orders.skus END,
                  updated_at = now()
              WHERE id = ${orderId}
            `;
          }
        } else {
          const insertedStage = await tx.$queryRaw<Array<{ stage: string }>>`
            INSERT INTO order_stage_events (order_id, stage, stage_rank, occurred_at, raw_event_id)
            VALUES (${orderId}, ${transition.stage}, ${transition.rank}, ${raw.occurred_at}, ${rawEventId})
            ON CONFLICT (order_id, stage) DO NOTHING
            RETURNING stage
          `;

          const allFacts = await tx.$queryRaw<StageEventRow[]>`
            SELECT stage, stage_rank, occurred_at
            FROM order_stage_events
            WHERE order_id = ${orderId}
          `;

          const derived = deriveOrderState(
            allFacts.map((f) => ({
              stage: f.stage,
              stageRank: f.stage_rank,
              occurredAt: f.occurred_at,
            })),
            existingOrder?.terminal_status && existingOrder.terminal_at
              ? { status: existingOrder.terminal_status, at: existingOrder.terminal_at }
              : null,
            raw.occurred_at,
          );

          await tx.$executeRaw`
            UPDATE orders
            SET current_stage = ${derived.currentStage},
                current_rank = ${derived.currentRank},
                last_stage_at = ${derived.lastStageAt},
                pharmacy_id = COALESCE(${pharmacyId}, pharmacy_id),
                ship_state = COALESCE(${shipState}, ship_state),
                skus = CASE WHEN cardinality(${skus}::text[]) > 0 THEN ${skus}::text[] ELSE orders.skus END,
                updated_at = now()
            WHERE id = ${orderId}
          `;

          const effectivePharmacyId = pharmacyId ?? existingOrder?.pharmacy_id ?? null;
          shouldRoute =
            transition.stage === 'PRESCRIBED' && insertedStage.length > 0 && !effectivePharmacyId;
          await this.slaService.evaluateOnStageRecorded(
            tx,
            orderId,
            transition.stage,
            effectivePharmacyId,
            allFacts.map((f) => ({
              stage: f.stage,
              stageRank: f.stage_rank,
              occurredAt: f.occurred_at,
            })),
          );

          if (insertedStage.length > 0) {
            const channels = STAGE_NOTIFICATION_CHANNELS[transition.stage];
            for (const channel of channels) {
              await tx.$executeRaw`
                INSERT INTO side_effect_log (order_id, stage, channel, status)
                VALUES (${orderId}, ${transition.stage}, ${channel}, 'pending')
                ON CONFLICT (order_id, stage, channel) DO NOTHING
              `;
              toEnqueue.push({
                orderId,
                stage: transition.stage,
                channel: channel as NotificationChannel,
              });
            }
          }
        }

        await tx.$executeRaw`
          UPDATE raw_events
          SET status = 'processed',
              attempts = ${job.attemptsMade + 1},
              processed_at = now(),
              last_error = NULL
          WHERE id = ${rawEventId}
        `;

        return {
          outcome: `processed:${transition.kind === 'stage' ? transition.stage : transition.terminalStatus}`,
          toEnqueue,
          shouldRoute,
        };
      });

      if (txResult.shouldRoute) {
        await this.routingService.routeOrder(orderId, 'system:worker');
      }

      // Best-effort post-commit enqueue; OutboxSweeperService recovers if Redis is briefly unavailable
      for (const item of txResult.toEnqueue) {
        try {
          await this.notificationsQueue.add('send-notification', item, {
            jobId: `${item.orderId}_${item.stage}_${item.channel}`,
            attempts: 5,
            backoff: { type: 'exponential', delay: 2000 },
            removeOnComplete: { age: 3600, count: 1000 },
            removeOnFail: false,
          });
        } catch (enqueueErr) {
          this.logger.warn(
            `Post-commit notification enqueue failed (will be swept): ${(enqueueErr as Error).message}`,
          );
        }
      }

      return { outcome: txResult.outcome };
    } catch (err) {
      if (err instanceof UnknownEventMappingError || err instanceof UnrecoverableError) {
        throw err instanceof UnrecoverableError ? err : new UnrecoverableError(err.message);
      }

      const pgCode = (err as { code?: string; meta?: { code?: string } })?.meta?.code;
      if (pgCode === '23503' || pgCode === '22P02') {
        throw new UnrecoverableError(`Permanent DB constraint error (${pgCode}): ${(err as Error).message}`);
      }

      throw err;
    } finally {
      const durationSec = Number(process.hrtime.bigint() - startNs) / 1e9;
      this.prom.eventProcessingDurationSeconds.observe({ event_type: eventTypeLabel }, durationSec);
    }
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job<OrderEventJobData> | undefined, err: Error) {
    if (!job) return;

    const rawEventId = BigInt(job.data.rawEventId);
    const maxAttempts = job.opts.attempts ?? 1;
    const isPermanent = err instanceof UnrecoverableError || err.name === 'UnrecoverableError';
    const isFinal = isPermanent || job.attemptsMade >= maxAttempts;
    const nextStatus = isFinal ? 'dead' : 'failed';

    this.logger.error(
      `Event job failed (rawEventId=${job.data.rawEventId}, attempt=${job.attemptsMade}/${maxAttempts}, status=${nextStatus}): ${err.message}`,
    );

    await this.prisma.$executeRaw`
      UPDATE raw_events
      SET status = ${nextStatus},
          attempts = ${job.attemptsMade},
          last_error = ${err.message.slice(0, 1000)}
      WHERE id = ${rawEventId}
    `;

    if (isFinal) {
      this.prom.eventsDeadTotal.inc({ source: job.data.source });
      await this.auditService.record({
        actor: 'system:worker',
        action: 'event.dead',
        resource: `order:${job.data.orderId}`,
        metadata: {
          rawEventId: job.data.rawEventId,
          eventId: job.data.eventId,
          attempts: job.attemptsMade,
        },
      });
    }
  }
}