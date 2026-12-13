import { randomBytes } from 'crypto';
import { PhiCryptoService } from '../../src/common/crypto/phi-crypto.service';
import { AppConfigService } from '../../src/config/app-config.service';

const makeCrypto = (activeVersion: number, keys: Map<number, Buffer>) =>
  new PhiCryptoService({
    get: (key: string) =>
      key === 'PHI_ACTIVE_KEY_VERSION' ? activeVersion : keys,
  } as unknown as AppConfigService);

describe('PhiCryptoService', () => {
  const keyV1 = randomBytes(32);
  const keyV2 = randomBytes(32);

  it('encrypts with random IVs, round-trips cleanly, and detects GCM tampering', () => {
    const svc = makeCrypto(1, new Map([[1, keyV1]]));

    const c1 = svc.encrypt('jane.doe@example.test');
    const c2 = svc.encrypt('jane.doe@example.test');
    expect(c1).not.toBe(c2); // Unique random IV every time
    expect(PhiCryptoService.isEncrypted(c1)).toBe(true);
    expect(svc.decrypt(c1)).toBe('jane.doe@example.test');

    // Flip a byte in the ciphertext -> GCM auth tag verification MUST throw
    const parts = c1.split(':');
    const badCt = Buffer.from(parts[3], 'base64');
    badCt[0] ^= 0xff;
    const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:${badCt.toString('base64')}`;
    expect(() => svc.decrypt(tampered)).toThrow();
  });

  it('supports zero-downtime key rotation from v1 to v2', () => {
    const svcV1 = makeCrypto(1, new Map([[1, keyV1]]));
    const oldCipher = svcV1.encrypt('+15550199');
    expect(oldCipher.startsWith('v1:')).toBe(true);

    // Rotate active key to v2 while retaining v1 for decryption
    const svcV2 = makeCrypto(2, new Map([[1, keyV1], [2, keyV2]]));
    const newCipher = svcV2.encrypt('+15550199');
    expect(newCipher.startsWith('v2:')).toBe(true);

    expect(svcV2.decrypt(oldCipher)).toBe('+15550199');
    expect(svcV2.decrypt(newCipher)).toBe('+15550199');
  });
});