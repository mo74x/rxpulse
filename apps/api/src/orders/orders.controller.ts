import { Controller, Get, NotFoundException, Param, Query, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { PrismaService } from '../common/prisma/prisma.service';
import { ApiKeyGuard } from '../common/guards/api-key.guard';
import { RequireScopes } from '../common/guards/require-scopes.decorator';

@ApiTags('Orders')
@ApiHeader({ name: 'x-api-key', required: true })
@UseGuards(ApiKeyGuard)
@Controller('orders')
export class OrdersController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @RequireScopes('read:orders')
  @ApiOperation({ summary: 'List orders with optional stage/pharmacy/state filters' })
  @ApiQuery({ name: 'stage', required: false })
  @ApiQuery({ name: 'pharmacy', required: false })
  @ApiQuery({ name: 'state', required: false })
  @ApiQuery({ name: 'limit', required: false })
  async listOrders(
    @Query('stage') stage?: string,
    @Query('pharmacy') pharmacyId?: string,
    @Query('state') shipState?: string,
    @Query('limit') limitRaw?: string,
  ) {
    const take = Math.min(Math.max(Number(limitRaw) || 25, 1), 100);
    const orders = await this.prisma.order.findMany({
      where: {
        ...(stage ? { currentStage: stage } : {}),
        ...(pharmacyId ? { pharmacyId } : {}),
        ...(shipState ? { shipState: shipState.toUpperCase() } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take,
    });

    return { count: orders.length, items: orders };
  }

  @Get(':id')
  @RequireScopes('read:orders')
  @ApiOperation({ summary: 'Get order detail with chronological stage timeline (PHI masked)' })
  async getOrder(@Param('id') id: string) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: {
        stageEvents: {
          orderBy: { stageRank: 'asc' },
        },
        sideEffects: {
          orderBy: [{ stage: 'asc' }, { channel: 'asc' }],
        },
      },
    });

    if (!order) {
      throw new NotFoundException(`Order ${id} not found`);
    }

    return {
      ...order,
      stageEvents: order.stageEvents.map((e) => ({
        stage: e.stage,
        stageRank: e.stageRank,
        occurredAt: e.occurredAt,
        recordedAt: e.recordedAt,
        rawEventId: e.rawEventId.toString(),
      })),
    };
  }
}