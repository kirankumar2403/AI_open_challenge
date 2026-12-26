import type { FastifyInstance, FastifyRequest } from 'fastify';
import fastifyJwt from '@fastify/jwt';
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { config } from './config.ts';
import { pool, tx } from './db.ts';
import { AppError, errorSchema, forbidden } from './errors.ts';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export type Principal = { sub: string; role: Role };

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: Principal;
    user: Principal;
  }
}

const scrypt = promisify(scryptCb) as (p: string, s: Buffer, n: number) => Promise<Buffer>;

async function hashPassword(pw: string) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scrypt(pw, salt, 32)).toString('hex')}`;
}
async function checkPassword(pw: string, stored: string) {
  const [salt, hash] = stored.split(':');
  const got = await scrypt(pw, Buffer.from(salt, 'hex'), 32);
  return timingSafeEqual(got, Buffer.from(hash, 'hex'));
}

export let signToken: (p: Principal) => string;

/** preHandler factory: authenticates (Bearer header, or ?token= for EventSource) and checks role. */
export function auth(...roles: Role[]) {
  return async (req: FastifyRequest) => {
    const q = req.query as { token?: string } | undefined;
    try {
      if (!req.headers.authorization && q?.token) req.user = req.server.jwt.verify<Principal>(q.token);
      else await req.jwtVerify();
    } catch {
      throw new AppError(401, 'UNAUTHORIZED', 'Missing or invalid bearer token');
    }
    if (roles.length && !roles.includes(req.user.role)) throw forbidden(`Requires role: ${roles.join(' or ')}`);
  };
}

export async function seedAdmin() {
  if (!config.adminPassword) return;
  await pool.query(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin','Admin',$1,$2) ON CONFLICT (email) DO NOTHING`,
    [config.adminEmail, await hashPassword(config.adminPassword)],
  );
}

const credentials = {
  type: 'object',
  required: ['email', 'password'],
  properties: { email: { type: 'string', format: 'email', maxLength: 200 }, password: { type: 'string', minLength: 8, maxLength: 200 } },
};
const tokenResponse = { type: 'object', properties: { id: { type: 'string' }, role: { type: 'string' }, token: { type: 'string' } } };

/** Registered at the root (not inside a route plugin) so every route can verify tokens. */
export async function registerJwt(app: FastifyInstance) {
  await app.register(fastifyJwt, { secret: config.jwtSecret, sign: { expiresIn: '24h' } });
  signToken = (p) => app.jwt.sign(p);
}

export async function authRoutes(app: FastifyInstance) {
  app.post('/api/auth/register', {
    schema: {
      tags: ['auth'],
      summary: 'Register a customer, restaurant or rider (admins are seeded from env)',
      body: {
        ...credentials,
        required: ['email', 'password', 'name', 'role'],
        properties: {
          ...credentials.properties,
          name: { type: 'string', minLength: 1, maxLength: 120 },
          role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] },
          lat: { type: 'number', minimum: -90, maximum: 90 },
          lng: { type: 'number', minimum: -180, maximum: 180 },
          capacity: { type: 'integer', minimum: 1, maximum: 10 },
        },
        additionalProperties: false,
      },
      response: { 201: tokenResponse, 400: errorSchema, 409: errorSchema },
    },
  }, async (req, reply) => {
    const b = req.body as { email: string; password: string; name: string; role: Role; lat?: number; lng?: number; capacity?: number };
    if (b.role === 'restaurant' && (b.lat === undefined || b.lng === undefined)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Restaurants need lat and lng');
    }
    const hash = await hashPassword(b.password);
    const id = await createUser({ role: b.role, name: b.name, email: b.email.toLowerCase(), passwordHash: hash, lat: b.lat, lng: b.lng, capacity: b.capacity })
      .catch((e) => {
        if (e.code === '23505') throw new AppError(409, 'EMAIL_TAKEN', 'Email already registered');
        throw e;
      });
    return reply.status(201).send({ id, role: b.role, token: signToken({ sub: id, role: b.role }) });
  });

  app.post('/api/auth/login', {
    schema: { tags: ['auth'], summary: 'Exchange email + password for a JWT', body: credentials, response: { 200: tokenResponse, 401: errorSchema } },
  }, async (req) => {
    const b = req.body as { email: string; password: string };
    const { rows } = await pool.query('SELECT id, role, password_hash FROM users WHERE email = $1', [b.email.toLowerCase()]);
    if (!rows[0]?.password_hash || !(await checkPassword(b.password, rows[0].password_hash))) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Wrong email or password');
    }
    return { id: rows[0].id, role: rows[0].role, token: signToken({ sub: rows[0].id, role: rows[0].role }) };
  });

  app.get('/api/admin/actors', {
    onRequest: auth('admin'),
    schema: { tags: ['admin'], summary: 'List customers, kitchens and riders for the admin console', security: [{ bearer: [] }] },
  }, async () => {
    const { rows } = await pool.query(`
      SELECT u.id, u.role, u.name, u.lat, u.lng, r.capacity, r.load
        FROM users u
        LEFT JOIN riders r ON r.id = u.id
       WHERE u.role IN ('customer', 'restaurant', 'rider')
       ORDER BY u.role, u.name, u.id
    `);
    const at = (p: { lat: number | null; lng: number | null }) =>
      p.lat == null || p.lng == null ? null : { lat: p.lat, lng: p.lng };
    const customers = rows.filter((r) => r.role === 'customer').map((r) => ({ id: r.id, name: r.name, location: at(r) }));
    const restaurants = rows.filter((r) => r.role === 'restaurant').map((r) => ({ id: r.id, name: r.name, location: at(r) }));
    const riders = rows.filter((r) => r.role === 'rider').map((r) => ({
      id: r.id,
      name: r.name,
      capacity: r.capacity,
      load: r.load,
      location: at(r),
    }));
    return { customers, restaurants, riders };
  });
}

export async function createUser(u: { role: Role; name: string; email?: string; passwordHash?: string; lat?: number; lng?: number; capacity?: number }) {
  return tx(async (c) => {
    const { rows } = await c.query(
      'INSERT INTO users (role, name, email, password_hash, lat, lng) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [u.role, u.name, u.email ?? null, u.passwordHash ?? null, u.lat ?? null, u.lng ?? null],
    );
    if (u.role === 'rider') await c.query('INSERT INTO riders (id, capacity) VALUES ($1,$2)', [rows[0].id, u.capacity ?? 2]);
    return rows[0].id as string;
  });
}
