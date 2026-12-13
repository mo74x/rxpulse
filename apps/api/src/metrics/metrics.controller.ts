import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { ApiKeyGuard } from '../common/guards/api-key.guard';
import { RequireScopes } from '../common/guards/require-scopes.decorator';
import { MetricsService } from './metrics.service';

@ApiTags('Metrics')
@ApiHeader({ name: 'x-api-key', required: true })
@UseGuards(ApiKeyGuard)
@Controller('metrics')
export class MetricsController {
  constructor(private readonly metricsService: MetricsService) {}

  @Get('stages')
  @RequireScopes('read:metrics')
  @ApiOperation({ summary: 'Stage-to-stage p50/p90/p95 latency percentiles' })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'pharmacy', required: false })
  async getStages(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('pharmacy') pharmacyId?: string,
  ) {
    return this.metricsService.getStagePercentiles({ from, to, pharmacyId });
  }

  @Get('pharmacies')
  @RequireScopes('read:metrics')
  @ApiOperation({ summary: 'Per-pharmacy order volume, fulfill time, and SLA breach rate' })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  async getPharmacies(@Query('from') from?: string, @Query('to') to?: string) {
    return this.metricsService.getPharmacyPerformance({ from, to });
  }

  @Get('orders-by-state')
  @RequireScopes('read:metrics')
  @ApiOperation({ summary: 'Order volume grouped by shipping state' })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  async getOrdersByState(@Query('from') from?: string, @Query('to') to?: string) {
    return this.metricsService.getOrdersByState({ from, to });
  }
}