import { Injectable } from '@nestjs/common';
import { AppConfigService } from '../config/app-config.service';
import { BaseMockAdapter } from './base-mock.adapter';

@Injectable()
export class SmsAdapter extends BaseMockAdapter {
  readonly channel = 'sms' as const;

  constructor(config: AppConfigService) {
    super('SmsAdapter', () => config.get('MOCK_SMS_FAIL_RATE'), 20);
  }
}