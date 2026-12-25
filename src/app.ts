import Fastify from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import rateLimit from '@fastify/rate-limit';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { config } from './config.ts';
import { pool, redis } from './db.ts';
import { AppError, registerErrorHandling } from './errors.ts';
import { authRoutes, registerJwt } from './auth.ts';
import { orderRoutes } from './orders.ts';
import { riderRoutes } from './riders.ts';
import { paymentRoutes } from './payments.ts';
import { supportRoutes } from './support.ts';
import { evalRoutes } from './eval.ts';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string;
  }
}

export async function buildApp(opts: { logger?: boolean } = {}) {
  const app = Fastify({
    logger: opts.logger ?? {
      level: process.env.LOG_LEVEL ?? 'info',
      // SSE clients pass the JWT as ?token=; never write it to logs
      serializers: { req: (r) => ({ method: r.method, url: r.url.replace(/([?&]token=)[^&]+/, '$1***') }) },
    },
    bodyLimit: 256 * 1024,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: 'array', allErrors: true } },
  });

  // keep the exact bytes: the payment webhook signature is computed over the raw body
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    req.rawBody = body as string;
    if (!body) return done(null, {});
    try {
      done(null, JSON.parse(body as string));
    } catch {
      done(new AppError(400, 'INVALID_JSON', 'Body is not valid JSON'), undefined);
    }
  });

  registerErrorHandling(app);

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live API',
        version: '1.0.0',
        description:
          'Order dispatch and live tracking. Errors always look like {"error":{"code","message","details"}}. ' +
          'Live tracking: GET /api/orders/{id}/track (Server-Sent Events).',
      },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  await app.register(rateLimit, {
    global: true,
    max: config.rateLimitPerMin,
    timeWindow: '1 minute',
    redis,
    nameSpace: 'rl:',
    // per caller (token) rather than per IP: many users share NAT/IPs, and a stolen token is what we cap
    keyGenerator: (req) => {
      const a = req.headers.authorization;
      return a ? createHash('sha1').update(a).digest('hex') : req.ip;
    },
    allowList: (req) => req.url.startsWith('/docs') || req.url === '/health',
    errorResponseBuilder: (_req, ctx) => new AppError(429, 'RATE_LIMITED', `Too many requests; retry in ${Math.ceil(ctx.ttl / 1000)}s`),
  });

  // Verification console: a single static page, read per request so edits show without a restart
  app.get('/', { schema: { hide: true }, config: { rateLimit: false } }, async (_req, reply) =>
    reply.type('text/html; charset=utf-8').send(await readFile(new URL('../public/index.html', import.meta.url))),
  );

  app.get('/health', { schema: { hide: true } }, async () => {
    await Promise.all([pool.query('SELECT 1'), redis.ping()]);
    return { ok: true };
  });

  await registerJwt(app);
  await app.register(authRoutes);
  await app.register(orderRoutes);
  await app.register(riderRoutes);
  await app.register(paymentRoutes);
  await app.register(supportRoutes);
  if (config.evalEnabled) await app.register(evalRoutes);
  return app;
}
