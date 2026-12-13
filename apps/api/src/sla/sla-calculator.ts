import { ORDER_STAGES, OrderStage, STAGE_RANK } from '@pipeline/contracts';
import { StageFact } from '../orders/order-state-machine';

export interface SlaPolicyRule {
  fromStage: OrderStage;
  toStage: OrderStage;
  pharmacyId: string | null;
  targetSeconds: number;
}

export interface EvaluatedSegment {
  fromStage: OrderStage;
  toStage: OrderStage;
  targetSeconds: number;
  actualSeconds: number;
  derived: boolean;
  breached: boolean;
}

export function getNextStage(stage: OrderStage): OrderStage | null {
  const idx = ORDER_STAGES.indexOf(stage);
  if (idx === -1 || idx >= ORDER_STAGES.length - 1) return null;
  return ORDER_STAGES[idx + 1];
}

/**
 * Resolves the SLA target for a single adjacent segment:
 * pharmacy-specific policy first, then global default (pharmacyId === null).
 */
export function resolveAdjacentTarget(
  fromStage: OrderStage,
  toStage: OrderStage,
  pharmacyId: string | null,
  policies: ReadonlyArray<SlaPolicyRule>,
): number | null {
  if (pharmacyId) {
    const specific = policies.find(
      (p) => p.fromStage === fromStage && p.toStage === toStage && p.pharmacyId === pharmacyId,
    );
    if (specific) return specific.targetSeconds;
  }

  const fallback = policies.find(
    (p) => p.fromStage === fromStage && p.toStage === toStage && p.pharmacyId === null,
  );
  return fallback ? fallback.targetSeconds : null;
}

/**
 * Resolves cumulative SLA target between any two stages (adjacent or skipped).
 * For skipped stages, sums each underlying adjacent segment's target.
 */
export function resolveSegmentTarget(
  fromStage: OrderStage,
  toStage: OrderStage,
  pharmacyId: string | null,
  policies: ReadonlyArray<SlaPolicyRule>,
): number | null {
  const fromIdx = ORDER_STAGES.indexOf(fromStage);
  const toIdx = ORDER_STAGES.indexOf(toStage);
  if (fromIdx === -1 || toIdx === -1 || toIdx <= fromIdx) return null;

  let totalTarget = 0;
  for (let i = fromIdx; i < toIdx; i++) {
    const segTarget = resolveAdjacentTarget(
      ORDER_STAGES[i],
      ORDER_STAGES[i + 1],
      pharmacyId,
      policies,
    );
    if (segTarget === null) return null;
    totalTarget += segTarget;
  }

  return totalTarget;
}

/**
 * Evaluates all SLA segments completed by the newly recorded stage (both backward and forward neighbors).
 */
export function evaluateCompletedSegments(
  landedStage: OrderStage,
  allFacts: ReadonlyArray<StageFact>,
  pharmacyId: string | null,
  policies: ReadonlyArray<SlaPolicyRule>,
): EvaluatedSegment[] {
  const sorted = [...allFacts].sort((a, b) => a.stageRank - b.stageRank);
  const idx = sorted.findIndex((f) => f.stage === landedStage);
  if (idx === -1) return [];

  const current = sorted[idx];
  const results: EvaluatedSegment[] = [];

  const evaluatePair = (earlier: StageFact, later: StageFact) => {
    const targetSeconds = resolveSegmentTarget(earlier.stage, later.stage, pharmacyId, policies);
    if (targetSeconds === null) return;

    const actualSeconds = Math.max(
      0,
      Math.round((later.occurredAt.getTime() - earlier.occurredAt.getTime()) / 1000),
    );
    const derived = STAGE_RANK[later.stage] - STAGE_RANK[earlier.stage] > 1;

    results.push({
      fromStage: earlier.stage,
      toStage: later.stage,
      targetSeconds,
      actualSeconds,
      derived,
      breached: actualSeconds > targetSeconds,
    });
  };

  // Backward neighbor (nearest earlier recorded stage -> landedStage)
  if (idx > 0) {
    evaluatePair(sorted[idx - 1], current);
  }

  // Forward neighbor (landedStage -> nearest later recorded stage, if out-of-order)
  if (idx < sorted.length - 1) {
    evaluatePair(current, sorted[idx + 1]);
  }

  return results;
}