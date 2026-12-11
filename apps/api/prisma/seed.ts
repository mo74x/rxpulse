import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

const PHARMACIES = [
  { id: 'ph_northline', name: 'Northline Compounding (Fast)' },
  { id: 'ph_cascade', name: 'Cascade Health Rx (Fast)' },
  { id: 'ph_heartland', name: 'Heartland Fulfillment (Average)' },
  { id: 'ph_redwood', name: 'Redwood Pharmacy (Slow)' },
  { id: 'ph_summit', name: 'Summit Specialty Rx (Flaky)' },
];

const DEFAULT_POLICIES = [
  { fromStage: 'ORDERED', toStage: 'REVIEWED', targetSeconds: 4 * 3600 },
  { fromStage: 'REVIEWED', toStage: 'PRESCRIBED', targetSeconds: 12 * 3600 },
  { fromStage: 'PRESCRIBED', toStage: 'SENT_TO_PHARMACY', targetSeconds: 2 * 3600 },
  { fromStage: 'SENT_TO_PHARMACY', toStage: 'FULFILLED', targetSeconds: 24 * 3600 },
  { fromStage: 'FULFILLED', toStage: 'SHIPPED', targetSeconds: 48 * 3600 },
  { fromStage: 'SHIPPED', toStage: 'DELIVERED', targetSeconds: 7 * 24 * 3600 },
];

async function main() {
  for (const ph of PHARMACIES) {
    await prisma.pharmacy.upsert({
      where: { id: ph.id },
      update: { name: ph.name, active: true },
      create: ph,
    });
  }

  for (const p of DEFAULT_POLICIES) {
    await prisma.$executeRaw`
      INSERT INTO sla_policies (from_stage, to_stage, pharmacy_id, target_seconds)
      VALUES (${p.fromStage}, ${p.toStage}, NULL, ${p.targetSeconds})
      ON CONFLICT (from_stage, to_stage, pharmacy_id)
      DO UPDATE SET target_seconds = EXCLUDED.target_seconds, updated_at = now()
    `;
  }

  // Example pharmacy-specific tighter SLA override
  await prisma.$executeRaw`
    INSERT INTO sla_policies (from_stage, to_stage, pharmacy_id, target_seconds)
    VALUES ('SENT_TO_PHARMACY', 'FULFILLED', 'ph_northline', ${12 * 3600})
    ON CONFLICT (from_stage, to_stage, pharmacy_id)
    DO UPDATE SET target_seconds = EXCLUDED.target_seconds, updated_at = now()
  `;

  console.log(`Seeded ${PHARMACIES.length} pharmacies and ${DEFAULT_POLICIES.length + 1} SLA policies.`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());