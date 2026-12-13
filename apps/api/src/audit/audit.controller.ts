import { Controller, Delete, Get, Param, Query, Req, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { ApiKeyGuard } from '../common/guards/api-key.guard';
import { RequireScopes } from '../common/guards/require-scopes.decorator';
import { AuditService } from './audit.service';

@ApiTags('Audit & PHI Governance')
@ApiHeader({ name: 'x-api-key', required: true })
@UseGuards(ApiKeyGuard)
@Controller('admin')
export class AuditController {
  constructor(private readonly auditService: AuditService) {}

  @Get('audit')
  @RequireScopes('admin:audit')
  @ApiOperation({ summary: 'List recent hash-chained audit log entries' })
  @ApiQuery({ name: 'resource', required: false })
  @ApiQuery({ name: 'limit', required: false })
  async listAudit(@Query('resource') resource?: string, @Query('limit') limit?: string) {
    return this.auditService.listRecent(limit ? Number(limit) : 50, resource);
  }

  @Get('audit/verify')
  @RequireScopes('admin:audit')
  @ApiOperation({ summary: 'Walk the audit_log hash chain and report any tampering' })
  async verifyAuditChain() {
    return this.auditService.verifyChain();
  }

  @Delete('patients/:patientRef/pii')
  @RequireScopes('admin:audit')
  @ApiOperation({ summary: 'Scrub encrypted PHI for a patient_ref (right-to-erasure)' })
  async erasePatientPii(
    @Param('patientRef') patientRef: string,
    @Req() req: Request & { actor?: string },
  ) {
    return this.auditService.erasePatientPii(patientRef, req.actor ?? 'api:unknown');
  }
}