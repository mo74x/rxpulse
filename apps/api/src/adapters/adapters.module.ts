import { Module } from '@nestjs/common';
import { EmailAdapter } from './email.adapter';
import { SmsAdapter } from './sms.adapter';
import { CrmAdapter } from './crm.adapter';

@Module({
  providers: [EmailAdapter, SmsAdapter, CrmAdapter],
  exports: [EmailAdapter, SmsAdapter, CrmAdapter],
})
export class AdaptersModule {}