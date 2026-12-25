import type { FastifyInstance } from 'fastify';
import { signToken } from './auth.ts';
import { pool, tx } from './db.ts';
import { recordPing } from './locations.ts';

/** Random point within maxM metres of (lat,lng), uniform over the disc. */
function jitter(lat: number, lng: number, maxM: number) {
  const r = maxM * Math.sqrt(Math.random());
  const a = Math.random() * 2 * Math.PI;
  return { lat: lat + (r * Math.cos(a)) / 111_320, lng: lng + (r * Math.sin(a)) / (111_320 * Math.cos((lat * Math.PI) / 180)) };
}

/** Invariants that must hold at every instant. All zeros = no double assignment, no overload. */
export async function integrityReport() {
  const { rows: [r] } = await pool.query(`
    SELECT
      (SELECT count(*) FROM (SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1) x)::int
        AS orders_with_multiple_accepted_offers,
      (SELECT count(*) FROM (SELECT order_id FROM offers WHERE status IN ('PENDING','ACCEPTED') GROUP BY order_id HAVING count(*) > 1) x)::int
        AS orders_with_multiple_live_offers,
      (SELECT count(*) FROM orders o JOIN offers f ON f.order_id = o.id AND f.status = 'ACCEPTED' WHERE o.rider_id IS DISTINCT FROM f.rider_id)::int
        AS orders_rider_mismatch,
      (SELECT count(*) FROM riders r WHERE (SELECT count(*) FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY','PICKED_UP')) > r.capacity)::int
        AS riders_over_capacity,
      (SELECT count(*) FROM riders r WHERE r.load <>
         (SELECT count(*) FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING')
       + (SELECT count(*) FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY','PICKED_UP')))::int
        AS riders_with_load_drift`);
  const { rows: byStatus } = await pool.query('SELECT status, count(*)::int AS n FROM orders GROUP BY status');
  return { ok: Object.values(r).every((v) => v === 0), ...r, orders_by_status: Object.fromEntries(byStatus.map((s) => [s.status, s.n])) };
}

/** Test hook (only registered when EVAL_ENABLED=true): bulk-create actors with tokens. */
export async function evalRoutes(app: FastifyInstance) {
  app.get('/api/eval/integrity', {
    config: { rateLimit: false },
    schema: { tags: ['eval'], summary: 'Dispatch invariants (all must be 0): double assignment, over-capacity, load drift' },
  }, () => integrityReport());

  app.post('/api/eval/actors', {
    config: { rateLimit: false },
    schema: {
      tags: ['eval'],
      summary: 'Create test riders, restaurants and customers near a point (enabled by EVAL_ENABLED=true)',
      description: 'Riders are placed within 2.5 km and start online (as if they just pinged); they go offline after 60s without pings.',
      body: {
        type: 'object',
        required: ['near'],
        properties: {
          riders: { type: 'integer', minimum: 0, maximum: 2000, default: 0 },
          restaurants: { type: 'integer', minimum: 0, maximum: 2000, default: 0 },
          customers: { type: 'integer', minimum: 0, maximum: 5000, default: 0 },
          near: { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } } },
          rider_capacity: { type: 'integer', minimum: 1, maximum: 10, default: 2 },
        },
      },
    },
  }, async (req, reply) => {
    const b = req.body as { riders: number; restaurants: number; customers: number; near: { lat: number; lng: number }; rider_capacity: number };
    const make = (role: string, n: number, spread: number) =>
      Array.from({ length: n }, (_, i) => ({ role, name: `eval-${role}-${i + 1}`, ...jitter(b.near.lat, b.near.lng, spread) }));
    const people = [...make('rider', b.riders, 2500), ...make('restaurant', b.restaurants, 2000), ...make('customer', b.customers, 3000)];

    const ids = await tx(async (c) => {
      const { rows } = await c.query(
        `INSERT INTO users (role, name, lat, lng)
         SELECT * FROM unnest($1::text[], $2::text[], $3::float8[], $4::float8[]) RETURNING id, role, lat, lng`,
        [people.map((p) => p.role), people.map((p) => p.name), people.map((p) => p.lat), people.map((p) => p.lng)],
      );
      const riders = rows.filter((r) => r.role === 'rider');
      await c.query('INSERT INTO riders (id, capacity) SELECT unnest($1::uuid[]), $2', [riders.map((r) => r.id), b.rider_capacity]);
      return rows;
    });
    const riders = ids.filter((r) => r.role === 'rider');
    await Promise.all(riders.map((r) => recordPing(r.id, r.lat, r.lng)));

    const tok = (r: { id: string; role: any }) => signToken({ sub: r.id, role: r.role });
    return reply.status(201).send({
      riders: riders.map((r) => ({ id: r.id, token: tok(r), capacity: b.rider_capacity, location: { lat: r.lat, lng: r.lng } })),
      restaurants: ids.filter((r) => r.role === 'restaurant').map((r) => ({ id: r.id, token: tok(r), location: { lat: r.lat, lng: r.lng } })),
      customers: ids.filter((r) => r.role === 'customer').map((r) => ({ id: r.id, token: tok(r), location: { lat: r.lat, lng: r.lng } })),
    });
  });
}
