export interface CandidateRule {
  ruleId: number;
  ruleName: string;
  priority: number;
  shipState: string | null;
  skuPattern: string | null;
  requiredCapability: string | null;
  pharmacyId: string;
  pharmacyActive: boolean;
  pharmacyCapabilities: string[];
}

export interface OrderRoutingContext {
  orderId: string;
  shipState: string | null;
  skus: string[];
}

export interface PlannedCandidate {
  ruleId: number;
  ruleName: string;
  priority: number;
  pharmacyId: string;
  breachRatePct: number;
  deprioritized: boolean;
}

export interface RoutingPlan {
  orderedCandidates: PlannedCandidate[];
  deprioritizedSkipped: PlannedCandidate[];
}

const COMPOUNDING_SKU_PREFIXES = ['SEMA-', 'TIRZ-'];

export function inferRequiredCapabilities(skus: ReadonlyArray<string>): Set<string> {
  const required = new Set<string>();
  for (const sku of skus) {
    const upper = sku.toUpperCase();
    if (COMPOUNDING_SKU_PREFIXES.some((p) => upper.startsWith(p))) {
      required.add('compounding');
    }
    if (upper.startsWith('SEMA-') || upper.startsWith('TIRZ-') || upper.startsWith('NAD-')) {
      required.add('cold_chain');
    }
  }
  return required;
}

/**
 * Pure, deterministic routing planner:
 * 1. Filters active rules matching ship_state, sku_pattern, and pharmacy capabilities.
 * 2. Deduplicates by pharmacy_id (keeping the highest-priority rule per pharmacy).
 * 3. Moves pharmacies whose SLA breach rate exceeds `breachThresholdPct` behind healthy
 *    pharmacies so degraded pharmacies are used only as last-resort fallbacks.
 */
export function buildRoutingPlan(
  order: OrderRoutingContext,
  rules: ReadonlyArray<CandidateRule>,
  breachRateByPharmacy: ReadonlyMap<string, number>,
  breachThresholdPct: number,
): RoutingPlan {
  const normalizedState = order.shipState?.trim().toUpperCase() ?? null;
  const orderSkusUpper = order.skus.map((s) => s.toUpperCase());
  const inferredCaps = inferRequiredCapabilities(order.skus);

  const matching = rules
    .filter((r) => {
      if (!r.pharmacyActive) return false;
      if (r.shipState && r.shipState.trim().toUpperCase() !== normalizedState) return false;
      if (r.skuPattern && !orderSkusUpper.includes(r.skuPattern.toUpperCase())) return false;
      if (r.requiredCapability && !r.pharmacyCapabilities.includes(r.requiredCapability)) {
        return false;
      }
      // Also enforce order-inferred capabilities (e.g., GLP-1 SKUs require compounding)
      for (const cap of inferredCaps) {
        if (!r.pharmacyCapabilities.includes(cap)) return false;
      }
      return true;
    })
    .sort((a, b) => a.priority - b.priority || a.ruleId - b.ruleId);

  // Deduplicate by pharmacyId, preserving highest-priority matching rule
  const seenPharmacies = new Set<string>();
  const healthy: PlannedCandidate[] = [];
  const unhealthy: PlannedCandidate[] = [];

  for (const rule of matching) {
    if (seenPharmacies.has(rule.pharmacyId)) continue;
    seenPharmacies.add(rule.pharmacyId);

    const breachRatePct = breachRateByPharmacy.get(rule.pharmacyId) ?? 0;
    const isUnhealthy = breachRatePct > breachThresholdPct;

    const candidate: PlannedCandidate = {
      ruleId: rule.ruleId,
      ruleName: rule.ruleName,
      priority: rule.priority,
      pharmacyId: rule.pharmacyId,
      breachRatePct,
      deprioritized: isUnhealthy,
    };

    if (isUnhealthy) {
      unhealthy.push(candidate);
    } else {
      healthy.push(candidate);
    }
  }

  return {
    orderedCandidates: [...healthy, ...unhealthy],
    deprioritizedSkipped: unhealthy,
  };
}