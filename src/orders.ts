import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { auth, type Principal, type Role } from './auth.ts';
import { config } from './config.ts';
import { pool, tx } from './db.ts';
import { AppError, badRequest, conflict, errorSchema, forbidden, notFound } from './errors.ts';
import { etaSeconds } from './geo.ts';
import { publish, recordEvent, subscribe } from './events.ts';
import { enqueueDispatch, getSurge } from './dispatch.ts';
import { getRiderLoc, isOnline, trackOrder, untrackOrder, updateOrderMeta, type OrderMeta } from './locations.ts';

export type Status = 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';
export const STATUSES: Status[] = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];

/** The whole state machine: from -> to -> roles allowed to make that move. Anything else is illegal. */
export const TRANSITIONS: Record<Status, Partial<Record<Status, Role[]>>> = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['admin'] }, // food is cooked: only ops can cancel
  PICKED_UP: { DELIVERED: ['rider', 'admin'], CANCELLED: ['admin'] },
  DELIVERED: {},
  CANCELLED: {},
};
const STAMP: Partial<Record<Status, string>> = {
  ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at',
};

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

export function orderJson(o: any) {
  return {
    id: o.id,
    status: o.status as Status,
    total: o.total,
    subtotal: o.subtotal,
    delivery_fee: o.delivery_fee,
    surge_multiplier: o.surge_multiplier,
    currency: 'INR',
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
    payment_method: o.payment_method ?? 'ONLINE',
    payment_status: o.paid_at ? 'PAID' : o.payment_method === 'COD' ? 'COD_DUE' : 'PENDING',
    batched: o.batched,
    created_at: iso(o.created_at),
    updated_at: iso(o.updated_at),
    timestamps: {
      paid_at: iso(o.paid_at), accepted_at: iso(o.accepted_at), ready_at: iso(o.ready_at), assigned_at: iso(o.assigned_at),
      picked_up_at: iso(o.picked_up_at), delivered_at: iso(o.delivered_at), cancelled_at: iso(o.cancelled_at),
    },
    cancel_reason: o.cancel_reason ?? null,
  };
}

export const metaOf = (o: any): OrderMeta => ({
  id: o.id, status: o.status, rider_id: o.rider_id, accepted_at: o.accepted_at,
  pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
});

/** Order + live rider position + current ETA: what GET, SSE snapshots and support all use. */
export async function orderView(o: any) {
  const loc = o.rider_id ? await getRiderLoc(o.rider_id) : null;
  return {
    ...orderJson(o),
    rider: o.rider_id ? { id: o.rider_id, location: loc && { lat: loc.lat, lng: loc.lng, at: new Date(loc.ts).toISOString() }, online: isOnline(loc) } : null,
    eta_seconds: etaSeconds(metaOf(o), loc),
  };
}

export async function loadOrder(id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Order');
  const { rows: [o] } = await pool.query('SELECT * FROM orders WHERE id = $1', [id]);
  if (!o) throw notFound('Order');
  return o;
}

export async function canSee(o: any, u: Principal) {
  if (u.role === 'admin') return true;
  if (u.role === 'customer') return o.customer_id === u.sub;
  if (u.role === 'restaurant') return o.restaurant_id === u.sub;
  if (o.rider_id === u.sub) return true;
  const { rowCount } = await pool.query(`SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2 AND status = 'PENDING'`, [o.id, u.sub]);
  return !!rowCount;
}

export async function loadVisibleOrder(id: string, u: Principal) {
  const o = await loadOrder(id);
  if (!(await canSee(o, u))) throw notFound('Order'); // 404, not 403: don't confirm other people's order ids
  return o;
}

/** Applies one status change under a row lock, with every rule and side effect in one transaction. */
export async function transition(orderId: string, to: Status, actor: Principal, reason?: string) {
  const outcome = await tx(async (c) => {
    const { rows: [o] } = await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (!o || !(await canSee(o, actor))) throw notFound('Order');
    const from = o.status as Status;
    const roles = TRANSITIONS[from][to];
    // a move this role may make from some other state is "wrong state" (409), not "wrong role" (403)
    const roleEverAllowed = Object.values(TRANSITIONS).some((t) => t[to]?.includes(actor.role));
    if (!roles || (!roles.includes(actor.role) && roleEverAllowed)) {
      const allowed = Object.entries(TRANSITIONS[from]).filter(([, r]) => r.includes(actor.role)).map(([s]) => s);
      throw conflict('ILLEGAL_TRANSITION', `A ${actor.role} cannot move an order from ${from} to ${to}`, { from, to, allowed });
    }
    if (!roles.includes(actor.role)) throw forbidden(`A ${actor.role} cannot move an order from ${from} to ${to}`);
    if (actor.role === 'rider' && o.rider_id !== actor.sub) throw forbidden('Only the assigned rider can update this order');
    if (to === 'ACCEPTED' && !o.paid_at && o.payment_method !== 'COD') {
      throw conflict('PAYMENT_REQUIRED', 'Confirm payment or select COD before accepting this order');
    }
    if (to === 'PICKED_UP' && !o.rider_id) throw conflict('NO_RIDER_ASSIGNED', 'No rider has accepted this order yet');

    const { rows: [u] } = await c.query(
      `UPDATE orders SET status = $2, ${STAMP[to]} = now(), updated_at = now(),
              paid_at = CASE WHEN $2 = 'DELIVERED' AND payment_method = 'COD' AND paid_at IS NULL THEN now() ELSE paid_at END,
              cancel_reason = CASE WHEN $2 = 'CANCELLED' THEN $3 ELSE cancel_reason END,
              next_dispatch_at = CASE WHEN $2 = 'READY' THEN now() ELSE next_dispatch_at END
        WHERE id = $1 RETURNING *`,
      [orderId, to, reason ?? `cancelled by ${actor.role}`],
    );
    // release rider capacity: every live offer (pending or accepted) holds exactly one unit of load
    if (to === 'CANCELLED') {
      const { rows: live } = await c.query(
        `UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE order_id = $1 AND status IN ('PENDING','ACCEPTED') RETURNING rider_id`,
        [orderId],
      );
      for (const f of live) await c.query('UPDATE riders SET load = load - 1 WHERE id = $1', [f.rider_id]);
    }
    if (to === 'DELIVERED') await c.query('UPDATE riders SET load = load - 1 WHERE id = $1', [o.rider_id]);
    await recordEvent(c, orderId, to, { by: actor.role, actor_id: actor.sub, from, reason });
    const codCollected = to === 'DELIVERED' && o.payment_method === 'COD' && !o.paid_at;
    if (codCollected) await recordEvent(c, orderId, 'PAID', { by: actor.role, actor_id: actor.sub, payment_method: 'COD', collected_on_delivery: true });
    return { order: u, codCollected };
  });

  const result = outcome.order;
  const meta = metaOf(result);
  if (to === 'READY') await enqueueDispatch(orderId);
  if (result.rider_id) {
    if (to === 'DELIVERED' || to === 'CANCELLED') await untrackOrder(result.rider_id, orderId);
    else await updateOrderMeta(meta);
  }
  const view = await orderView(result);
  if (outcome.codCollected) await publish(orderId, 'payment', { payment_method: 'COD', payment_status: 'PAID' });
  await publish(orderId, 'status', { status: to, eta_seconds: view.eta_seconds, rider: view.rider });
  return view;
}

function stableHash(v: unknown): string {
  const canon = (x: any): any =>
    Array.isArray(x) ? x.map(canon) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, canon(x[k])])) : x;
  return createHash('sha256').update(JSON.stringify(canon(v))).digest('hex');
}

const point = {
  type: 'object', required: ['lat', 'lng'],
  properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } },
};
const item = {
  type: 'object',
  properties: {
    name: { type: 'string', maxLength: 200 },
    item_id: { type: 'string', maxLength: 100 },
    price: { type: 'number', minimum: 0, maximum: 100000 },
    quantity: { type: 'integer', minimum: 1, maximum: 100 },
    qty: { type: 'integer', minimum: 1, maximum: 100 },
  },
};
const createBody = {
  type: 'object',
  required: ['restaurant_id'],
  properties: {
    customer_id: { type: 'string', format: 'uuid' },
    restaurant_id: { type: 'string', format: 'uuid' },
    items: { type: 'array', maxItems: 100, items: item },
    total: { type: 'number', minimum: 0, maximum: 1000000, description: 'Used as the subtotal when items carry no prices' },
    dropoff: { ...point, description: 'Delivery location; defaults to the customer profile location' },
    delivery_location: point,
    notes: { type: 'string', maxLength: 500 },
  },
};
const orderSchema = { type: 'object', additionalProperties: true, properties: { id: { type: 'string' }, status: { type: 'string', enum: STATUSES }, total: { type: 'number' } } };
const idParam = { type: 'object', required: ['id'], properties: { id: { type: 'string' } } };

export async function orderRoutes(app: FastifyInstance) {
  app.post('/api/orders', {
    onRequest: auth('customer', 'admin'),
    schema: {
      tags: ['orders'], summary: 'Place an order (admin may select a customer)', security: [{ bearer: [] }],
      headers: { type: 'object', required: ['idempotency-key'], properties: { 'idempotency-key': { type: 'string', minLength: 1, maxLength: 200 } } },
      body: createBody,
      response: { 201: orderSchema, 200: orderSchema, 400: errorSchema, 404: errorSchema, 422: errorSchema },
    },
  }, async (req, reply) => {
    const b = req.body as any;
    const key = req.headers['idempotency-key'] as string;
    const customer = req.user.role === 'admin' ? b.customer_id : req.user.sub;
    if (!customer) throw badRequest('customer_id is required when an admin places an order');
    const hash = stableHash(b);

    const existing = async () => {
      const { rows: [o] } = await pool.query('SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2', [customer, key]);
      if (!o) return null;
      if (o.request_hash !== hash) {
        throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body');
      }
      reply.status(200).header('idempotent-replayed', 'true');
      return orderJson(o);
    };
    const replay = await existing(); // fast path, no writes
    if (replay) return replay;

    const items = (b.items ?? []).map((i: any) => ({ name: i.name ?? i.item_id ?? 'item', item_id: i.item_id, price: i.price, quantity: i.quantity ?? i.qty ?? 1 }));
    const priced = items.filter((i: any) => typeof i.price === 'number');
    // shortcut: prices come from the client; real menus would price server-side from a menu table.
    const subtotal = priced.length ? priced.reduce((s: number, i: any) => s + i.price * i.quantity, 0) : b.total;
    if (typeof subtotal !== 'number') throw badRequest('Give items with prices, or a total');
    if (!items.length && b.total === undefined) throw badRequest('Order needs items or a total');

    const { rows: actors } = await pool.query(`SELECT id, role, lat, lng FROM users WHERE id = ANY($1)`, [[b.restaurant_id, customer]]);
    const restaurant = actors.find((a) => a.id === b.restaurant_id && a.role === 'restaurant');
    if (!restaurant) throw notFound('Restaurant');
    if (restaurant.lat == null || restaurant.lng == null) throw badRequest('Kitchen has no saved location');
    const customerActor = actors.find((a) => a.id === customer && a.role === 'customer');
    if (!customerActor) throw notFound('Customer');
    const hasCustomerLocation = customerActor.lat != null && customerActor.lng != null;
    const drop = b.dropoff ?? b.delivery_location ?? (hasCustomerLocation ? { lat: customerActor.lat, lng: customerActor.lng } : null);
    if (!drop) throw badRequest('dropoff {lat,lng} is required (no saved customer location)');

    const surge = await getSurge();
    const fee = Math.round(config.baseDeliveryFee * surge * 100) / 100;
    const total = Math.round((subtotal + fee) * 100) / 100;

    const created = await tx(async (c) => {
      const { rows: [o] } = await c.query(
        `INSERT INTO orders (customer_id, restaurant_id, items, subtotal, delivery_fee, surge_multiplier, total,
                             pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, idempotency_key, request_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING *`,
        [customer, restaurant.id, JSON.stringify(items), subtotal, fee, surge, total, restaurant.lat, restaurant.lng, drop.lat, drop.lng, key, hash],
      );
      if (o) await recordEvent(c, o.id, 'PLACED', { by: req.user.role, actor_id: req.user.sub, total });
      return o;
    });
    if (!created) return existing(); // lost a race with a concurrent request using the same key
    reply.status(201);
    return orderJson(created);
  });

  app.get('/api/orders', {
    onRequest: auth(),
    schema: {
      tags: ['orders'], summary: 'List my orders (customer, restaurant, rider) or all orders (admin)', security: [{ bearer: [] }],
      querystring: { type: 'object', properties: {
        status: { type: 'string', enum: STATUSES },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        offset: { type: 'integer', minimum: 0, default: 0 },
      } },
    },
  }, async (req) => {
    const { status, limit, offset } = req.query as { status?: string; limit: number; offset: number };
    const col = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id', admin: null }[req.user.role];
    const where = [col && `${col} = $3`, '($1::text IS NULL OR status = $1)'].filter(Boolean).join(' AND ');
    const params: unknown[] = [status ?? null, limit];
    if (col) params.push(req.user.sub);
    const { rows } = await pool.query(
      `SELECT * FROM orders WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $${params.length + 1}`,
      [...params, offset],
    );
    return { orders: rows.map(orderJson) };
  });

  app.get('/api/orders/:id', {
    onRequest: auth(),
    schema: { tags: ['orders'], summary: 'Order with live rider location and ETA', security: [{ bearer: [] }], params: idParam, response: { 200: orderSchema, 404: errorSchema } },
  }, async (req) => orderView(await loadVisibleOrder((req.params as any).id, req.user)));

  app.post('/api/orders/:id/payment', {
    onRequest: auth('admin'),
    schema: {
      tags: ['payments'], summary: 'Confirm an order as paid or select cash on delivery', security: [{ bearer: [] }],
      params: idParam,
      body: { type: 'object', required: ['method'], properties: { method: { type: 'string', enum: ['PAID', 'COD'] } } },
      response: { 200: orderSchema, 404: errorSchema, 409: errorSchema },
    },
  }, async (req) => {
    const id = (req.params as any).id as string;
    const { method } = req.body as { method: 'PAID' | 'COD' };
    await loadOrder(id);
    const result = await tx(async (c) => {
      const { rows: [o] } = await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
      if (!o) throw notFound('Order');
      if (method === 'PAID' && o.paid_at) return o;
      if (method === 'COD' && o.payment_method === 'COD') return o;
      if (o.status !== 'PLACED') throw conflict('PAYMENT_LOCKED', 'Payment method cannot be changed after the kitchen accepts the order');
      if (method === 'COD' && o.paid_at) throw conflict('PAYMENT_ALREADY_CONFIRMED', 'A paid order cannot be changed to COD');

      const paymentMethod = method === 'COD' ? 'COD' : 'MANUAL';
      const { rows: [updated] } = await c.query(
        `UPDATE orders SET payment_method = $2, paid_at = CASE WHEN $2 = 'MANUAL' THEN now() ELSE NULL END,
                updated_at = now() WHERE id = $1 RETURNING *`,
        [id, paymentMethod],
      );
      if (method === 'PAID') await recordEvent(c, id, 'PAID', { by: 'admin', actor_id: req.user.sub, payment_method: 'MANUAL' });
      else await recordEvent(c, id, 'COD_SELECTED', { by: 'admin', actor_id: req.user.sub, payment_method: 'COD' });
      return updated;
    });
    const view = await orderView(result);
    await publish(id, 'payment', { payment_method: view.payment_method, payment_status: view.payment_status });
    return view;
  });

  app.post('/api/orders/:id/status', {
    onRequest: auth(),
    schema: {
      tags: ['orders'], security: [{ bearer: [] }], params: idParam,
      summary: 'Move an order through PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED (or CANCELLED)',
      description: 'restaurant: ACCEPTED (after payment), READY, CANCELLED before READY. rider (assigned): PICKED_UP, DELIVERED. customer: CANCELLED before READY. admin: any legal move. Illegal moves return 409 ILLEGAL_TRANSITION.',
      body: { type: 'object', required: ['status'], properties: { status: { type: 'string', enum: STATUSES.filter((s) => s !== 'PLACED') }, reason: { type: 'string', maxLength: 300 } } },
      response: { 200: orderSchema, 403: errorSchema, 404: errorSchema, 409: errorSchema },
    },
  }, async (req) => {
    const { status, reason } = req.body as { status: Status; reason?: string };
    await loadOrder((req.params as any).id); // validates id format
    return transition((req.params as any).id, status, req.user, reason);
  });

  app.get('/api/orders/:id/track', {
    onRequest: auth(),
    schema: {
      tags: ['tracking'], params: idParam, security: [{ bearer: [] }],
      summary: 'Server-Sent Events stream: snapshot, status, location (with eta_seconds), dispatch',
      description: 'EventSource cannot send headers, so the JWT may be passed as ?token=. Events: `snapshot` (full order view, first), `status` (every transition), `location` (every rider ping while the rider carries this order, with a fresh eta_seconds), `dispatch` (SEARCHING / OFFERED), `payment`. Comment heartbeats every 15s. The stream ends after DELIVERED or CANCELLED.',
      querystring: { type: 'object', properties: { token: { type: 'string' } } },
    },
  }, async (req, reply) => {
    const id = (req.params as any).id;
    await loadVisibleOrder(id, req.user);
    const res = reply.raw;
    reply.hijack();
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const write = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      clearInterval(hb);
      unsub();
      res.end();
    };
    const deliver = (msg: string) => {
      if (ended) return;
      const { event, data } = JSON.parse(msg);
      write(event, data);
      if (event === 'status' && (data.status === 'DELIVERED' || data.status === 'CANCELLED')) end();
    };
    // subscribe before reading the snapshot so nothing is lost, but hold live events until it is sent
    let held: string[] | null = [];
    const unsub = await subscribe(id, (msg) => (held ? held.push(msg) : deliver(msg)));
    const hb = setInterval(() => res.write(': hb\n\n'), 15000);
    req.raw.on('close', end);
    const snap = await orderView(await loadOrder(id));
    write('snapshot', snap);
    if (snap.status === 'DELIVERED' || snap.status === 'CANCELLED') return end();
    const backlog = held;
    held = null;
    backlog.forEach(deliver);
  });
}

/** Called by the accept path once a rider owns the order. */
export async function onAssigned(order: any) {
  await trackOrder(order.rider_id, metaOf(order));
  const view = await orderView(order);
  await publish(order.id, 'status', { status: order.status, assigned: true, rider: view.rider, eta_seconds: view.eta_seconds });
  return view;
}
