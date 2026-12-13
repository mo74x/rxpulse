import { z } from 'zod';

const commaSeparatedList = z
  .string()
  .min(1)
  .transform((val) => val.split(',').map((s) => s.trim()).filter(Boolean))
  .refine((arr) => arr.length > 0, 'Must provide at least one secret');

const apiKeysSchema = z.string().transform((raw, ctx) => {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return z.record(z.string().min(8), z.array(z.string().min(1))).parse(parsed);
  } catch {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid API_KEYS_JSON' });
    return z.NEVER;
  }
});

const phiKeysSchema = z.string().transform((raw, ctx) => {
  try {
    const parsed = JSON.parse(raw) as Record<string, string>;
    const keyMap = new Map<number, Buffer>();
    for (const [verStr, b64] of Object.entries(parsed)) {
      const version = Number(verStr);
      if (!Number.isInteger(version) || version < 1) {
        throw new Error(`Invalid key version: ${verStr}`);
      }
      const buf = Buffer.from(b64, 'base64');
      if (buf.length !== 32) {
        throw new Error(`PHI key v${version} must be 32 bytes (got ${buf.length})`);
      }
      keyMap.set(version, buf);
    }
    if (keyMap.size === 0) throw new Error('At least one PHI key is required');
    return keyMap;
  } catch (err) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: err instanceof Error ? err.message : 'Invalid PHI_ENCRYPTION_KEYS_JSON',
    });
    return z.NEVER;
  }
});

export const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    APP_ROLE: z.enum(['all', 'api', 'worker']).default('all'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

    DATABASE_URL: z.string().url(),
    MIGRATION_DATABASE_URL: z.string().url().optional(),

    REDIS_HOST: z.string().min(1).default('localhost'),
    REDIS_PORT: z.coerce.number().int().default(6379),
    REDIS_PASSWORD: z.string().optional(),

    BASK_WEBHOOK_AUTH_MODE: z.enum(['shared_secret', 'hmac_sha256']).default('shared_secret'),
    BASK_WEBHOOK_SECRETS: commaSeparatedList,
    CARRIER_WEBHOOK_SECRETS: commaSeparatedList,
    WEBHOOK_TIMESTAMP_TOLERANCE_SEC: z.coerce.number().int().min(10).default(300),

    API_KEYS_JSON: apiKeysSchema,

    PHI_ACTIVE_KEY_VERSION: z.coerce.number().int().min(1),
    PHI_ENCRYPTION_KEYS_JSON: phiKeysSchema,

    EVENT_WORKER_CONCURRENCY: z.coerce.number().int().min(1).default(10),
    NOTIFICATION_WORKER_CONCURRENCY: z.coerce.number().int().min(1).default(10),
    SLA_SCAN_INTERVAL_MS: z.coerce.number().int().min(1000).default(60000),
    SWEEPER_INTERVAL_MS: z.coerce.number().int().min(5000).default(30000),

    MOCK_EMAIL_FAIL_RATE: z.coerce.number().min(0).max(1).default(0),
    MOCK_SMS_FAIL_RATE: z.coerce.number().min(0).max(1).default(0),
    MOCK_CRM_FAIL_RATE: z.coerce.number().min(0).max(1).default(0),

    ROUTING_HEALTH_WINDOW_HOURS: z.coerce.number().int().min(1).default(24),
    ROUTING_BREACH_THRESHOLD_PCT: z.coerce.number().min(0).max(100).default(25),
    ROUTING_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
    MOCK_PHARMACY_FAIL_JSON: z
      .string()
      .default('{"ph_summit":0.75}')
      .transform((raw, ctx) => {
        try {
          return z.record(z.string(), z.number().min(0).max(1)).parse(JSON.parse(raw));
        } catch {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid MOCK_PHARMACY_FAIL_JSON' });
          return z.NEVER;
        }
      }),
  })
  .superRefine((env, ctx) => {
    if (!env.PHI_ENCRYPTION_KEYS_JSON.has(env.PHI_ACTIVE_KEY_VERSION)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['PHI_ACTIVE_KEY_VERSION'],
        message: `Key version ${env.PHI_ACTIVE_KEY_VERSION} missing in PHI_ENCRYPTION_KEYS_JSON`,
      });
    }
  });

export type AppEnv = z.infer<typeof EnvSchema>;

export function validateEnv(raw: Record<string, unknown>): AppEnv {
  const result = EnvSchema.safeParse(raw);
  if (!result.success) {
    const details = result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }
  return result.data;
}