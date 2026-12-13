import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import { execSync } from 'child_process';
import { resolve } from 'path';
import request from 'supertest';
import { PrismaService } from '../../src/common/prisma/prisma.service';

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 15_000,
  pollMs = 150,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe('Health-Aware Pharmacy Routing & Failover — Integration (PG16 + Redis 7)', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let redisContainer: StartedTestContainer;
  let app: INestApplication;
  let prisma: PrismaService;

  const repoRoot = resolve(__dirname, '../../../..');
  const apiRoot = resolve(__dirname, '../..');

  beforeAll(async () => {
    // 1. Start PostgreSQL 16 with least-privilege roles
    pgContainer = await new PostgreSqlContainer('postgres:16-alpine')
      .withDatabase('telehealth_pipeline')
      .withUsername('postgres')
      .withPassword('postgres_test_pass')
      .withCopyFilesToContainer([
        {
          source: resolve(repoRoot, 'docker/postgres/init-roles.sql'),
          target: '/docker-entrypoint-initdb.d/01-init-roles.sql',
        },
      ])
      .start();

    // 2. Start Redis 7 with AOF + noeviction
    redisContainer = await new GenericContainer('redis:7-alpine')
      .withExposedPorts(6379)
      .withCommand(['redis-server', '--appendonly', 'yes', '--maxmemory-policy', 'noeviction'])
      .start();

    const pgHost = pgContainer.getHost();
    const pgPort = pgContainer.getPort();

    // 3. Configure deterministic mock failure rates (ph_summit fails 100% of intake attempts)
    process.env.NODE_ENV = 'test';
    process.env.APP_ROLE = 'all';
    process.env.PORT = '0';
    process.env.LOG_LEVEL = 'error';
    process.env.DATABASE_URL = `postgresql://pipeline_app:app_dev_password@${pgHost}:${pgPort}/telehealth_pipeline?schema=public`;
    process.env.MIGRATION_DATABASE_URL = `postgresql://pipeline_migrator:migrator_dev_password@${pgHost}:${pgPort}/telehealth_pipeline?schema=public`;
    process.env.REDIS_HOST = redisContainer.getHost();
    process.env.REDIS_PORT = String(redisContainer.getMappedPort(6379));
    process.env.REDIS_PASSWORD = '';
    process.env.BASK_WEBHOOK_AUTH_MODE = 'shared_secret';
    process.env.BASK_WEBHOOK_SECRETS = 'test_bask_sec_1';
    process.env.CARRIER_WEBHOOK_SECRETS = 'test_carrier_sec_1';
    process.env.API_KEYS_JSON = JSON.stringify({
      test_read_key_123: ['read:orders', 'read:metrics'],
      test_admin_key_123: ['read:orders', 'read:metrics', 'admin:replay', 'admin:sla', 'admin:audit'],
    });
    process.env.PHI_ACTIVE_KEY_VERSION = '1';
    process.env.PHI_ENCRYPTION_KEYS_JSON = JSON.stringify({
      '1': 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    });
    process.env.ROUTING_HEALTH_WINDOW_HOURS = '24';
    process.env.ROUTING_BREACH_THRESHOLD_PCT = '25';
    process.env.ROUTING_MAX_ATTEMPTS = '3';
    process.env.MOCK_PHARMACY_FAIL_JSON = JSON.stringify({ ph_summit: 1.0 });

    // 4. Apply migrations + seed pharmacies, SLA policies, and routing rules
    execSync('pnpm prisma migrate deploy', { cwd: apiRoot, env: process.env, stdio: 'pipe' });
    execSync('pnpm prisma db seed', { cwd: apiRoot, env: process.env, stdio: 'pipe' });

    // 5. Boot NestJS HTTP server + BullMQ workers
    const { AppModule } = await import('../../src/app.module');
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication({ rawBody: true });
    await app.init();
    prisma = app.get(PrismaService);
  }, 120_000);

  afterAll(async () => {
    if (app) await app.close();
    if (redisContainer) await redisContainer.stop();
    if (pgContainer) await pgContainer.stop();
  });

  const postBask = (payload: Record<string, unknown>) =>
    request(app.getHttpServer())
      .post('/webhooks/bask')
      .set('X-Bask-Secret', 'test_bask_sec_1')
      .send(payload);

  it('fails over from ph_summit to ph_heartland on TX cold-chain order and records full decision trail', async () => {
    // 1. Order created in TX with NAD-100 (cold_chain capability) and no preset pharmacy_id
    await postBask({
      event: 'order.created',
      occurred_at: '2026-12-13T10:00:00.000Z',
      data: {
        id: 'ord_failover_tx_1',
        ship_state: 'TX',
        patient: { id: 'pat_failover_1', email: 'tx.patient@example.test' },
        items: [{ sku: 'NAD-100', qty: 1 }],
      },
    }).expect(200);

    await waitFor(async () =>
      prisma.order.findUnique({ where: { id: 'ord_failover_tx_1' } }),
    );

    // 2. Prescription created -> triggers automatic routing engine
    await postBask({
      event: 'prescription.created',
      occurred_at: '2026-12-13T10:30:00.000Z',
      data: {
        id: 'ord_failover_tx_1',
        patient: { id: 'pat_failover_1' },
      },
    }).expect(200);

    // Wait until failover completes and assigns ph_heartland
    await waitFor(async () => {
      const order = await prisma.order.findUnique({ where: { id: 'ord_failover_tx_1' } });
      return order?.pharmacyId === 'ph_heartland';
    });

    // 3. Query GET /orders/:id/routing and verify both attempt 1 (fail) and attempt 2 (assigned)
    const routingRes = await request(app.getHttpServer())
      .get('/orders/ord_failover_tx_1/routing')
      .set('x-api-key', 'test_read_key_123')
      .expect(200);

    expect(routingRes.body.assignedPharmacyId).toBe('ph_heartland');
    expect(routingRes.body.decisionCount).toBe(2);

    const [firstAttempt, secondAttempt] = routingRes.body.decisions;
    expect(firstAttempt).toMatchObject({
      attempt: 1,
      pharmacyId: 'ph_summit',
      ruleName: 'Texas Cold-Chain Primary',
    });
    expect(['rejected', 'timeout']).toContain(firstAttempt.outcome);

    expect(secondAttempt).toMatchObject({
      attempt: 2,
      pharmacyId: 'ph_heartland',
      ruleName: 'Texas Cold-Chain Failover',
      outcome: 'assigned',
    });

    // 4. Verify audit_log captured order.routed
    const auditEntry = await prisma.auditLog.findFirst({
      where: { action: 'order.routed', resource: 'order:ord_failover_tx_1' },
    });
    expect(auditEntry).not.toBeNull();
  });

  it('deprioritizes ph_northline after an SLA breach and routes CA compounding orders to healthy backup ph_redwood', async () => {
    // 1. Feed an order to ph_northline that takes 16h to fulfill (breaches ph_northline's 12h SLA override)
    await postBask({
      event: 'order.updated',
      occurred_at: '2026-12-13T00:00:00.000Z',
      data: {
        id: 'ord_northline_breach_1',
        status: 'sent_to_pharmacy',
        pharmacy_id: 'ph_northline',
        ship_state: 'CA',
        patient: { id: 'pat_ca_breach_1' },
      },
    }).expect(200);

    await postBask({
      event: 'order.updated',
      occurred_at: '2026-12-13T16:00:00.000Z', // 16h > 12h target
      data: {
        id: 'ord_northline_breach_1',
        status: 'fulfilled',
        pharmacy_id: 'ph_northline',
        ship_state: 'CA',
        patient: { id: 'pat_ca_breach_1' },
      },
    }).expect(200);

    // Wait for completion-time SLA breach to be persisted for ph_northline
    await waitFor(async () =>
      prisma.slaBreach.findFirst({
        where: { orderId: 'ord_northline_breach_1', pharmacyId: 'ph_northline' },
      }),
    );

    // 2. Now submit a new CA compounding order (SEMA-2.5) with no preset pharmacy
    //    Normally Rule 1 (priority 10) picks ph_northline, and Rule 2 (priority 20) is ph_redwood.
    //    Because ph_northline now has a 100% breach rate (>25% threshold), it must be deprioritized.
    await postBask({
      event: 'order.created',
      occurred_at: '2026-12-13T17:00:00.000Z',
      data: {
        id: 'ord_deprio_ca_1',
        ship_state: 'CA',
        patient: { id: 'pat_ca_new_1', email: 'ca.patient@example.test' },
        items: [{ sku: 'SEMA-2.5', qty: 1 }],
      },
    }).expect(200);

    await waitFor(async () =>
      prisma.order.findUnique({ where: { id: 'ord_deprio_ca_1' } }),
    );

    await postBask({
      event: 'prescription.created',
      occurred_at: '2026-12-13T17:15:00.000Z',
      data: {
        id: 'ord_deprio_ca_1',
        patient: { id: 'pat_ca_new_1' },
      },
    }).expect(200);

    // Wait for routing engine to assign healthy backup ph_redwood
    await waitFor(async () => {
      const order = await prisma.order.findUnique({ where: { id: 'ord_deprio_ca_1' } });
      return order?.pharmacyId === 'ph_redwood';
    });

    // 3. Verify decision trail explicitly records ph_northline deprioritization + ph_redwood assignment
    const routingRes = await request(app.getHttpServer())
      .get('/orders/ord_deprio_ca_1/routing')
      .set('x-api-key', 'test_read_key_123')
      .expect(200);

    expect(routingRes.body.assignedPharmacyId).toBe('ph_redwood');
    expect(routingRes.body.decisionCount).toBe(2);

    const [deprioritizedDecision, assignedDecision] = routingRes.body.decisions;
    expect(deprioritizedDecision).toMatchObject({
      attempt: 0,
      pharmacyId: 'ph_northline',
      ruleName: 'West Coast Compounding Primary',
      outcome: 'deprioritized',
      breachRatePct: 100,
    });
    expect(deprioritizedDecision.reason).toContain('exceeds 25% threshold');

    expect(assignedDecision).toMatchObject({
      attempt: 1,
      pharmacyId: 'ph_redwood',
      ruleName: 'West Coast Compounding Backup',
      outcome: 'assigned',
      breachRatePct: 0,
    });
  });

  it('records routing.exhausted in audit_log when all matching pharmacies reject or time out', async () => {
    // Add an isolated state rule ('AK') pointing solely to ph_summit (which fails 100%)
    await prisma.routingRule.create({
      data: {
        id: 99,
        name: 'Alaska Specialty Only',
        priority: 1,
        shipState: 'AK',
        requiredCapability: 'specialty',
        pharmacyId: 'ph_summit',
        active: true,
      },
    });

    await postBask({
      event: 'order.created',
      occurred_at: '2026-12-13T18:00:00.000Z',
      data: {
        id: 'ord_exhausted_ak_1',
        ship_state: 'AK',
        patient: { id: 'pat_ak_1' },
      },
    }).expect(200);

    await waitFor(async () =>
      prisma.order.findUnique({ where: { id: 'ord_exhausted_ak_1' } }),
    );

    await postBask({
      event: 'prescription.created',
      occurred_at: '2026-12-13T18:10:00.000Z',
      data: {
        id: 'ord_exhausted_ak_1',
        patient: { id: 'pat_ak_1' },
      },
    }).expect(200);

    const exhaustedAudit = await waitFor(async () =>
      prisma.auditLog.findFirst({
        where: { action: 'routing.exhausted', resource: 'order:ord_exhausted_ak_1' },
      }),
    );

    expect(exhaustedAudit).not.toBeNull();

    const order = await prisma.order.findUniqueOrThrow({ where: { id: 'ord_exhausted_ak_1' } });
    expect(order.pharmacyId).toBeNull();
  });
});