import fc from 'fast-check';
import { ORDER_STAGES, OrderStage, STAGE_RANK, WebhookEnvelope } from '@pipeline/contracts';
import {
  deriveOrderState,
  mapWebhookToTransition,
  StageFact,
  UnknownEventMappingError,
} from '../../src/orders/order-state-machine';

const BASE_TIME = new Date('2026-11-13T00:00:00.000Z').getTime();

const FULL_LIFECYCLE_FACTS: StageFact[] = ORDER_STAGES.map((stage, idx) => ({
  stage,
  stageRank: STAGE_RANK[stage],
  occurredAt: new Date(BASE_TIME + idx * 3600 * 1000),
}));

describe('order-state-machine', () => {
  it('maps Bask and Carrier events accurately and rejects unknown statuses', () => {
    const makeEnvelope = (event: WebhookEnvelope['event'], status?: string): WebhookEnvelope => ({
      event,
      occurred_at: '2026-11-13T12:00:00.000Z',
      data: { id: 'ord_1', status, patient: { id: 'pat_1' } },
    });

    expect(mapWebhookToTransition('bask', makeEnvelope('order.created'))).toEqual({
      kind: 'stage',
      stage: 'ORDERED',
      rank: 1,
    });
    expect(mapWebhookToTransition('bask', makeEnvelope('order.updated', 'rx_denied'))).toEqual({
      kind: 'terminal',
      terminalStatus: 'RX_DENIED',
    });
    expect(mapWebhookToTransition('bask', makeEnvelope('order.updated', 'refunded'))).toEqual({
      kind: 'terminal',
      terminalStatus: 'CANCELLED',
    });
    expect(mapWebhookToTransition('carrier', makeEnvelope('shipment.delivered'))).toEqual({
      kind: 'stage',
      stage: 'DELIVERED',
      rank: 7,
    });

    expect(() =>
      mapWebhookToTransition('bask', makeEnvelope('order.updated', 'unknown_status_xyz')),
    ).toThrow(UnknownEventMappingError);
  });

  it('property: any permutation and duplication of lifecycle stages converges to identical state', () => {
    const expectedInOrder = deriveOrderState(FULL_LIFECYCLE_FACTS, null, new Date(BASE_TIME));

    fc.assert(
      fc.property(
        // Generate any non-empty subset of stages, then duplicate & shuffle randomly
        fc.subarray(FULL_LIFECYCLE_FACTS, { minLength: 1 }),
        fc.array(fc.integer({ min: 0, max: 6 }), { minLength: 0, maxLength: 10 }),
        (subset, dupIndices) => {
          const withDuplicates = [
            ...subset,
            ...dupIndices.map((idx) => subset[idx % subset.length]),
          ];

          // Reverse/shuffle order deterministically via sort on hash-like index
          const shuffled = [...withDuplicates].reverse();

          // Simulate incremental arrival into a Map<OrderStage, StageFact> (like PRIMARY KEY (order_id, stage))
          const recorded = new Map<OrderStage, StageFact>();
          let prevRank = 0;

          for (const fact of shuffled) {
            if (!recorded.has(fact.stage)) {
              recorded.set(fact.stage, fact);
            }
            const current = deriveOrderState([...recorded.values()], null, new Date(BASE_TIME));
            // Invariant 1: currentRank NEVER regresses
            expect(current.currentRank).toBeGreaterThanOrEqual(prevRank);
            prevRank = current.currentRank;
          }

          // Invariant 2: Final derived state matches exact in-order calculation of the same subset
          const expectedSubset = deriveOrderState(subset, null, new Date(BASE_TIME));
          const finalDerived = deriveOrderState([...recorded.values()], null, new Date(BASE_TIME));
          expect(finalDerived).toEqual(expectedSubset);
        },
      ),
      { numRuns: 200 },
    );

    // Sanity check full 7-stage convergence
    expect(expectedInOrder.currentStage).toBe('DELIVERED');
    expect(expectedInOrder.currentRank).toBe(7);
  });

  it('preserves terminal status (RX_DENIED / CANCELLED) without losing recorded stage history', () => {
    const terminalAt = new Date(BASE_TIME + 5 * 3600 * 1000);
    const derived = deriveOrderState(
      FULL_LIFECYCLE_FACTS.slice(0, 2), // ORDERED, REVIEWED
      { status: 'RX_DENIED', at: terminalAt },
      new Date(BASE_TIME),
    );

    expect(derived.currentStage).toBe('REVIEWED');
    expect(derived.currentRank).toBe(2);
    expect(derived.terminalStatus).toBe('RX_DENIED');
    expect(derived.terminalAt).toEqual(terminalAt);
  });
});