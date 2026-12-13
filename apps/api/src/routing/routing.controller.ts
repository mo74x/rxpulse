import { Controller, Get, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { ApiKeyGuard } from '../common/guards/api-key.guard';
import { RequireScopes } from '../common/guards/require-scopes.decorator';
import { RoutingService } from './routing.service';

@ApiTags('Pharmacy Routing')
@ApiHeader({ name: 'x-api-key', required: true })
@UseGuards(ApiKeyGuard)
@Controller('orders')
export class RoutingController {
  constructor(private readonly routingService: RoutingService) {}

  @Get(':id/routing')
  @RequireScopes('read:orders')
  @ApiOperation({ summary: 'Get the pharmacy routing decision trail for an order' })
  async getOrderRouting(@Param('id') id: string) {
    return this.routingService.getDecisionTrail(id);
  }

  @Post(':id/route')
  @HttpCode(200)
  @RequireScopes('admin:sla')
  @ApiOperation({ summary: 'Trigger health-aware pharmacy routing for an unassigned order' })
  async triggerOrderRouting(
    @Param('id') id: string,
    @Req() req: Request & { actor?: string },
  ) {
    return this.routingService.routeOrder(id, req.actor ?? 'api:admin');
  }
}