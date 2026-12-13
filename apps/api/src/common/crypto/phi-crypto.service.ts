import { Injectable } from '@nestjs/common';
import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import { WebhookEnvelope } from '@pipeline/contracts';
import { AppConfigService } from '../../config/app-config.service';

const CIPHERTEXT_PREFIX_RE = /^v(\d+):([^:]+):([^:]+):([^:]+)$/;

@Injectable()
export class PhiCryptoService {
  private readonly activeVersion: number;
  private readonly keys: Map<number, Buffer>;

  constructor(config: AppConfigService) {
    this.activeVersion = config.get('PHI_ACTIVE_KEY_VERSION');
    this.keys = config.get('PHI_ENCRYPTION_KEYS_JSON');
  }

  static isEncrypted(value: string | null | undefined): boolean {
    return typeof value === 'string' && CIPHERTEXT_PREFIX_RE.test(value);
  }

  getActiveKeyVersion(): number {
    return this.activeVersion;
  }

  encrypt(plaintext: string): string {
    const key = this.keys.get(this.activeVersion);
    if (!key) {
      throw new Error(`Active PHI key version v${this.activeVersion} not loaded`);
    }

    const iv = randomBytes(12); // 96-bit nonce (NIST SP 800-38D standard for GCM)
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return `v${this.activeVersion}:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
  }

  decrypt(ciphertext: string): string {
    const match = CIPHERTEXT_PREFIX_RE.exec(ciphertext);
    if (!match) {
      throw new Error('Malformed PHI ciphertext format');
    }

    const version = Number(match[1]);
    const key = this.keys.get(version);
    if (!key) {
      throw new Error(`PHI decryption key version v${version} not available`);
    }

    const iv = Buffer.from(match[2], 'base64');
    const authTag = Buffer.from(match[3], 'base64');
    const data = Buffer.from(match[4], 'base64');

    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);

    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  }

  /**
   * Returns a cloned envelope with direct patient identifiers encrypted
   * so plaintext PHI never touches raw_events.payload.
   */
  encryptEnvelopePhi(envelope: WebhookEnvelope): WebhookEnvelope {
    const p = envelope.data.patient;
    return {
      ...envelope,
      data: {
        ...envelope.data,
        patient: {
          id: p.id,
          ...(p.email !== undefined ? { email: this.encrypt(p.email) } : {}),
          ...(p.phone !== undefined ? { phone: this.encrypt(p.phone) } : {}),
          ...(p.full_name !== undefined ? { full_name: this.encrypt(p.full_name) } : {}),
        },
      },
    };
  }
}