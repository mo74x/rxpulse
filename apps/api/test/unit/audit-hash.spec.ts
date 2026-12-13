import { computeAuditHash } from '../../src/audit/audit-hash';

describe('Audit hash-chain integrity', () => {
  it('produces identical hashes regardless of metadata key order and detects any tampering', () => {
    const h1 = computeAuditHash('GENESIS', {
      atIso: '2026-12-13T10:00:00.000Z',
      actor: 'webhook:bask',
      action: 'event.received',
      resource: 'order:ord_1',
      metadata: { a: 1, b: 'two' },
    });

    const h2 = computeAuditHash('GENESIS', {
      atIso: '2026-12-13T10:00:00.000Z',
      actor: 'webhook:bask',
      action: 'event.received',
      resource: 'order:ord_1',
      metadata: { b: 'two', a: 1 },
    });

    expect(h1).toBe(h2);

    const tampered = computeAuditHash('GENESIS', {
      atIso: '2026-12-13T10:00:00.000Z',
      actor: 'webhook:bask',
      action: 'event.received',
      resource: 'order:ord_2',
      metadata: { a: 1, b: 'two' },
    });

    expect(tampered).not.toBe(h1);
  });
});