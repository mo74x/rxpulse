import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { SLA_SCANNER_QUEUE } from '../workers/queue.constants';
import { SlaController } from './sla.controller';
import { SlaScannerProcessor } from './sla-scanner.processor';
import { SlaService } from './sla.service';

@Module({
  imports: [
    BullModule.registerQueue({
      name: SLA_SCANNER_QUEUE,
    }),
  ],
  controllers: [SlaController],
  providers: [SlaService, SlaScannerProcessor],
  exports: [SlaService],
})
export class SlaModule {}