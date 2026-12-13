import { Logger } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { NotificationChannel } from '../workers/queue.constants';
import { CircuitBreaker, CircuitState } from './circuit-breaker';
import {
  NotificationAdapter,
  NotificationPayload,
  NotificationReceipt,
} from './notification-adapter.interface';

export abstract class BaseMockAdapter implements NotificationAdapter {
  abstract readonly channel: NotificationChannel;
  protected readonly logger: Logger;
  private readonly breaker: CircuitBreaker;

  constructor(
    name: string,
    private readonly getFailureRate: () => number,
    private readonly simulatedLatencyMs = 15,
  ) {
    this.logger = new Logger(name);
    this.breaker = new CircuitBreaker({
      name,
      failureThreshold: 5,
      resetTimeoutMs: 15_000,
    });
  }

  getCircuitState(): CircuitState {
    return this.breaker.getState();
  }

  async send(payload: NotificationPayload): Promise<NotificationReceipt> {
    return this.breaker.execute(async () => {
      if (this.simulatedLatencyMs > 0) {
        await new Promise((r) => setTimeout(r, this.simulatedLatencyMs));
      }

      const failRate = this.getFailureRate();
      if (failRate > 0 && Math.random() < failRate) {
        throw new Error(`Mock ${this.channel} provider transient 503 error`);
      }

      const providerMessageId = `${this.channel}_${randomBytes(6).toString('hex')}`;
      this.logger.debug(
        `Dispatched ${this.channel} notification (orderId=${payload.orderId}, stage=${payload.stage}, msgId=${providerMessageId})`,
      );

      return {
        providerMessageId,
        channel: this.channel,
        sentAt: new Date().toISOString(),
      };
    });
  }
}