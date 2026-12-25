const env = process.env;
const num = (v: string | undefined, d: number) => (v === undefined || v === '' ? d : Number(v));

export const config = {
  port: num(env.PORT, 3000),
  databaseUrl: env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/tomato',
  redisUrl: env.REDIS_URL ?? 'redis://localhost:6379',
  jwtSecret: env.JWT_SECRET ?? 'dev-only-change-me',
  webhookSecret: env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
  webhookToleranceSec: num(env.WEBHOOK_TOLERANCE_SEC, 300),
  evalEnabled: env.EVAL_ENABLED === 'true',
  adminEmail: env.ADMIN_EMAIL ?? 'admin@tomato.local',
  adminPassword: env.ADMIN_PASSWORD, // admin is only seeded when this is set
  // 'all' = API + dispatch worker in one process; 'api' / 'worker' to scale them apart
  role: (env.PROCESS_ROLE ?? 'all') as 'all' | 'api' | 'worker',
  offerTtlMs: num(env.OFFER_TTL_MS, 30_000),
  riderOfflineMs: num(env.RIDER_OFFLINE_MS, 60_000),
  dispatchRadiusKm: num(env.DISPATCH_RADIUS_KM, 3),
  dispatchMaxRadiusKm: num(env.DISPATCH_MAX_RADIUS_KM, 12),
  dispatchConcurrency: num(env.DISPATCH_CONCURRENCY, 16),
  baseDeliveryFee: num(env.BASE_DELIVERY_FEE, 30),
  rateLimitPerMin: num(env.RATE_LIMIT_PER_MIN, 1200),
  anthropicModel: env.ANTHROPIC_MODEL ?? 'claude-opus-5-5',
  aiEnabled: Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN),
};
