import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  Injectable,
  RawBodyRequest,
  UnauthorizedException,
  Optional
} from '@nestjs/common';
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { Request } from 'express';
import { WebhookSource, WebhookSourceSchema } from '@pipeline/contracts';
import { AppConfigService } from '../config/app-config.service';
import { PrometheusService } from '../metrics/prometheus.service';
@Injectable()
export class WebhookAuthGuard implements CanActivate {
  constructor(private readonly config: AppConfigService,
    @Optional() private readonly prom?: PrometheusService,
  ) { }

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<RawBodyRequest<Request>>();

    const parsedSource = WebhookSourceSchema.safeParse(req.params?.source);
    if (!parsedSource.success) {
      throw new BadRequestException(`Unsupported webhook source: ${req.params?.source}`);
    }

    const source: WebhookSource = parsedSource.data;
    const secrets =
      source === 'bask'
        ? this.config.get('BASK_WEBHOOK_SECRETS')
        : this.config.get('CARRIER_WEBHOOK_SECRETS');

    // Bask uses configured mode (default: shared_secret); carrier always uses hmac_sha256
    const mode = source === 'bask' ? this.config.get('BASK_WEBHOOK_AUTH_MODE') : 'hmac_sha256';

    try {
      if (mode === 'shared_secret') {
        return this.verifySharedSecret(req, secrets);
      }
      return this.verifyHmacSignature(req, secrets);
    } catch (err) {
      if (err instanceof UnauthorizedException) {
        this.prom?.webhookRequestsTotal.inc({ source, result: 'invalid_signature' });
      }
      throw err;
    }
  }

  private verifySharedSecret(req: Request, secrets: string[]): boolean {
    const provided = req.headers['x-bask-secret'];
    if (typeof provided !== 'string' || provided.length === 0) {
      throw new UnauthorizedException('Missing X-Bask-Secret header');
    }

    // Compare SHA-256 digests so timingSafeEqual never throws on mismatched lengths
    const providedDigest = createHash('sha256').update(provided).digest();
    const matched = secrets.some((secret) => {
      const expectedDigest = createHash('sha256').update(secret).digest();
      return timingSafeEqual(providedDigest, expectedDigest);
    });

    if (!matched) {
      throw new UnauthorizedException('Invalid webhook secret');
    }
    return true;
  }

  private verifyHmacSignature(req: RawBodyRequest<Request>, secrets: string[]): boolean {
    const sigHeader = req.headers['x-webhook-signature'] ?? req.headers['x-bask-signature'];
    if (typeof sigHeader !== 'string' || sigHeader.length === 0) {
      throw new UnauthorizedException('Missing webhook signature header');
    }

    if (!req.rawBody || req.rawBody.length === 0) {
      throw new UnauthorizedException('Missing raw request body for signature verification');
    }

    // Parse "t=<unix_seconds>,v1=<hex_digest>"
    const parts = Object.fromEntries(
      sigHeader.split(',').map((pair) => {
        const [k, ...rest] = pair.trim().split('=');
        return [k, rest.join('=')];
      }),
    );

    const timestamp = Number(parts.t);
    const providedHex = parts.v1;
    if (!Number.isFinite(timestamp) || !providedHex) {
      throw new UnauthorizedException('Malformed signature header');
    }

    // Replay protection window
    const toleranceSec = this.config.get('WEBHOOK_TIMESTAMP_TOLERANCE_SEC');
    const nowSec = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSec - timestamp) > toleranceSec) {
      throw new UnauthorizedException('Webhook timestamp outside tolerance window');
    }

    const signedPayload = `${timestamp}.${req.rawBody.toString('utf8')}`;
    const providedBuf = Buffer.from(providedHex, 'hex');

    const matched = secrets.some((secret) => {
      const expectedHex = createHmac('sha256', secret).update(signedPayload).digest('hex');
      const expectedBuf = Buffer.from(expectedHex, 'hex');
      return providedBuf.length === expectedBuf.length && timingSafeEqual(providedBuf, expectedBuf);
    });

    if (!matched) {
      throw new UnauthorizedException('Invalid HMAC signature');
    }
    return true;
  }
}