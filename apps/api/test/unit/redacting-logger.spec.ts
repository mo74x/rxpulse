import { Writable } from 'stream';
import { AppConfigService } from '../../src/config/app-config.service';
import {
  createRedactingPino,
  RedactingLoggerService,
  scrubPhiString,
} from '../../src/common/logger/redacting-logger.service';

describe('RedactingLogger & PHI scrubbing', () => {
  const fixtureEmail = 'alice.synthetic@example.test';
  const fixturePhone = '+1-555-234-5678';
  const fixtureName = 'Alice Synthetic';

  it('redacts structured PHI fields and auth headers in Pino JSON output', () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString('utf8'));
        callback();
      },
    });

    const logger = createRedactingPino('info', stream);
    logger.info(
      {
        orderId: 'ord_8F2K41',
        email: fixtureEmail,
        phone: fixturePhone,
        full_name: fixtureName,
        patient: {
          id: 'pat_123',
          email: fixtureEmail,
          phone: fixturePhone,
          full_name: fixtureName,
        },
        payload: {
          patient: {
            email: fixtureEmail,
            phone: fixturePhone,
            full_name: fixtureName,
          },
        },
        headers: {
          'x-api-key': 'super_secret_api_key',
          'x-bask-secret': 'super_secret_bask',
          'x-webhook-signature': 't=123,v1=deadbeef',
          authorization: 'Bearer secret_token',
        },
      },
      'Processed webhook event',
    );

    const output = chunks.join('');
    expect(output).not.toContain(fixtureEmail);
    expect(output).not.toContain(fixturePhone);
    expect(output).not.toContain(fixtureName);
    expect(output).not.toContain('super_secret_api_key');
    expect(output).not.toContain('super_secret_bask');
    expect(output).not.toContain('t=123,v1=deadbeef');
    expect(output).not.toContain('Bearer secret_token');
    expect(output).toContain('[REDACTED_PHI]');
    expect(output).toContain('ord_8F2K41');
  });

  it('scrubs inline emails and US phone numbers while preserving order IDs', () => {
    const raw = `Order ord_8F2K41 failed for ${fixtureEmail} / ${fixturePhone}`;
    const scrubbed = scrubPhiString(raw);

    expect(scrubbed).not.toContain(fixtureEmail);
    expect(scrubbed).not.toContain(fixturePhone);
    expect(scrubbed).toContain('[REDACTED_EMAIL]');
    expect(scrubbed).toContain('[REDACTED_PHONE]');
    expect(scrubbed).toContain('ord_8F2K41');
  });

  it('scrubs inline PHI strings in RedactingLoggerService log and warn calls', () => {
    const mockConfig = {
      get: (key: string) => (key === 'LOG_LEVEL' ? 'info' : undefined),
    } as unknown as AppConfigService;

    const service = new RedactingLoggerService(mockConfig);
    const pinoInst = (
      service as unknown as {
        pino: {
          info: (obj: Record<string, unknown>, msg: string) => void;
          warn: (obj: Record<string, unknown>, msg: string) => void;
        };
      }
    ).pino;

    const infoSpy = jest.spyOn(pinoInst, 'info').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(pinoInst, 'warn').mockImplementation(() => undefined);

    service.log(`Patient ${fixtureEmail} updated`, 'OrdersController');
    service.warn(`Contact ${fixturePhone} unreachable`, 'NotificationsProcessor');

    expect(infoSpy).toHaveBeenCalledWith(
      { context: 'OrdersController' },
      'Patient [REDACTED_EMAIL] updated',
    );
    expect(warnSpy).toHaveBeenCalledWith(
      { context: 'NotificationsProcessor' },
      'Contact [REDACTED_PHONE] unreachable',
    );
  });
});
