import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHash, timingSafeEqual } from 'crypto';
import { Request } from 'express';
import { AppConfigService } from '../../config/app-config.service';
import { SCOPES_KEY } from './require-scopes.decorator';

@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(
    private readonly config: AppConfigService,
    private readonly reflector: Reflector,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request & { actor?: string }>();
    const providedKey = req.headers['x-api-key'];

    if (typeof providedKey !== 'string' || providedKey.length === 0) {
      throw new UnauthorizedException('Missing x-api-key header');
    }

    const keyMap = this.config.get('API_KEYS_JSON');
    const providedDigest = createHash('sha256').update(providedKey).digest();

    let matchedScopes: string[] | null = null;
    for (const [configuredKey, scopes] of Object.entries(keyMap)) {
      const expectedDigest = createHash('sha256').update(configuredKey).digest();
      if (timingSafeEqual(providedDigest, expectedDigest)) {
        matchedScopes = scopes;
        break;
      }
    }

    if (!matchedScopes) {
      throw new UnauthorizedException('Invalid API key');
    }

    const requiredScopes =
      this.reflector.getAllAndOverride<string[]>(SCOPES_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? [];

    const missing = requiredScopes.filter((s) => !matchedScopes!.includes(s));
    if (missing.length > 0) {
      throw new ForbiddenException(`Missing required scope(s): ${missing.join(', ')}`);
    }

    // Attach non-sensitive actor identifier for audit logs
    req.actor = `api:${providedKey.slice(0, 8)}`;
    return true;
  }
}