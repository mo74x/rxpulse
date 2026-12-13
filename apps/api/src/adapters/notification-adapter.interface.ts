import { OrderStage } from '@pipeline/contracts';
import { NotificationChannel } from '../workers/queue.constants';
import { CircuitState } from './circuit-breaker';

export interface NotificationPayload {
  orderId: string;
  stage: OrderStage;
  patientRef: string;
  pharmacyId: string | null;
}

export interface NotificationReceipt {
  providerMessageId: string;
  channel: NotificationChannel;
  sentAt: string;
}

export interface NotificationAdapter {
  readonly channel: NotificationChannel;
  send(payload: NotificationPayload): Promise<NotificationReceipt>;
  getCircuitState(): CircuitState;
}