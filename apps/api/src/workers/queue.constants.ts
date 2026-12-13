import { WebhookSource } from '@pipeline/contracts';

export const ORDER_EVENTS_QUEUE = 'order-events';
export const NOTIFICATIONS_QUEUE = 'notifications';

export interface OrderEventJobData {
  rawEventId: string;
  source: WebhookSource;
  eventId: string;
  orderId: string;
}