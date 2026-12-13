import 'dotenv/config';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

const PHARMACIES = [
  { id: 'ph_northline', name: 'Northline Compounding (Fast)', capabilities: ['compounding', 'cold_chain'] },
  { id: 'ph_cascade', name: 'Cascade Health Rx (Fast)', capabilities: ['cold_chain'] },
  { id: 'ph_heartland', name: 'Heartland Fulfillment (Average)', capabilities: ['cold_chain'] },
  { id: 'ph_redwood', name: 'Redwood Pharmacy (Slow)', capabilities: ['compounding', 'cold_chain'] },
  { id: 'ph_summit', name: 'Summit Specialty Rx (Flaky)', capabilities: ['compounding', 'cold_chain', 'specialty'] },
];

const DEFAULT_POLICIES = [
  { fromStage: 'ORDERED', toStage: 'REVIEWED', targetSeconds: 4 * 3600 },
  { fromStage: 'REVIEWED', toStage: 'PRESCRIBED', targetSeconds: 12 * 3600 },
  { fromStage: 'PRESCRIBED', toStage: 'SENT_TO_PHARMACY', targetSeconds: 2 * 3600 },
  { fromStage: 'SENT_TO_PHARMACY', toStage: 'FULFILLED', targetSeconds: 24 * 3600 },
  { fromStage: 'FULFILLED', toStage: 'SHIPPED', targetSeconds: 48 * 3600 },
  { fromStage: 'SHIPPED', toStage: 'DELIVERED', targetSeconds: 7 * 24 * 3600 },
];

const ROUTING_RULES = [
  { id: 1, name: 'West Coast Compounding Primary', priority: 10, shipState: 'CA', skuPattern: null, requiredCapability: 'compounding', pharmacyId: 'ph_northline' },
  { id: 2, name: 'West Coast Compounding Backup', priority: 20, shipState: 'CA', skuPattern: null, requiredCapability: 'compounding', pharmacyId: 'ph_redwood' },
  { id: 3, name: 'Texas Cold-Chain Primary', priority: 10, shipState: 'TX', skuPattern: null, requiredCapability: 'cold_chain', pharmacyId: 'ph_summit' },
  { id: 4, name: 'Texas Cold-Chain Failover', priority: 20, shipState: 'TX', skuPattern: null, requiredCapability: 'cold_chain', pharmacyId: 'ph_heartland' },
  { id: 5, name: 'National Compounding Primary', priority: 50, shipState: null, skuPattern: null, requiredCapability: 'compounding', pharmacyId: 'ph_northline' },
  { id: 6, name: 'National Cold-Chain Fallback 1', priority: 80, shipState: null, skuPattern: null, requiredCapability: 'cold_chain', pharmacyId: 'ph_cascade' },
  { id: 7, name: 'National Cold-Chain Fallback 2', priority: 90, shipState: null, skuPattern: null, requiredCapability: 'cold_chain', pharmacyId: 'ph_heartland' },
];

async function main() {
  for (const ph of PHARMACIES) {
    await prisma.pharmacy.upsert({
      where: { id: ph.id },
      update: { name: ph.name, capabilities: ph.capabilities, active: true },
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

  await prisma.$executeRaw`
    INSERT INTO sla_policies (from_stage, to_stage, pharmacy_id, target_seconds)
    VALUES ('SENT_TO_PHARMACY', 'FULFILLED', 'ph_northline', ${12 * 3600})
    ON CONFLICT (from_stage, to_stage, pharmacy_id)
    DO UPDATE SET target_seconds = EXCLUDED.target_seconds, updated_at = now()
  `;

  for (const r of ROUTING_RULES) {
    await prisma.routingRule.upsert({
      where: { id: r.id },
      update: {
        name: r.name,
        priority: r.priority,
        shipState: r.shipState,
        skuPattern: r.skuPattern,
        requiredCapability: r.requiredCapability,
        pharmacyId: r.pharmacyId,
        active: true,
      },
      create: r,
    });
  }

  console.log(`Seeded ${PHARMACIES.length} pharmacies, ${DEFAULT_POLICIES.length + 1} SLA policies, and ${ROUTING_RULES.length} routing rules.`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });