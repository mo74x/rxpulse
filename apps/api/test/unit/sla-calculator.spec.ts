import { evaluateCompletedSegments, SlaPolicyRule } from '../../src/sla/sla-calculator';
import { StageFact } from '../../src/orders/order-state-machine';

const POLICIES: SlaPolicyRule[] = [
  { fromStage: 'ORDERED', toStage: 'REVIEWED', pharmacyId: null, targetSeconds: 4 * 3600 },
  { fromStage: 'REVIEWED', toStage: 'PRESCRIBED', pharmacyId: null, targetSeconds: 12 * 3600 },
  { fromStage: 'PRESCRIBED', toStage: 'SENT_TO_PHARMACY', pharmacyId: null, targetSeconds: 2 * 3600 },
  { fromStage: 'SENT_TO_PHARMACY', toStage: 'FULFILLED', pharmacyId: null, targetSeconds: 24 * 3600 },
  // Tighter override for ph_northline (12h instead of 24h)
  { fromStage: 'SENT_TO_PHARMACY', toStage: 'FULFILLED', pharmacyId: 'ph_northline', targetSeconds: 12 * 3600 },
];

const t = (hours: number) => new Date(Date.UTC(2026, 10, 13, 0, 0, 0) + hours * 3600 * 1000);

describe('sla-calculator', () => {
  it('uses pharmacy-specific policy over global default', () => {
    const facts: StageFact[] = [
      { stage: 'SENT_TO_PHARMACY', stageRank: 4, occurredAt: t(0) },
      { stage: 'FULFILLED', stageRank: 5, occurredAt: t(15) }, // 15h
    ];

    const northline = evaluateCompletedSegments('FULFILLED', facts, 'ph_northline', POLICIES);
    expect(northline).toHaveLength(1);
    expect(northline[0]).toMatchObject({
      targetSeconds: 12 * 3600,
      actualSeconds: 15 * 3600,
      derived: false,
      breached: true,
    });

    const redwood = evaluateCompletedSegments('FULFILLED', facts, 'ph_redwood', POLICIES);
    expect(redwood[0]).toMatchObject({
      targetSeconds: 24 * 3600,
      actualSeconds: 15 * 3600,
      derived: false,
      breached: false,
    });
  });

  it('sums targets and sets derived=true when an intermediate stage is skipped', () => {
    // REVIEWED (4h) + PRESCRIBED (12h) = 16h combined budget
    const facts: StageFact[] = [
      { stage: 'ORDERED', stageRank: 1, occurredAt: t(0) },
      { stage: 'PRESCRIBED', stageRank: 3, occurredAt: t(20) }, // 20h > 16h
    ];

    const res = evaluateCompletedSegments('PRESCRIBED', facts, null, POLICIES);
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({
      fromStage: 'ORDERED',
      toStage: 'PRESCRIBED',
      targetSeconds: 16 * 3600,
      actualSeconds: 20 * 3600,
      derived: true,
      breached: true,
    });
  });

  it('evaluates both backward and forward neighbors on out-of-order arrival', () => {
    const facts: StageFact[] = [
      { stage: 'ORDERED', stageRank: 1, occurredAt: t(0) },
      { stage: 'REVIEWED', stageRank: 2, occurredAt: t(5) },   // 5h > 4h (breach)
      { stage: 'PRESCRIBED', stageRank: 3, occurredAt: t(10) }, // 5h < 12h (ok)
    ];

    // REVIEWED arrives last (out of order)
    const res = evaluateCompletedSegments('REVIEWED', facts, null, POLICIES);
    expect(res).toHaveLength(2);
    expect(res[0]).toMatchObject({ fromStage: 'ORDERED', toStage: 'REVIEWED', breached: true });
    expect(res[1]).toMatchObject({ fromStage: 'REVIEWED', toStage: 'PRESCRIBED', breached: false });
  });
});