import { Controller, Get, NotFoundException, Param, Query, Req, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { PrismaService } from '../common/prisma/prisma.service';
import { ApiKeyGuard } from '../common/guards/api-key.guard';
import { RequireScopes } from '../common/guards/require-scopes.decorator';
import { AuditService } from '../audit/audit.service';

interface StuckOrderRow {
  order_id: string;
  current_stage: string;
  pharmacy_id: string | null;
  ship_state: string | null;
  last_stage_at: Date;
  from_stage: string;
  to_stage: string;
  target_seconds: number;
  elapsed_seconds: number;
  detected_at: Date;
}

@ApiTags('Orders')
@ApiHeader({ name: 'x-api-key', required: true })
@UseGuards(ApiKeyGuard)
@Controller('orders')
export class OrdersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  @Get()
  @RequireScopes('read:orders')
  @ApiOperation({ summary: 'List orders with optional stage/pharmacy/state/stuck filters' })
  @ApiQuery({ name: 'stage', required: false })
  @ApiQuery({ name: 'pharmacy', required: false })
  @ApiQuery({ name: 'state', required: false })
  @ApiQuery({ name: 'stuck', required: false, example: 'true' })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({
    name: 'cursor',
    required: false,
    description: 'Order ID cursor for pagination (nextCursor from previous page)',
  })
  async listOrders(
    @Query('stage') stage?: string,
    @Query('pharmacy') pharmacyId?: string,
    @Query('state') shipState?: string,
    @Query('stuck') stuck?: string,
    @Query('limit') limitRaw?: string,
    @Query('cursor') cursor?: string,
  ) {
    const take = Math.min(Math.max(Number(limitRaw) || 25, 1), 100);
    if (stuck === 'true') {
      return this.getStuckOrders(pharmacyId, take);
    }

    const orders = await this.prisma.order.findMany({
      where: {
        ...(stage ? { currentStage: stage } : {}),
        ...(pharmacyId ? { pharmacyId } : {}),
        ...(shipState ? { shipState: shipState.toUpperCase() } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      take: take + 1,
    });

    const hasMore = orders.length > take;
    const items = hasMore ? orders.slice(0, take) : orders;
    const nextCursor = hasMore ? items[items.length - 1].id : null;

    return { count: items.length, items, nextCursor };
  }

  @Get('stuck')
  @RequireScopes('read:orders')
  @ApiOperation({ summary: 'List in-flight orders currently past their next-stage SLA' })
  @ApiQuery({ name: 'pharmacy', required: false })
  @ApiQuery({ name: 'limit', required: false })
  async getStuckOrders(
    @Query('pharmacy') pharmacyId?: string,
    @Query('limit') limitRaw?: string | number,
  ) {
    const take = Math.min(Math.max(Number(limitRaw) || 50, 1), 200);
    const ph = pharmacyId ?? null;

    const rows = await this.prisma.$queryRaw<StuckOrderRow[]>`
      SELECT
        o.id AS order_id,
        o.current_stage,
        o.pharmacy_id,
        o.ship_state,
        o.last_stage_at,
        b.from_stage,
        b.to_stage,
        b.target_seconds,
        EXTRACT(EPOCH FROM (now() - o.last_stage_at))::int AS elapsed_seconds,
        b.detected_at
      FROM sla_breaches b
      JOIN orders o ON o.id = b.order_id
      WHERE b.resolved_at IS NULL
        AND o.terminal_status IS NULL
        AND o.current_stage <> 'DELIVERED'
        AND (${ph}::text IS NULL OR o.pharmacy_id = ${ph})
      ORDER BY elapsed_seconds DESC
      LIMIT ${take}
    `;

    return {
      count: rows.length,
      items: rows.map((r) => ({
        orderId: r.order_id,
        currentStage: r.current_stage,
        pharmacyId: r.pharmacy_id,
        shipState: r.ship_state?.trim() ?? null,
        lastStageAt: r.last_stage_at,
        breachedSegment: `${r.from_stage} -> ${r.to_stage}`,
        targetSeconds: r.target_seconds,
        elapsedSeconds: r.elapsed_seconds,
        overdueSeconds: Math.max(0, r.elapsed_seconds - r.target_seconds),
        detectedAt: r.detected_at,
      })),
    };
  }

  @Get(':id')
  @RequireScopes('read:orders')
  @ApiOperation({ summary: 'Get order detail with chronological stage timeline (PHI masked)' })
  async getOrder(@Param('id') id: string, @Req() req: Request & { actor?: string }) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: {
        stageEvents: { orderBy: { stageRank: 'asc' } },
        slaBreaches: { orderBy: { detectedAt: 'desc' } },
        sideEffects: { orderBy: [{ stage: 'asc' }, { channel: 'asc' }] },
      },
    });

    if (!order) {
      throw new NotFoundException(`Order ${id} not found`);
    }

    await this.auditService.record({
      actor: req.actor ?? 'api:unknown',
      action: 'order.read',
      resource: `order:${order.id}`,
      metadata: { patientRef: order.patientRef },
    });

    return {
      ...order,
      stageEvents: order.stageEvents.map((e) => ({
        stage: e.stage,
        stageRank: e.stageRank,
        occurredAt: e.occurredAt,
        recordedAt: e.recordedAt,
        rawEventId: e.rawEventId.toString(),
      })),
      slaBreaches: order.slaBreaches.map((b) => ({
        ...b,
        id: b.id.toString(),
      })),
    };
  }
}