import { buildRoutingPlan, CandidateRule } from '../../src/routing/routing-planner';

const RULES: CandidateRule[] = [
  {
    ruleId: 1,
    ruleName: 'CA Compounding Primary',
    priority: 10,
    shipState: 'CA',
    skuPattern: null,
    requiredCapability: 'compounding',
    pharmacyId: 'ph_northline',
    pharmacyActive: true,
    pharmacyCapabilities: ['compounding', 'cold_chain'],
  },
  {
    ruleId: 2,
    ruleName: 'CA Compounding Backup',
    priority: 20,
    shipState: 'CA',
    skuPattern: null,
    requiredCapability: 'compounding',
    pharmacyId: 'ph_redwood',
    pharmacyActive: true,
    pharmacyCapabilities: ['compounding', 'cold_chain'],
  },
  {
    ruleId: 3,
    ruleName: 'National Cold-Chain Only',
    priority: 30,
    shipState: null,
    skuPattern: null,
    requiredCapability: 'cold_chain',
    pharmacyId: 'ph_cascade',
    pharmacyActive: true,
    pharmacyCapabilities: ['cold_chain'], // Lacks 'compounding'
  },
];

describe('routing-planner', () => {
  it('filters out pharmacies lacking inferred compounding capability for GLP-1 SKUs', () => {
    const plan = buildRoutingPlan(
      { orderId: 'ord_1', shipState: 'CA', skus: ['SEMA-2.5'] },
      RULES,
      new Map(),
      25,
    );

    expect(plan.orderedCandidates.map((c) => c.pharmacyId)).toEqual(['ph_northline', 'ph_redwood']);
    expect(plan.deprioritizedSkipped).toHaveLength(0);
  });

  it('deprioritizes an unhealthy primary pharmacy behind a healthy backup when breach rate exceeds threshold', () => {
    const breachRates = new Map<string, number>([
      ['ph_northline', 45.0], // Exceeds 25% threshold
      ['ph_redwood', 5.0],    // Healthy
    ]);

    const plan = buildRoutingPlan(
      { orderId: 'ord_2', shipState: 'CA', skus: ['TIRZ-5.0'] },
      RULES,
      breachRates,
      25,
    );

    // Healthy backup moves ahead; unhealthy primary stays at the end as last-resort fallback
    expect(plan.orderedCandidates.map((c) => c.pharmacyId)).toEqual(['ph_redwood', 'ph_northline']);
    expect(plan.deprioritizedSkipped).toHaveLength(1);
    expect(plan.deprioritizedSkipped[0].pharmacyId).toBe('ph_northline');
  });
});