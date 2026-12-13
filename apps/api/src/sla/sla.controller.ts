import { Body, Controller, Get, HttpCode, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { ApiKeyGuard } from '../common/guards/api-key.guard';
import { RequireScopes } from '../common/guards/require-scopes.decorator';
import { SlaService } from './sla.service';

@ApiTags('SLA')
@ApiHeader({ name: 'x-api-key', required: true })
@UseGuards(ApiKeyGuard)
@Controller('sla')
export class SlaController {
  constructor(private readonly slaService: SlaService) {}

  @Get('breaches')
  @RequireScopes('read:metrics')
  @ApiOperation({ summary: 'List SLA breaches (filter by resolved=true|false or pharmacy)' })
  @ApiQuery({ name: 'resolved', required: false, example: 'false' })
  @ApiQuery({ name: 'pharmacy', required: false })
  @ApiQuery({ name: 'limit', required: false })
  async listBreaches(
    @Query('resolved') resolvedRaw?: string,
    @Query('pharmacy') pharmacyId?: string,
    @Query('limit') limitRaw?: string,
  ) {
    const resolved =
      resolvedRaw === 'true' ? true : resolvedRaw === 'false' ? false : undefined;
    return this.slaService.listBreaches({
      resolved,
      pharmacyId,
      limit: limitRaw ? Number(limitRaw) : 50,
    });
  }

  @Get('policies')
  @RequireScopes('read:metrics')
  @ApiOperation({ summary: 'List all default and pharmacy-specific SLA policies' })
  async listPolicies() {
    return this.slaService.listPolicies();
  }

  @Put('policies')
  @RequireScopes('admin:sla')
  @ApiOperation({ summary: 'Create or update a default or pharmacy-specific SLA policy' })
  async upsertPolicy(@Body() body: unknown) {
    return this.slaService.upsertPolicy(body);
  }

  @Post('scan')
  @HttpCode(200)
  @RequireScopes('admin:sla')
  @ApiOperation({ summary: 'Trigger an immediate in-flight SLA scan' })
  async triggerScan() {
    return this.slaService.scanInFlightOrders();
  }
}