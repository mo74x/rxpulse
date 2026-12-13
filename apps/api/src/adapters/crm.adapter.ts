import { Injectable } from '@nestjs/common';
import { AppConfigService } from '../config/app-config.service';
import { BaseMockAdapter } from './base-mock.adapter';

@Injectable()
export class CrmAdapter extends BaseMockAdapter {
  readonly channel = 'crm' as const;

  constructor(config: AppConfigService) {
    super('CrmAdapter', () => config.get('MOCK_CRM_FAIL_RATE'), 10);
  }
}