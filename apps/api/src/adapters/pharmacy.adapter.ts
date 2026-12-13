import { Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { AppConfigService } from '../config/app-config.service';

export interface PharmacyDispatchRequest {
  orderId: string;
  pharmacyId: string;
  shipState: string | null;
  skus: string[];
}

export type PharmacyDispatchResult =
  | { accepted: true; externalRxRef: string }
  | { accepted: false; code: 'REJECTED' | 'TIMEOUT'; reason: string };

@Injectable()
export class PharmacyAdapter {
  private readonly logger = new Logger(PharmacyAdapter.name);

  constructor(private readonly config: AppConfigService) {}

  async submitOrder(req: PharmacyDispatchRequest): Promise<PharmacyDispatchResult> {
    await new Promise((r) => setTimeout(r, 15));

    const failRates = this.config.get('MOCK_PHARMACY_FAIL_JSON');
    const failRate = failRates[req.pharmacyId] ?? 0;

    if (failRate > 0 && Math.random() < failRate) {
      const isTimeout = Math.random() < 0.5;
      const code = isTimeout ? 'TIMEOUT' : 'REJECTED';
      const reason = isTimeout
        ? `Pharmacy ${req.pharmacyId} intake API timed out after 3000ms`
        : `Pharmacy ${req.pharmacyId} rejected order (formulary capacity / SKU backorder)`;

      this.logger.warn(`Pharmacy dispatch failed (orderId=${req.orderId}, pharmacy=${req.pharmacyId}, code=${code})`);
      return { accepted: false, code, reason };
    }

    const externalRxRef = `rx_${req.pharmacyId}_${randomBytes(4).toString('hex')}`;
    return { accepted: true, externalRxRef };
  }
}