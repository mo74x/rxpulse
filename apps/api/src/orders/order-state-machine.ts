import {
  OrderStage,
  STAGE_RANK,
  TerminalStatus,
  WebhookEnvelope,
  WebhookSource,
} from '@pipeline/contracts';

export type MappedTransition =
  | { kind: 'stage'; stage: OrderStage; rank: number }
  | { kind: 'terminal'; terminalStatus: TerminalStatus };

export interface StageFact {
  stage: OrderStage;
  stageRank: number;
  occurredAt: Date;
}

export interface DerivedOrderState {
  currentStage: OrderStage;
  currentRank: number;
  lastStageAt: Date;
  terminalStatus: TerminalStatus | null;
  terminalAt: Date | null;
}

export class UnknownEventMappingError extends Error {
  constructor(source: string, event: string, status?: string) {
    super(`Unmappable event: source=${source}, event=${event}, status=${status ?? 'none'}`);
    this.name = 'UnknownEventMappingError';
  }
}

/**
 * Maps a Bask or Carrier webhook envelope to an internal stage or terminal outcome.
 * Throws UnknownEventMappingError (treated as permanent/dead-letter) on unknown combinations.
 */
export function mapWebhookToTransition(
  source: WebhookSource,
  payload: WebhookEnvelope,
): MappedTransition {
  const status = payload.data.status?.toLowerCase();

  if (source === 'carrier') {
    if (payload.event === 'shipment.delivered') {
      return { kind: 'stage', stage: 'DELIVERED', rank: STAGE_RANK.DELIVERED };
    }
    throw new UnknownEventMappingError(source, payload.event, status);
  }

  // source === 'bask'
  switch (payload.event) {
    case 'order.created':
      return { kind: 'stage', stage: 'ORDERED', rank: STAGE_RANK.ORDERED };

    case 'prescription.created':
      return { kind: 'stage', stage: 'PRESCRIBED', rank: STAGE_RANK.PRESCRIBED };

    case 'order.shipped':
      return { kind: 'stage', stage: 'SHIPPED', rank: STAGE_RANK.SHIPPED };

    case 'order.updated':
      switch (status) {
        case 'intake_reviewed':
          return { kind: 'stage', stage: 'REVIEWED', rank: STAGE_RANK.REVIEWED };
        case 'sent_to_pharmacy':
          return { kind: 'stage', stage: 'SENT_TO_PHARMACY', rank: STAGE_RANK.SENT_TO_PHARMACY };
        case 'fulfilled':
          return { kind: 'stage', stage: 'FULFILLED', rank: STAGE_RANK.FULFILLED };
        case 'rx_denied':
          return { kind: 'terminal', terminalStatus: 'RX_DENIED' };
        case 'cancelled':
        case 'refunded':
          return { kind: 'terminal', terminalStatus: 'CANCELLED' };
        default:
          throw new UnknownEventMappingError(source, payload.event, status);
      }

    default:
      throw new UnknownEventMappingError(source, payload.event, status);
  }
}

/**
 * Pure, order-independent state derivation:
 * - currentStage = highest-ranked stage with a recorded timestamp fact.
 * - lastStageAt  = occurredAt of that highest-ranked stage.
 * - terminalStatus/terminalAt are preserved independently so denied/cancelled orders
 *   never regress and are excluded from in-flight SLA scans.
 */
export function deriveOrderState(
  stageFacts: ReadonlyArray<StageFact>,
  existingTerminal: { status: TerminalStatus; at: Date } | null,
  fallbackTimestamp: Date,
): DerivedOrderState {
  if (stageFacts.length === 0) {
    return {
      currentStage: 'ORDERED',
      currentRank: 0,
      lastStageAt: existingTerminal?.at ?? fallbackTimestamp,
      terminalStatus: existingTerminal?.status ?? null,
      terminalAt: existingTerminal?.at ?? null,
    };
  }

  let highest = stageFacts[0];
  for (let i = 1; i < stageFacts.length; i++) {
    if (stageFacts[i].stageRank > highest.stageRank) {
      highest = stageFacts[i];
    }
  }

  return {
    currentStage: highest.stage,
    currentRank: highest.stageRank,
    lastStageAt: highest.occurredAt,
    terminalStatus: existingTerminal?.status ?? null,
    terminalAt: existingTerminal?.at ?? null,
  };
}

/**
 * Notification channels triggered on first-time arrival of each stage.
 * Used to populate the transactional outbox (side_effect_log) inside the worker transaction.
 */
export const STAGE_NOTIFICATION_CHANNELS: Record<OrderStage, ReadonlyArray<'email' | 'sms' | 'crm'>> = {
  ORDERED: ['email', 'crm'],
  REVIEWED: ['crm'],
  PRESCRIBED: ['email', 'sms', 'crm'],
  SENT_TO_PHARMACY: ['crm'],
  FULFILLED: ['crm'],
  SHIPPED: ['email', 'sms', 'crm'],
  DELIVERED: ['email', 'sms', 'crm'],
};