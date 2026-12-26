import type { FastifyInstance } from 'fastify';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from './config.ts';
import { tx } from './db.ts';
import { AppError, badRequest, errorSchema } from './errors.ts';
import { publish, recordEvent } from './events.ts';

/** X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>. Several v1= allowed (key rotation). */
export function verifySignature(header: string | undefined, rawBody: string, now = Date.now()) {
  if (!header) throw new AppError(401, 'INVALID_SIGNATURE', 'Missing X-Signature header');
  const parts = header.split(',').map((p) => p.trim().split('='));
  const t = parts.find(([k]) => k === 't')?.[1];
  const sigs = parts.filter(([k]) => k === 'v1').map(([, v]) => v);
  if (!t || !/^\d+$/.test(t) || !sigs.length) throw new AppError(401, 'INVALID_SIGNATURE', 'Malformed X-Signature header');
  // reject old (or future) timestamps: a captured request can't be replayed after the window
  if (Math.abs(now / 1000 - Number(t)) > config.webhookToleranceSec) {
    throw new AppError(401, 'STALE_SIGNATURE', 'Signature timestamp outside the allowed window');
  }
  const expected = createHmac('sha256', config.webhookSecret).update(`${t}.${rawBody}`).digest();
  const ok = sigs.some((s) => /^[0-9a-f]+$/i.test(s) && s.length === expected.length * 2 && timingSafeEqual(Buffer.from(s, 'hex'), expected));
  if (!ok) throw new AppError(401, 'INVALID_SIGNATURE', 'Signature does not match');
}

export async function paymentRoutes(app: FastifyInstance) {
  app.post('/api/payments/webhook', {
    config: { rateLimit: false },
    schema: {
      tags: ['payments'],
      summary: 'Mock payment provider webhook (HMAC-signed, exactly-once)',
      description:
        'Verifies X-Signature over the raw body, rejects timestamps older than 5 minutes, and stores the event id ' +
        'under a primary key so a replay of the same event is rejected with 409 WEBHOOK_REPLAYED and never applied twice. ' +
        'payment.succeeded marks the order paid only if amount covers the order total; only then can the restaurant accept it.',
      headers: { type: 'object', properties: { 'x-signature': { type: 'string' } } },
      response: { 401: errorSchema, 409: errorSchema, 400: errorSchema },
    },
  }, async (req) => {
    verifySignature(req.headers['x-signature'] as string | undefined, req.rawBody ?? '');
    const evt = req.body as any;
    if (!evt || typeof evt.id !== 'string' || !evt.id || typeof evt.type !== 'string' || typeof evt.data !== 'object' || !evt.data) {
      throw badRequest('Event needs id, type and data');
    }
    const orderId = typeof evt.data.order_id === 'string' && /^[0-9a-f-]{36}$/i.test(evt.data.order_id) ? evt.data.order_id : null;
    const amount = Number(evt.data.amount);

    const outcome = await tx(async (c) => {
      const { rowCount } = await c.query(
        `INSERT INTO payment_events (id, order_id, type, amount, outcome) VALUES ($1,$2,$3,$4,'processing') ON CONFLICT (id) DO NOTHING`,
        [evt.id, orderId, evt.type, Number.isFinite(amount) ? amount : null],
      );
      if (!rowCount) throw new AppError(409, 'WEBHOOK_REPLAYED', `Event ${evt.id} was already processed`);

      let result: string;
      if (evt.type !== 'payment.succeeded') result = 'ignored';
      else {
        const { rows: [o] } = orderId ? await c.query('SELECT id, status, total, paid_at, payment_method FROM orders WHERE id = $1 FOR UPDATE', [orderId]) : { rows: [] };
        if (!o) result = 'unknown_order';
        else if (o.paid_at) result = 'already_paid';
        else if (o.payment_method === 'COD') result = 'wrong_payment_method';
        else if (!Number.isFinite(amount) || amount + 0.005 < o.total) result = 'amount_mismatch';
        else if (o.status === 'CANCELLED') result = 'order_cancelled_refund_due';
        else {
          await c.query('UPDATE orders SET paid_at = now(), updated_at = now() WHERE id = $1', [o.id]);
          await recordEvent(c, o.id, 'PAID', { event_id: evt.id, amount });
          result = 'applied';
        }
      }
      await c.query('UPDATE payment_events SET outcome = $2 WHERE id = $1', [evt.id, result]);
      return result;
    });
    if (outcome === 'applied') await publish(orderId, 'payment', { payment_status: 'PAID' });
    return { received: true, event_id: evt.id, outcome };
  });
}
