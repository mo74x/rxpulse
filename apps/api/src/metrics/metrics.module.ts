import { Global, Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import {
  NOTIFICATIONS_QUEUE,
  ORDER_EVENTS_QUEUE,
  SLA_SCANNER_QUEUE,
} from '../workers/queue.constants';
import { MetricsController } from './metrics.controller';
import { MetricsService } from './metrics.service';
import { PrometheusController } from './prometheus.controller';
import { PrometheusService } from './prometheus.service';

@Global()
@Module({
  imports: [
    BullModule.registerQueue(
      { name: ORDER_EVENTS_QUEUE },
      { name: NOTIFICATIONS_QUEUE },
      { name: SLA_SCANNER_QUEUE },
    ),
  ],
  controllers: [PrometheusController, MetricsController],
  providers: [MetricsService, PrometheusService],
  exports: [PrometheusService],
})
export class MetricsModule {}