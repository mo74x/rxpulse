import { Module } from '@nestjs/common';
import { EmailAdapter } from './email.adapter';
import { SmsAdapter } from './sms.adapter';
import { CrmAdapter } from './crm.adapter';
import { PharmacyAdapter } from './pharmacy.adapter';

@Module({
  providers: [EmailAdapter, SmsAdapter, CrmAdapter, PharmacyAdapter],
  exports: [EmailAdapter, SmsAdapter, CrmAdapter, PharmacyAdapter],
})
export class AdaptersModule {}