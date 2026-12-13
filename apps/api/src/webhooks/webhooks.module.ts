import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ORDER_EVENTS_QUEUE } from '../workers/queue.constants';
import { WebhookAuthGuard } from './webhook-auth.guard';
import { WebhookIngestService } from './webhook-ingest.service';
import { WebhooksController } from './webhooks.controller';

@Module({
  imports: [
    BullModule.registerQueue({
      name: ORDER_EVENTS_QUEUE,
    }),
  ],
  controllers: [WebhooksController],
  providers: [WebhookAuthGuard, WebhookIngestService],
  exports: [WebhookIngestService],
})
export class WebhooksModule {}