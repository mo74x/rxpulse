import { Injectable, LoggerService } from '@nestjs/common';
import pino, { DestinationStream, Logger as PinoLogger } from 'pino';
import { AppConfigService } from '../../config/app-config.service';

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const PHONE_RE = /(?:\+1[-.\s]?)?\(?[2-9]\d{2}\)?[-.\s]?\d{3}[-.\s]?\d{4}/g;

export const PHI_REDACT_PATHS = [
  'email',
  'phone',
  'full_name',
  'fullName',
  'patient.email',
  'patient.phone',
  'patient.full_name',
  '*.email',
  '*.phone',
  '*.full_name',
  '*.fullName',
  '*.patient.email',
  '*.patient.phone',
  '*.patient.full_name',
  'headers["x-api-key"]',
  'headers["x-bask-secret"]',
  'headers["x-webhook-signature"]',
  'headers.authorization',
];

export function scrubPhiString(input: string): string {
  return input.replace(EMAIL_RE, '[REDACTED_EMAIL]').replace(PHONE_RE, '[REDACTED_PHONE]');
}

export function createRedactingPino(level: string, destination?: DestinationStream): PinoLogger {
  return pino(
    {
      level,
      redact: {
        paths: PHI_REDACT_PATHS,
        censor: '[REDACTED_PHI]',
      },
      base: { service: 'telehealth-order-pipeline' },
      timestamp: pino.stdTimeFunctions.isoTime,
    },
    destination,
  );
}

@Injectable()
export class RedactingLoggerService implements LoggerService {
  private readonly pino: PinoLogger;

  constructor(config: AppConfigService) {
    this.pino = createRedactingPino(config.get('LOG_LEVEL'));
  }

  private formatArgs(message: unknown, optionalParams: unknown[]): { obj: Record<string, unknown>; msg: string } {
    const obj: Record<string, unknown> = {};
    let msg = '';

    if (typeof message === 'string') {
      msg = scrubPhiString(message);
    } else if (message && typeof message === 'object') {
      Object.assign(obj, message);
    } else {
      msg = scrubPhiString(String(message));
    }

    // NestJS passes context string as the last optional param
    if (optionalParams.length > 0) {
      const last = optionalParams[optionalParams.length - 1];
      if (typeof last === 'string') {
        obj.context = last;
      }
      for (let i = 0; i < optionalParams.length - (typeof last === 'string' ? 1 : 0); i++) {
        const param = optionalParams[i];
        if (param && typeof param === 'object') {
          Object.assign(obj, param);
        }
      }
    }

    return { obj, msg };
  }

  log(message: unknown, ...optionalParams: unknown[]) {
    const { obj, msg } = this.formatArgs(message, optionalParams);
    this.pino.info(obj, msg);
  }

  error(message: unknown, ...optionalParams: unknown[]) {
    const { obj, msg } = this.formatArgs(message, optionalParams);
    this.pino.error(obj, msg);
  }

  warn(message: unknown, ...optionalParams: unknown[]) {
    const { obj, msg } = this.formatArgs(message, optionalParams);
    this.pino.warn(obj, msg);
  }

  debug(message: unknown, ...optionalParams: unknown[]) {
    const { obj, msg } = this.formatArgs(message, optionalParams);
    this.pino.debug(obj, msg);
  }

  verbose(message: unknown, ...optionalParams: unknown[]) {
    const { obj, msg } = this.formatArgs(message, optionalParams);
    this.pino.trace(obj, msg);
  }
}