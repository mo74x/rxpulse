import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { createHmac } from 'crypto';
import { WebhookEnvelope } from '@pipeline/contracts';
import { resolveEventId } from '../../src/webhooks/resolve-event-id';
import { WebhookAuthGuard } from '../../src/webhooks/webhook-auth.guard';
import { AppConfigService } from '../../src/config/app-config.service';

describe('resolveEventId', () => {
  const basePayload: WebhookEnvelope = {
    event: 'order.updated',
    occurred_at: '2026-11-13T14:02:11.000Z',
    data: {
      id: 'ord_100',
      status: 'sent_to_pharmacy',
      patient: { id: 'pat_100', email: 'test@example.test' },
    },
  };

  it('prefers x-delivery-id header over envelope id and fingerprint', () => {
    const id = resolveEventId('bask', { 'x-delivery-id': 'deliv_1' }, { ...basePayload, id: 'env_1' });
    expect(id).toBe('deliv_1');
  });

  it('produces identical deterministic keys for equivalent UTC timestamp formats', () => {
    const a = resolveEventId('bask', {}, basePayload);
    const b = resolveEventId('bask', {}, { ...basePayload, occurred_at: '2026-11-13T14:02:11+00:00' });
    expect(a).toBe(b);
    expect(a.startsWith('gen_')).toBe(true);
  });

  it('produces distinct keys for different status transitions on the same order', () => {
    const a = resolveEventId('bask', {}, basePayload);
    const b = resolveEventId('bask', {}, {
      ...basePayload,
      data: { ...basePayload.data, status: 'fulfilled' },
    });
    expect(a).not.toBe(b);
  });
});

describe('WebhookAuthGuard', () => {
  const makeConfig = (overrides: Record<string, unknown> = {}) =>
    ({
      get: (key: string) =>
        ({
          BASK_WEBHOOK_AUTH_MODE: 'shared_secret',
          BASK_WEBHOOK_SECRETS: ['sec_new', 'sec_old'],
          CARRIER_WEBHOOK_SECRETS: ['carrier_sec_1'],
          WEBHOOK_TIMESTAMP_TOLERANCE_SEC: 300,
          ...overrides,
        })[key],
    }) as unknown as AppConfigService;

  const makeCtx = (req: Record<string, unknown>) =>
    ({
      switchToHttp: () => ({ getRequest: () => req }),
    }) as unknown as ExecutionContext;

  it('accepts rotated secondary secret in shared_secret mode', () => {
    const guard = new WebhookAuthGuard(makeConfig());
    const ok = guard.canActivate(
      makeCtx({ params: { source: 'bask' }, headers: { 'x-bask-secret': 'sec_old' } }),
    );
    expect(ok).toBe(true);
  });

  it('rejects wrong secret in shared_secret mode', () => {
    const guard = new WebhookAuthGuard(makeConfig());
    expect(() =>
      guard.canActivate(
        makeCtx({ params: { source: 'bask' }, headers: { 'x-bask-secret': 'wrong' } }),
      ),
    ).toThrow(UnauthorizedException);
  });

  it('verifies valid HMAC signature and rejects expired timestamps', () => {
    const guard = new WebhookAuthGuard(makeConfig({ BASK_WEBHOOK_AUTH_MODE: 'hmac_sha256' }));
    const rawBody = Buffer.from('{"event":"order.created"}');
    const now = Math.floor(Date.now() / 1000);
    const sig = createHmac('sha256', 'sec_new').update(`${now}.${rawBody.toString('utf8')}`).digest('hex');

    expect(
      guard.canActivate(
        makeCtx({
          params: { source: 'bask' },
          headers: { 'x-webhook-signature': `t=${now},v1=${sig}` },
          rawBody,
        }),
      ),
    ).toBe(true);

    const expired = now - 600;
    const expiredSig = createHmac('sha256', 'sec_new')
      .update(`${expired}.${rawBody.toString('utf8')}`)
      .digest('hex');

    expect(() =>
      guard.canActivate(
        makeCtx({
          params: { source: 'bask' },
          headers: { 'x-webhook-signature': `t=${expired},v1=${expiredSig}` },
          rawBody,
        }),
      ),
    ).toThrow(UnauthorizedException);
  });
});