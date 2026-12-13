import { Body, Controller, Get, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { ApiKeyGuard } from '../common/guards/api-key.guard';
import { RequireScopes } from '../common/guards/require-scopes.decorator';
import { EventsService } from './events.service';

@ApiTags('Admin Events')
@ApiHeader({ name: 'x-api-key', required: true })
@UseGuards(ApiKeyGuard)
@Controller('admin/events')
export class EventsController {
  constructor(private readonly eventsService: EventsService) {}

  @Get()
  @RequireScopes('admin:replay')
  @ApiOperation({ summary: 'Inspect raw events by status (dead, failed, ignored, processed)' })
  @ApiQuery({ name: 'status', required: false, example: 'dead' })
  @ApiQuery({ name: 'limit', required: false, example: 50 })
  async list(@Query('status') status?: string, @Query('limit') limit?: string) {
    return this.eventsService.listEvents(status, limit ? Number(limit) : 50);
  }

  @Post('replay-dead')
  @HttpCode(200)
  @RequireScopes('admin:replay')
  @ApiOperation({ summary: 'Bulk replay dead-letter events' })
  async replayDead(@Body() body?: { limit?: number }, @Req() req?: Request & { actor?: string }) {
    return this.eventsService.replayDead(body?.limit ?? 50, req?.actor ?? 'api:admin');
  }

  @Post(':id/replay')
  @HttpCode(200)
  @RequireScopes('admin:replay')
  @ApiOperation({ summary: 'Replay a single raw_event by numeric ID' })
  async replayOne(@Param('id') id: string, @Req() req?: Request & { actor?: string }) {
    return this.eventsService.replayOne(id, req?.actor ?? 'api:admin');
  }
}