import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job, UnrecoverableError } from 'bullmq';
import {
  OrderStage,
  TerminalStatus,
  WebhookEnvelopeSchema,
  WebhookSource,
} from '@pipeline/contracts';
import { PrismaService } from '../common/prisma/prisma.service';
import {
  deriveOrderState,
  mapWebhookToTransition,
  STAGE_NOTIFICATION_CHANNELS,
  UnknownEventMappingError,
} from '../orders/order-state-machine';
import { ORDER_EVENTS_QUEUE, OrderEventJobData } from './queue.constants';

interface RawEventRow {
  id: bigint;
  source: string;
  event_id: string;
  order_id: string;
  occurred_at: Date;
  payload: unknown;
  status: string;
}

interface OrderRow {
  id: string;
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

  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async process(job: Job<OrderEventJobData>): Promise<{ outcome: string }> {
    const rawEventId = BigInt(job.data.rawEventId);
    const { orderId } = job.data;

    try {
      const outcome = await this.prisma.$transaction(async (tx) => {
        // 1. Serialize all concurrent updates for this specific order_id
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orderId}))`;

        // 2. Load raw event
        const rows = await tx.$queryRaw<RawEventRow[]>`
          SELECT id, source, event_id, order_id, occurred_at, payload, status
          FROM raw_events
          WHERE id = ${rawEventId}
          LIMIT 1
        `;

        if (rows.length === 0) {
          throw new UnrecoverableError(`raw_events row ${rawEventId.toString()} not found`);
        }

        const raw = rows[0];
        if (raw.status === 'processed' || raw.status === 'dead' || raw.status === 'ignored') {
          return `noop:${raw.status}`;
        }

        // 3. Validate payload and map to internal stage or terminal outcome
        const parsed = WebhookEnvelopeSchema.safeParse(raw.payload);
        if (!parsed.success) {
          throw new UnrecoverableError(`Invalid stored payload for raw_event ${raw.id.toString()}`);
        }

        const envelope = parsed.data;
        const transition = mapWebhookToTransition(raw.source as WebhookSource, envelope);

        // 4. Ensure pseudonymous patient_pii record exists (Phase 5 adds AES-256-GCM encryption)
        const patientRef = envelope.data.patient.id;
        await tx.$executeRaw`
          INSERT INTO patient_pii (patient_ref)
          VALUES (${patientRef})
          ON CONFLICT (patient_ref) DO NOTHING
        `;

        // 5. Load existing order if present
        const existingOrders = await tx.$queryRaw<OrderRow[]>`
          SELECT id, terminal_status, terminal_at
          FROM orders
          WHERE id = ${orderId}
          LIMIT 1
        `;
        const existingOrder = existingOrders[0] ?? null;

        // 6. Terminal-order guard: non-terminal events on an already-terminal order are ignored
        if (existingOrder?.terminal_status && transition.kind === 'stage') {
          await tx.$executeRaw`
            UPDATE raw_events
            SET status = 'ignored',
                attempts = ${job.attemptsMade + 1},
                processed_at = now(),
                last_error = NULL
            WHERE id = ${rawEventId}
          `;
          return 'ignored:order_terminal';
        }

        const pharmacyId = envelope.data.pharmacy_id ?? null;
        const shipState = envelope.data.ship_state ?? null;

        // 7. Upsert order row (creates order even if first event is out-of-order, e.g. order.shipped)
        if (!existingOrder) {
          const initStage = transition.kind === 'stage' ? transition.stage : 'ORDERED';
          const initRank = transition.kind === 'stage' ? transition.rank : 0;
          const initTerminal = transition.kind === 'terminal' ? transition.terminalStatus : null;
          const initTerminalAt = transition.kind === 'terminal' ? raw.occurred_at : null;

          await tx.$executeRaw`
            INSERT INTO orders (
              id, patient_ref, pharmacy_id, ship_state,
              current_stage, current_rank,
              terminal_status, terminal_at, last_stage_at
            )
            VALUES (
              ${orderId}, ${patientRef}, ${pharmacyId}, ${shipState},
              ${initStage}, ${initRank},
              ${initTerminal}, ${initTerminalAt}, ${raw.occurred_at}
            )
          `;
        }

        // 8. Apply transition
        if (transition.kind === 'terminal') {
          // Preserve first terminal outcome if already terminal
          if (!existingOrder?.terminal_status) {
            await tx.$executeRaw`
              UPDATE orders
              SET terminal_status = ${transition.terminalStatus},
                  terminal_at = ${raw.occurred_at},
                  pharmacy_id = COALESCE(${pharmacyId}, pharmacy_id),
                  ship_state = COALESCE(${shipState}, ship_state),
                  updated_at = now()
              WHERE id = ${orderId}
            `;
          }
        } else {
          // Record stage timestamp fact (idempotent via PRIMARY KEY (order_id, stage))
          const insertedStage = await tx.$queryRaw<Array<{ stage: string }>>`
            INSERT INTO order_stage_events (order_id, stage, stage_rank, occurred_at, raw_event_id)
            VALUES (${orderId}, ${transition.stage}, ${transition.rank}, ${raw.occurred_at}, ${rawEventId})
            ON CONFLICT (order_id, stage) DO NOTHING
            RETURNING stage
          `;

          // Recompute derived state from all recorded facts (never regresses)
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
                updated_at = now()
            WHERE id = ${orderId}
          `;

          // Transactional outbox: stage newly reached -> insert pending side effects inside same tx
          if (insertedStage.length > 0) {
            const channels = STAGE_NOTIFICATION_CHANNELS[transition.stage];
            for (const channel of channels) {
              await tx.$executeRaw`
                INSERT INTO side_effect_log (order_id, stage, channel, status)
                VALUES (${orderId}, ${transition.stage}, ${channel}, 'pending')
                ON CONFLICT (order_id, stage, channel) DO NOTHING
              `;
            }
          }
        }

        // 9. Mark raw_event processed
        await tx.$executeRaw`
          UPDATE raw_events
          SET status = 'processed',
              attempts = ${job.attemptsMade + 1},
              processed_at = now(),
              last_error = NULL
          WHERE id = ${rawEventId}
        `;

        return `processed:${transition.kind === 'stage' ? transition.stage : transition.terminalStatus}`;
      });

      return { outcome };
    } catch (err) {
      // Classify permanent errors so BullMQ does not waste retries
      if (err instanceof UnknownEventMappingError || err instanceof UnrecoverableError) {
        throw err instanceof UnrecoverableError ? err : new UnrecoverableError(err.message);
      }

      // PostgreSQL FK violation (e.g., unknown pharmacy_id) -> permanent
      const pgCode = (err as { code?: string; meta?: { code?: string } })?.meta?.code;
      if (pgCode === '23503' || pgCode === '22P02') {
        throw new UnrecoverableError(`Permanent DB constraint error (${pgCode}): ${(err as Error).message}`);
      }

      // Everything else (connection drop, lock timeout) -> transient, BullMQ retries with backoff
      throw err;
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
  }
}