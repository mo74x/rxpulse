import { Body, Controller, Headers, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { WebhookSource } from '@pipeline/contracts';
import { WebhookAuthGuard } from './webhook-auth.guard';
import { IngestResult, WebhookIngestService } from './webhook-ingest.service';

@ApiTags('Webhooks')
@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly ingestService: WebhookIngestService) {}

  @Post(':source')
  @HttpCode(200)
  @UseGuards(WebhookAuthGuard)
  @ApiOperation({ summary: 'Ingest signed order lifecycle webhook (bask or carrier)' })
  @ApiHeader({ name: 'x-bask-secret', required: false, description: 'Shared secret (Bask mode)' })
  @ApiHeader({ name: 'x-webhook-signature', required: false, description: 'HMAC t=<unix>,v1=<hex>' })
  async receiveWebhook(
    @Param('source') source: WebhookSource,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Body() body: unknown,
  ): Promise<IngestResult> {
    return this.ingestService.ingest(source, headers, body);
  }
}