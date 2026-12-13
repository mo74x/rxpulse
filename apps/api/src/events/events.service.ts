import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { WebhookSource } from '@pipeline/contracts';
import { PrismaService } from '../common/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ORDER_EVENTS_QUEUE, OrderEventJobData } from '../workers/queue.constants';

@Injectable()
export class EventsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    @InjectQueue(ORDER_EVENTS_QUEUE)
    private readonly orderEventsQueue: Queue<OrderEventJobData>,
  ) {}

  async listEvents(status?: string, limit = 50) {
    const take = Math.min(Math.max(limit, 1), 200);
    const rows = await this.prisma.rawEvent.findMany({
      where: status ? { status } : undefined,
      orderBy: { receivedAt: 'desc' },
      take,
      select: {
        id: true,
        source: true,
        eventId: true,
        eventType: true,
        orderId: true,
        status: true,
        attempts: true,
        lastError: true,
        occurredAt: true,
        receivedAt: true,
        processedAt: true,
        // Intentionally omit raw payload (may contain PHI)
      },
    });

    return {
      count: rows.length,
      items: rows.map((r) => ({ ...r, id: r.id.toString() })),
    };
  }

  async replayOne(rawEventIdStr: string, actor = 'api:admin') {
    let rawEventId: bigint;
    try {
      rawEventId = BigInt(rawEventIdStr);
    } catch {
      throw new NotFoundException(`Invalid event id: ${rawEventIdStr}`);
    }

    const row = await this.prisma.rawEvent.findUnique({
      where: { id: rawEventId },
      select: { id: true, source: true, eventId: true, orderId: true, status: true },
    });

    if (!row) {
      throw new NotFoundException(`Raw event ${rawEventIdStr} not found`);
    }

    await this.prisma.rawEvent.update({
      where: { id: rawEventId },
      data: { status: 'received', lastError: null, processedAt: null },
    });

    const jobId = `${row.source}_${row.eventId}`;
    const existingJob = await this.orderEventsQueue.getJob(jobId);
    if (existingJob) {
      await existingJob.remove();
    }

    await this.orderEventsQueue.add(
      'process-order-event',
      {
        rawEventId: row.id.toString(),
        source: row.source as WebhookSource,
        eventId: row.eventId,
        orderId: row.orderId,
      },
      {
        jobId,
        attempts: 5,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnComplete: { age: 3600, count: 1000 },
        removeOnFail: false,
      },
    );

    await this.auditService.record({
      actor,
      action: 'event.replayed',
      resource: `order:${row.orderId}`,
      metadata: { rawEventId: row.id.toString(), eventId: row.eventId },
    });

    return { replayed: true, rawEventId: row.id.toString(), eventId: row.eventId };
  }

  async replayDead(limit = 50, actor = 'api:admin') {
    const take = Math.min(Math.max(limit, 1), 500);
    const deadRows = await this.prisma.rawEvent.findMany({
      where: { status: 'dead' },
      orderBy: { receivedAt: 'asc' },
      take,
      select: { id: true },
    });

    const replayedIds: string[] = [];
    for (const row of deadRows) {
      await this.replayOne(row.id.toString(), actor);
      replayedIds.push(row.id.toString());
    }

    return { replayedCount: replayedIds.length, rawEventIds: replayedIds };
  }
}