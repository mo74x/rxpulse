import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { AdaptersModule } from '../adapters/adapters.module';
import { NOTIFICATIONS_QUEUE, ORDER_EVENTS_QUEUE } from './queue.constants';
import { OrderEventsProcessor } from './order-events.processor';
import { IngressSweeperService } from './ingress-sweeper.service';
import { NotificationsProcessor } from './notifications.processor';
import { OutboxSweeperService } from './outbox-sweeper.service';

@Module({
    imports: [
        AdaptersModule,
        BullModule.registerQueue(
            { name: ORDER_EVENTS_QUEUE },
            { name: NOTIFICATIONS_QUEUE },
        ),
    ],
    providers: [
        OrderEventsProcessor,
        NotificationsProcessor,
        IngressSweeperService,
        OutboxSweeperService,
    ],
    exports: [IngressSweeperService, OutboxSweeperService],
})
export class WorkersModule { }