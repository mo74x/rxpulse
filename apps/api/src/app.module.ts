import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { AppConfigModule } from './config/config.module';
import { AppConfigService } from './config/app-config.service';
import { PrismaModule } from './common/prisma/prisma.module';
import { PhiCryptoModule } from './common/crypto/crypto.module';
import { LoggerModule } from './common/logger/logger.module';
import { AuditModule } from './audit/audit.module';
import { HealthController } from './health/health.controller';
import { WebhooksModule } from './webhooks/webhooks.module';
import { OrdersModule } from './orders/orders.module';
import { WorkersModule } from './workers/workers.module';
import { EventsModule } from './events/events.module';
import { SlaModule } from './sla/sla.module';
import { MetricsModule } from './metrics/metrics.module';
import { RoutingModule } from './routing/routing.module';

const isApiOnly = process.env.APP_ROLE === 'api';
@Module({
  imports: [
    AppConfigModule,
    LoggerModule,
    PhiCryptoModule,
    PrismaModule,
    AuditModule,
    BullModule.forRootAsync({
      inject: [AppConfigService],
      useFactory: (config: AppConfigService) => ({
        connection: config.redisConnection,
      }),
    }),
    WebhooksModule,
    OrdersModule,
    ...(isApiOnly ? [] : [WorkersModule]),
    EventsModule,
    SlaModule,
    MetricsModule,
    RoutingModule,
  ],
  controllers: [HealthController],
})
export class AppModule { }