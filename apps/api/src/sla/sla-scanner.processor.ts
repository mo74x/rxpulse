import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, OnModuleInit } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { AppConfigService } from '../config/app-config.service';
import { SLA_SCANNER_QUEUE } from '../workers/queue.constants';
import { SlaService } from './sla.service';

@Processor(SLA_SCANNER_QUEUE, { concurrency: 1 })
export class SlaScannerProcessor extends WorkerHost implements OnModuleInit {
  private readonly logger = new Logger(SlaScannerProcessor.name);

  constructor(
    private readonly slaService: SlaService,
    private readonly config: AppConfigService,
    @InjectQueue(SLA_SCANNER_QUEUE)
    private readonly scannerQueue: Queue,
  ) {
    super();
  }

  async onModuleInit() {
    const intervalMs = this.config.get('SLA_SCAN_INTERVAL_MS');
    await this.scannerQueue.upsertJobScheduler(
      'sla-in-flight-scan',
      { every: intervalMs },
      {
        name: 'scan-in-flight-sla',
        data: {},
        opts: { removeOnComplete: 50, removeOnFail: 50 },
      },
    );
    this.logger.log(`Registered BullMQ SLA Job Scheduler (every ${intervalMs}ms)`);
  }

  async process(_job: Job): Promise<{ detected: number }> {
    return this.slaService.scanInFlightOrders();
  }
}