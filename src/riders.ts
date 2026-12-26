import type { FastifyInstance, FastifyRequest } from 'fastify';
import { auth } from './auth.ts';
import { pool, tx } from './db.ts';
import { conflict, errorSchema, forbidden, notFound } from './errors.ts';
import { closeOffer, closeOfferLocked, enqueueDispatch } from './dispatch.ts';
import { getRiderLoc, isOnline, recordPing, riderOrderIds } from './locations.ts';
import { onAssigned, orderJson } from './orders.ts';
import { recordEvent } from './events.ts';

const uuidRe = /^[0-9a-f-]{36}$/i;

function selfOrAdmin(req: FastifyRequest) {
  const { id } = req.params as { id: string };
  if (req.user.role !== 'admin' && req.user.sub !== id) throw forbidden('Riders can only act as themselves');
  if (!uuidRe.test(id)) throw notFound('Rider');
  return id;
}

/**
 * Accept: the order row is locked first, then the offer is flipped PENDING -> ACCEPTED only if it
 * has not expired *by the database clock*. A late accept therefore fails even if the expiry job
 * hasn't run yet, and in that case we expire the offer on the spot and re-dispatch.
 */
export async function acceptOffer(riderId: string, offerId: string) {
  if (!uuidRe.test(offerId)) throw notFound('Offer');
  const res = await tx(async (c) => {
    const { rows: [f] } = await c.query('SELECT order_id, rider_id FROM offers WHERE id = $1', [offerId]);
    if (!f || f.rider_id !== riderId) throw notFound('Offer');
    await c.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [f.order_id]);

    const { rows: [won] } = await c.query(
      `UPDATE offers SET status = 'ACCEPTED', responded_at = now()
        WHERE id = $1 AND status = 'PENDING' AND expires_at > now() RETURNING order_id, batched`,
      [offerId],
    );
    if (!won) {
      const { rows: [cur] } = await c.query('SELECT status FROM offers WHERE id = $1', [offerId]);
      if (cur.status === 'ACCEPTED') {
        const { rows: [o] } = await c.query('SELECT * FROM orders WHERE id = $1', [f.order_id]);
        return { kind: 'already' as const, order: o };
      }
      if (cur.status === 'PENDING') {
        await closeOfferLocked(c, offerId, 'EXPIRED', true); // timed out, sweeper just hasn't got to it
        return { kind: 'expired' as const, orderId: f.order_id };
      }
      return { kind: cur.status === 'EXPIRED' ? ('expired' as const) : ('gone' as const), status: cur.status };
    }
    const { rows: [o] } = await c.query(
      `UPDATE orders SET rider_id = $2, assigned_at = now(), batched = $3, updated_at = now()
        WHERE id = $1 AND rider_id IS NULL AND status = 'READY' RETURNING *`,
      [won.order_id, riderId, won.batched],
    );
    if (!o) throw conflict('ORDER_NOT_AVAILABLE', 'Order is no longer available'); // rolls back the accept
    await recordEvent(c, o.id, 'ASSIGNED', { rider_id: riderId, offer_id: offerId, batched: won.batched });
    return { kind: 'won' as const, order: o };
  });

  if (res.kind === 'expired') {
    if ('orderId' in res) await enqueueDispatch(res.orderId);
    throw conflict('OFFER_EXPIRED', 'The 30 second window for this offer has passed; the order has moved to another rider');
  }
  if (res.kind === 'gone') throw conflict('OFFER_NOT_AVAILABLE', `Offer is ${res.status}`);
  if (res.kind === 'already') return { offer_id: offerId, status: 'ACCEPTED', order: orderJson(res.order) };
  const view = await onAssigned(res.order);
  return { offer_id: offerId, status: 'ACCEPTED', order: view };
}

const riderParams = { type: 'object', required: ['id'], properties: { id: { type: 'string' } } };
const offerParams = { type: 'object', required: ['id', 'offerId'], properties: { id: { type: 'string' }, offerId: { type: 'string' } } };

export async function riderRoutes(app: FastifyInstance) {
  app.post('/api/riders/:id/location', {
    onRequest: auth('rider', 'admin'),
    schema: {
      tags: ['riders'], summary: 'Location ping (every ~5s). Redis-only write; pushes live ETA to tracked orders', security: [{ bearer: [] }],
      params: riderParams,
      body: {
        type: 'object', required: ['lat', 'lng'],
        properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } },
      },
      response: { 202: { type: 'object', properties: { ok: { type: 'boolean' }, online: { type: 'boolean' }, tracked_orders: { type: 'integer' } } }, 400: errorSchema, 403: errorSchema },
    },
  }, async (req, reply) => {
    const id = selfOrAdmin(req);
    const { lat, lng } = req.body as { lat: number; lng: number };
    if (req.user.role === 'admin') {
      const { rowCount } = await pool.query('SELECT 1 FROM riders WHERE id = $1', [id]);
      if (!rowCount) throw notFound('Rider');
    }
    const r = await recordPing(id, lat, lng);
    return reply.status(202).send({ ok: true, online: true, tracked_orders: r.tracked_orders });
  });

  app.get('/api/riders/:id', {
    onRequest: auth('rider', 'admin'),
    schema: { tags: ['riders'], summary: 'Rider state: capacity, load, online, location, current orders', security: [{ bearer: [] }], params: riderParams },
  }, async (req) => {
    const id = selfOrAdmin(req);
    const { rows: [r] } = await pool.query('SELECT id, capacity, load FROM riders WHERE id = $1', [id]);
    if (!r) throw notFound('Rider');
    const loc = await getRiderLoc(id);
    return { ...r, online: isOnline(loc), location: loc && { lat: loc.lat, lng: loc.lng, at: new Date(loc.ts).toISOString() }, order_ids: await riderOrderIds(id) };
  });

  app.get('/api/riders/:id/offers', {
    onRequest: auth('rider', 'admin'),
    schema: {
      tags: ['riders'], summary: 'Pending offers for this rider', security: [{ bearer: [] }], params: riderParams,
      response: {
        200: {
          type: 'object',
          properties: { offers: { type: 'array', items: { type: 'object', additionalProperties: true, properties: { offer_id: { type: 'string' }, order_id: { type: 'string' } } } } },
        },
      },
    },
  }, async (req) => {
    const id = selfOrAdmin(req);
    const { rows } = await pool.query(
      `SELECT f.id AS offer_id, f.order_id, f.expires_at, f.distance_m, f.batched,
              o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng, o.total
         FROM offers f JOIN orders o ON o.id = f.order_id
        WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > now()
        ORDER BY f.created_at`,
      [id],
    );
    return {
      offers: rows.map((r) => ({
        offer_id: r.offer_id, order_id: r.order_id, expires_at: r.expires_at.toISOString(),
        expires_in_ms: Math.max(0, r.expires_at.getTime() - Date.now()), distance_m: r.distance_m, batched: r.batched,
        pickup: { lat: r.pickup_lat, lng: r.pickup_lng }, dropoff: { lat: r.dropoff_lat, lng: r.dropoff_lng }, total: r.total,
      })),
    };
  });

  app.post('/api/riders/:id/offers/:offerId/accept', {
    onRequest: auth('rider', 'admin'),
    schema: {
      tags: ['riders'], summary: 'Accept an offer within 30s. Late accepts get 409 OFFER_EXPIRED', security: [{ bearer: [] }], params: offerParams,
      response: { 404: errorSchema, 409: errorSchema },
    },
  }, async (req) => acceptOffer(selfOrAdmin(req), (req.params as any).offerId));

  app.post('/api/riders/:id/offers/:offerId/reject', {
    onRequest: auth('rider', 'admin'),
    schema: { tags: ['riders'], summary: 'Decline an offer; the order moves to the next rider immediately', security: [{ bearer: [] }], params: offerParams },
  }, async (req) => {
    const riderId = selfOrAdmin(req);
    const offerId = (req.params as any).offerId;
    if (!uuidRe.test(offerId)) throw notFound('Offer');
    const { rows: [f] } = await pool.query('SELECT rider_id, status FROM offers WHERE id = $1', [offerId]);
    if (!f || f.rider_id !== riderId) throw notFound('Offer');
    const closed = await closeOffer(offerId, 'REJECTED', false);
    if (!closed) throw conflict('OFFER_NOT_AVAILABLE', `Offer is ${f.status}`);
    return { offer_id: offerId, status: 'REJECTED' };
  });
}
