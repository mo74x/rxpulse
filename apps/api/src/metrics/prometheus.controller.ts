import { Controller, Get, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Response } from 'express';
import { PrometheusService } from './prometheus.service';

@ApiExcludeController()
@Controller('metrics')
export class PrometheusController {
  constructor(private readonly prom: PrometheusService) {}

  @Get()
  async getPrometheusMetrics(@Res() res: Response) {
    res.setHeader('Content-Type', this.prom.getContentType());
    res.send(await this.prom.scrape());
  }
}