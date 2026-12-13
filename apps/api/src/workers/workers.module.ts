import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { AdaptersModule } from '../adapters/adapters.module';
import { SlaModule } from '../sla/sla.module';
import { RoutingModule } from '../routing/routing.module';
import { NOTIFICATIONS_QUEUE, ORDER_EVENTS_QUEUE } from './queue.constants';
import { OrderEventsProcessor } from './order-events.processor';
import { NotificationsProcessor } from './notifications.processor';
import { IngressSweeperService } from './ingress-sweeper.service';
import { OutboxSweeperService } from './outbox-sweeper.service';

@Module({
    imports: [
        AdaptersModule,
        SlaModule,
        RoutingModule,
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