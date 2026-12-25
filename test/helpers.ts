import { createHmac, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

let app: FastifyInstance;
let base = '';

export async function startServer() {
  const { buildApp } = await import('../src/app.ts');
  const { migrate, redis } = await import('../src/db.ts');
  const { startWorker } = await import('../src/dispatch.ts');
  await migrate();
  await redis.flushdb(); // test Redis db only (REDIS_URL .../1)
  app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
  startWorker({ error: (o, m) => console.error(m, o) });
  return base;
}

export async function stopServer() {
  const { stopWorker } = await import('../src/dispatch.ts');
  const { closeEvents } = await import('../src/events.ts');
  const { closeAll } = await import('../src/db.ts');
  await app.close();
  await stopWorker();
  await closeEvents();
  await closeAll();
}

export async function api(method: string, path: string, body?: unknown, token?: string, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

export const sign = (raw: string, t = Math.floor(Date.now() / 1000), secret = 'whsec_aiopen_r2_test') =>
  `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`;

export async function pay(orderId: string, amount: number, id = `evt_${randomUUID()}`) {
  const raw = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  const res = await fetch(base + '/api/payments/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': sign(raw) }, body: raw });
  return { status: res.status, body: await res.json(), raw };
}

export type Actors = {
  riders: { id: string; token: string; capacity: number }[];
  restaurants: { id: string; token: string; location: { lat: number; lng: number } }[];
  customers: { id: string; token: string }[];
};

/** Each test gets its own random neighbourhood (far beyond the 12 km dispatch radius) so tests never share riders. */
export async function actors(riders: number, restaurants = 1, customers = 1, rider_capacity = 2): Promise<Actors> {
  const near = { lat: -60 + Math.random() * 120, lng: -170 + Math.random() * 340 };
  const r = await api('POST', '/api/eval/actors', { riders, restaurants, customers, near, rider_capacity });
  if (r.status !== 201) throw new Error(JSON.stringify(r.body));
  return r.body;
}

/** Creates a paid order and walks it to READY. */
export async function readyOrder(a: Actors, i = 0) {
  const c = a.customers[i % a.customers.length];
  const rest = a.restaurants[i % a.restaurants.length];
  const o = await api('POST', '/api/orders', { restaurant_id: rest.id, items: [{ name: 'Thali', price: 199, qty: 1 }] }, c.token, { 'idempotency-key': randomUUID() });
  if (o.status !== 201) throw new Error(JSON.stringify(o.body));
  await pay(o.body.id, o.body.total);
  for (const status of ['ACCEPTED', 'READY']) {
    const r = await api('POST', `/api/orders/${o.body.id}/status`, { status }, rest.token);
    if (r.status !== 200) throw new Error(JSON.stringify(r.body));
  }
  return { id: o.body.id as string, customer: c, restaurant: rest };
}

export async function offersFor(r: { id: string; token: string }) {
  return (await api('GET', `/api/riders/${r.id}/offers`, undefined, r.token)).body.offers as { offer_id: string; order_id: string; distance_m: number }[];
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(fn: () => Promise<T | undefined | null | false | 0>, ms = 15000, every = 100): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v as T;
    await sleep(every);
  }
  throw new Error('waitFor timed out');
}
