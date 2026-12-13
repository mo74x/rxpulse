import { Injectable } from '@nestjs/common';
import { AppConfigService } from '../config/app-config.service';
import { BaseMockAdapter } from './base-mock.adapter';

@Injectable()
export class EmailAdapter extends BaseMockAdapter {
  readonly channel = 'email' as const;

  constructor(config: AppConfigService) {
    super('EmailAdapter', () => config.get('MOCK_EMAIL_FAIL_RATE'), 15);
  }
}