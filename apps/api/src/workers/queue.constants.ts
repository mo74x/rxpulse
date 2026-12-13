import { WebhookSource,OrderStage } from '@pipeline/contracts';

export const ORDER_EVENTS_QUEUE = 'order-events';
export const NOTIFICATIONS_QUEUE = 'notifications';
export type NotificationChannel = 'email' | 'sms' | 'crm';

export interface OrderEventJobData {
  rawEventId: string;
  source: WebhookSource;
  eventId: string;
  orderId: string;
}
export interface NotificationJobData {
  orderId: string;
  stage: OrderStage;
  channel: NotificationChannel;
}