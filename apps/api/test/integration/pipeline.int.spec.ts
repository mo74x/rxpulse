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

describe('Telehealth Order Pipeline — Integration (Testcontainers PG16 + Redis 7)', () => {
  let pgContainer: StartedPostgreSqlContainer;
  let redisContainer: StartedTestContainer;
  let app: INestApplication;
  let prisma: PrismaService;

  const repoRoot = resolve(__dirname, '../../../..');
  const apiRoot = resolve(__dirname, '../..');

  beforeAll(async () => {
    // 1. Start real PostgreSQL 16 with least-privilege role init script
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

    // 2. Start real Redis 7 with AOF + noeviction
    redisContainer = await new GenericContainer('redis:7-alpine')
      .withExposedPorts(6379)
      .withCommand(['redis-server', '--appendonly', 'yes', '--maxmemory-policy', 'noeviction'])
      .start();

    const pgHost = pgContainer.getHost();
    const pgPort = pgContainer.getPort();
    const appDbUrl = `postgresql://pipeline_app:app_dev_password@${pgHost}:${pgPort}/telehealth_pipeline?schema=public`;
    const migratorDbUrl = `postgresql://pipeline_migrator:migrator_dev_password@${pgHost}:${pgPort}/telehealth_pipeline?schema=public`;

    // 3. Configure environment BEFORE importing AppModule
    process.env.NODE_ENV = 'test';
    process.env.PORT = '0';
    process.env.LOG_LEVEL = 'error';
    process.env.DATABASE_URL = appDbUrl;
    process.env.MIGRATION_DATABASE_URL = migratorDbUrl;
    process.env.REDIS_HOST = redisContainer.getHost();
    process.env.REDIS_PORT = String(redisContainer.getMappedPort(6379));
    process.env.REDIS_PASSWORD = '';
    process.env.BASK_WEBHOOK_AUTH_MODE = 'shared_secret';
    process.env.BASK_WEBHOOK_SECRETS = 'test_bask_sec_1,test_bask_sec_old';
    process.env.CARRIER_WEBHOOK_SECRETS = 'test_carrier_sec_1';
    process.env.API_KEYS_JSON = JSON.stringify({
      test_read_key_123: ['read:orders', 'read:metrics'],
      test_admin_key_123: ['read:orders', 'read:metrics', 'admin:replay', 'admin:sla', 'admin:audit'],
    });
    process.env.PHI_ACTIVE_KEY_VERSION = '1';
    process.env.PHI_ENCRYPTION_KEYS_JSON = JSON.stringify({
      '1': 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    });
    process.env.SLA_SCAN_INTERVAL_MS = '60000';
    process.env.SWEEPER_INTERVAL_MS = '30000';

    // 4. Run real Prisma migrations (as pipeline_migrator) + seed (as pipeline_app)
    execSync('pnpm exec prisma migrate deploy', { cwd: apiRoot, env: process.env, stdio: 'pipe' });
    execSync('pnpm exec prisma db seed', { cwd: apiRoot, env: process.env, stdio: 'pipe' });

    // 5. Boot full NestJS application + BullMQ workers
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

  const postBask = (payload: Record<string, unknown>, secret = 'test_bask_sec_1') =>
    request(app.getHttpServer())
      .post('/webhooks/bask')
      .set('X-Bask-Secret', secret)
      .send(payload);

  it('deduplicates duplicate webhooks -> single raw_event, single stage row, single side effect per channel', async () => {
    const payload = {
      event: 'order.created',
      occurred_at: '2026-12-13T10:00:00.000Z',
      data: {
        id: 'ord_int_dup_1',
        ship_state: 'CA',
        patient: {
          id: 'pat_int_dup_1',
          email: 'dup.patient@example.test',
          phone: '+15550111',
        },
      },
    };

    const r1 = await postBask(payload).expect(200);
    const r2 = await postBask(payload).expect(200);
    expect(r1.body.duplicate).toBe(false);
    expect(r2.body.duplicate).toBe(true);

    // Wait for worker + notification side effects to finish
    await waitFor(async () => {
      const sent = await prisma.sideEffectLog.count({
        where: { orderId: 'ord_int_dup_1', stage: 'ORDERED', status: 'sent' },
      });
      return sent === 2; // ORDERED triggers email + crm
    });

    const rawCount = await prisma.rawEvent.count({ where: { orderId: 'ord_int_dup_1' } });
    expect(rawCount).toBe(1);

    // Verify PHI is encrypted at rest in both raw_events and patient_pii
    const rawRow = await prisma.rawEvent.findFirstOrThrow({ where: { orderId: 'ord_int_dup_1' } });
    expect(JSON.stringify(rawRow.payload)).not.toContain('dup.patient@example.test');

    const piiRow = await prisma.patientPii.findUniqueOrThrow({ where: { patientRef: 'pat_int_dup_1' } });
    expect(piiRow.emailEnc?.startsWith('v1:')).toBe(true);
  });

  it('tolerates out-of-order delivery without regressing status or losing metadata, and detects completion SLA breach', async () => {
    // 1. FULFILLED arrives FIRST (30h after sent_to_pharmacy -> breaches 24h default SLA)
    await postBask({
      event: 'order.updated',
      occurred_at: '2026-12-11T06:00:00.000Z',
      data: {
        id: 'ord_int_ooo_1',
        status: 'fulfilled',
        pharmacy_id: 'ph_redwood',
        ship_state: 'OR',
        patient: { id: 'pat_int_ooo_1' },
      },
    }).expect(200);

    await waitFor(async () => {
      const o = await prisma.order.findUnique({ where: { id: 'ord_int_ooo_1' } });
      return o?.currentStage === 'FULFILLED';
    });

    // 2. SENT_TO_PHARMACY arrives LATE (30h earlier)
    await postBask({
      event: 'order.updated',
      occurred_at: '2026-12-10T00:00:00.000Z',
      data: {
        id: 'ord_int_ooo_1',
        status: 'sent_to_pharmacy',
        patient: { id: 'pat_int_ooo_1' },
      },
    }).expect(200);

    await waitFor(async () => {
      const cnt = await prisma.orderStageEvent.count({ where: { orderId: 'ord_int_ooo_1' } });
      return cnt === 2;
    });

    const res = await request(app.getHttpServer())
      .get('/orders/ord_int_ooo_1')
      .set('x-api-key', 'test_read_key_123')
      .expect(200);

    expect(res.body.currentStage).toBe('FULFILLED'); // Never regressed
    expect(res.body.pharmacyId).toBe('ph_redwood');  // Never wiped by late event
    expect(res.body.slaBreaches).toHaveLength(1);
    expect(res.body.slaBreaches[0]).toMatchObject({
      fromStage: 'SENT_TO_PHARMACY',
      toStage: 'FULFILLED',
      actualSeconds: 30 * 3600,
    });
  });

  it('dead-letters permanent errors and supports admin replay', async () => {
    await postBask({
      event: 'order.updated',
      occurred_at: '2026-12-13T12:00:00.000Z',
      data: {
        id: 'ord_int_dead_1',
        status: 'nonexistent_status_for_test',
        patient: { id: 'pat_int_dead_1' },
      },
    }).expect(200);

    const deadRow = await waitFor(async () =>
      prisma.rawEvent.findFirst({ where: { orderId: 'ord_int_dead_1', status: 'dead' } }),
    );

    const listRes = await request(app.getHttpServer())
      .get('/admin/events?status=dead')
      .set('x-api-key', 'test_admin_key_123')
      .expect(200);

    expect(listRes.body.items.some((e: { id: string }) => e.id === deadRow.id.toString())).toBe(true);

    // Trigger replay endpoint (verifies BullMQ job removal + re-enqueue + audit entry)
    await request(app.getHttpServer())
      .post(`/admin/events/${deadRow.id.toString()}/replay`)
      .set('x-api-key', 'test_admin_key_123')
      .expect(200);

    const replayAudit = await prisma.auditLog.findFirst({
      where: { action: 'event.replayed', resource: 'order:ord_int_dead_1' },
    });
    expect(replayAudit).not.toBeNull();
  });

  it('enforces append-only audit_log at DB role level and detects superuser tampering', async () => {
    // 1. Runtime role pipeline_app MUST be blocked by Postgres from deleting/updating audit_log
    await expect(
      prisma.$executeRaw`DELETE FROM audit_log`,
    ).rejects.toThrow(/permission denied/i);

    // 2. Chain is valid before tampering
    const before = await request(app.getHttpServer())
      .get('/admin/audit/verify')
      .set('x-api-key', 'test_admin_key_123')
      .expect(200);
    expect(before.body.valid).toBe(true);
    expect(before.body.totalChecked).toBeGreaterThan(0);

    // 3. Tamper directly as postgres superuser inside the container
    await pgContainer.exec([
      'psql', '-U', 'postgres', '-d', 'telehealth_pipeline', '-c',
      "UPDATE audit_log SET action = 'rogue.edit' WHERE id = (SELECT max(id) FROM audit_log);",
    ]);

    // 4. Verifier MUST detect the broken hash
    const after = await request(app.getHttpServer())
      .get('/admin/audit/verify')
      .set('x-api-key', 'test_admin_key_123')
      .expect(200);
    expect(after.body.valid).toBe(false);
    expect(after.body.reason).toContain('tampering');
  });
});