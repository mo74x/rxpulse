import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ORDER_EVENTS_QUEUE } from './queue.constants';
import { OrderEventsProcessor } from './order-events.processor';
import { IngressSweeperService } from './ingress-sweeper.service';

@Module({
  imports: [
    BullModule.registerQueue({
      name: ORDER_EVENTS_QUEUE,
    }),
  ],
  providers: [OrderEventsProcessor, IngressSweeperService],
  exports: [IngressSweeperService],
})
export class WorkersModule {}