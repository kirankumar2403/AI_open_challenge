import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { actors, api, offersFor, pay, readyOrder, sign, startServer, stopServer, waitFor } from './helpers.ts';

let base = '';
beforeAll(async () => { base = await startServer(); });
afterAll(stopServer);

const order = (a: any, body: object = { restaurant_id: a.restaurants[0].id, items: [{ name: 'Biryani', price: 250, qty: 2 }] }, key = randomUUID()) =>
  api('POST', '/api/orders', body, a.customers[0].token, { 'idempotency-key': key });

describe('auth, validation, error format', () => {
  it('rejects missing tokens, wrong roles and bad input with one error shape', async () => {
    const a = await actors(0);
    const noAuth = await api('POST', '/api/orders', { restaurant_id: a.restaurants[0].id });
    expect(noAuth.status).toBe(401);
    expect(noAuth.body.error.code).toBe('UNAUTHORIZED');
    const wrongRole = await api('POST', '/api/orders', { restaurant_id: a.restaurants[0].id }, a.restaurants[0].token, { 'idempotency-key': 'k' });
    expect(wrongRole.status).toBe(403);
    const bad = await api('POST', '/api/orders', { restaurant_id: 'x', items: [{ price: -1 }] }, a.customers[0].token, { 'idempotency-key': 'k' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(Array.isArray(bad.body.error.details)).toBe(true);
    const noKey = await api('POST', '/api/orders', { restaurant_id: a.restaurants[0].id, total: 100 }, a.customers[0].token);
    expect(noKey.status).toBe(400);
  });

  it('register + login issue working JWTs', async () => {
    const email = `u${randomUUID()}@x.test`;
    const reg = await api('POST', '/api/auth/register', { email, password: 'correct-horse', name: 'Asha', role: 'customer', lat: 12.9, lng: 77.6 });
    expect(reg.status).toBe(201);
    expect((await api('POST', '/api/auth/login', { email, password: 'wrong-pass1' })).status).toBe(401);
    const login = await api('POST', '/api/auth/login', { email, password: 'correct-horse' });
    expect(login.body.token).toBeTruthy();
  });

  it('serves OpenAPI docs', async () => {
    const r = await fetch(base + '/docs/json');
    const spec = await r.json();
    expect(spec.paths['/api/orders']).toBeTruthy();
    expect(spec.paths['/api/orders/{id}/track']).toBeTruthy();
  });
});

describe('idempotent order creation', () => {
  it('20 concurrent requests with one key create one order', async () => {
    const a = await actors(0);
    const key = randomUUID();
    const res = await Promise.all(Array.from({ length: 20 }, () => order(a, undefined, key)));
    const ids = new Set(res.map((r) => r.body.id));
    expect(ids.size).toBe(1);
    expect(res.filter((r) => r.status === 201)).toHaveLength(1);
    expect(res.every((r) => r.status === 201 || r.status === 200)).toBe(true);
    expect(res[0].body).toMatchObject({ status: 'PLACED', total: 530 });
  });

  it('reusing a key with a different body is a 422', async () => {
    const a = await actors(0);
    const key = randomUUID();
    await order(a, undefined, key);
    const r = await order(a, { restaurant_id: a.restaurants[0].id, total: 1 }, key);
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });
});

describe('order listing', () => {
  it('loads database actors, creates for an admin-selected customer and paginates results', async () => {
    const a = await actors(0);
    await order(a);
    const { signToken } = await import('../src/auth.ts');
    const admin = signToken({ sub: randomUUID(), role: 'admin' });
    const actorsList = await api('GET', '/api/admin/actors', undefined, admin);
    expect(actorsList.status).toBe(200);
    expect(actorsList.body.customers.some((c: { id: string }) => c.id === a.customers[0].id)).toBe(true);
    expect(actorsList.body.restaurants.some((r: { id: string }) => r.id === a.restaurants[0].id)).toBe(true);
    expect((await api('GET', '/api/admin/actors', undefined, a.customers[0].token)).status).toBe(403);

    const missingCustomer = await api('POST', '/api/orders', { restaurant_id: a.restaurants[0].id }, admin, { 'idempotency-key': randomUUID() });
    expect(missingCustomer.status).toBe(400);
    const missingPayment = await api('POST', '/api/orders', {
      customer_id: a.customers[0].id,
      restaurant_id: a.restaurants[0].id,
      items: [{ name: 'Admin order', price: 10, qty: 1 }],
    }, admin, { 'idempotency-key': randomUUID() });
    expect(missingPayment.status).toBe(400);
    const adminOrder = await api('POST', '/api/orders', {
      customer_id: a.customers[0].id,
      restaurant_id: a.restaurants[0].id,
      items: [{ name: 'Admin order', price: 10, qty: 1 }],
      payment_method: 'ONLINE',
    }, admin, { 'idempotency-key': randomUUID() });
    expect(adminOrder.status).toBe(201);
    expect(adminOrder.body.customer_id).toBe(a.customers[0].id);

    const all = await api('GET', '/api/orders?limit=200&offset=0', undefined, admin);
    const page = await api('GET', '/api/orders?limit=2&offset=1', undefined, admin);
    expect(all.status).toBe(200);
    expect(page.body.orders).toEqual(all.body.orders.slice(1, 3));

    const own = await api('GET', '/api/orders?limit=200', undefined, a.customers[0].token);
    expect(own.body.orders.length).toBeGreaterThan(0);
    expect(own.body.orders.every((o: { customer_id: string }) => o.customer_id === a.customers[0].id)).toBe(true);
  });
});

describe('state machine', () => {
  it('rejects illegal transitions and enforces who may move what', async () => {
    const a = await actors(0);
    const stranger = (await actors(1)).riders[0]; // far away: never offered this order
    const o = (await order(a)).body;
    const rest = a.restaurants[0].token;
    const cust = a.customers[0].token;
    const move = (status: string, token: string) => api('POST', `/api/orders/${o.id}/status`, { status }, token);

    expect((await move('READY', rest)).body.error.code).toBe('ILLEGAL_TRANSITION');
    expect((await move('DELIVERED', rest)).status).toBe(409);
    expect((await move('ACCEPTED', rest)).body.error.code).toBe('PAYMENT_REQUIRED');
    await pay(o.id, o.total);
    expect((await move('ACCEPTED', cust)).status).toBe(403);
    expect((await move('ACCEPTED', rest)).status).toBe(200);
    expect((await move('ACCEPTED', rest)).body.error.code).toBe('ILLEGAL_TRANSITION');
    expect((await move('READY', rest)).status).toBe(200);
    expect((await move('CANCELLED', cust)).status).toBe(409); // too late for the customer
    expect((await move('PICKED_UP', stranger.token)).status).toBe(404); // not their order: no existence leak
  });

  it('customer can cancel before the food is ready, and a cancelled order is final', async () => {
    const a = await actors(0);
    const o = (await order(a)).body;
    const c = await api('POST', `/api/orders/${o.id}/status`, { status: 'CANCELLED', reason: 'changed my mind' }, a.customers[0].token);
    expect(c.body).toMatchObject({ status: 'CANCELLED', cancel_reason: 'changed my mind' });
    expect((await api('POST', `/api/orders/${o.id}/status`, { status: 'ACCEPTED' }, a.restaurants[0].token)).status).toBe(409);
  });

  it("other customers can't see an order", async () => {
    const a = await actors(0, 1, 2);
    const o = (await order(a)).body;
    expect((await api('GET', `/api/orders/${o.id}`, undefined, a.customers[1].token)).status).toBe(404);
  });
});

describe('payment webhook', () => {
  it('requires payment selection before create and processes Paid or COD through delivery', async () => {
    const a = await actors(1);
    const { signToken } = await import('../src/auth.ts');
    const admin = signToken({ sub: randomUUID(), role: 'admin' });

    const forbiddenManualPayment = await order(a, {
      restaurant_id: a.restaurants[0].id,
      items: [{ name: 'Paid order', price: 10, qty: 1 }],
      payment_method: 'MANUAL',
    });
    expect(forbiddenManualPayment.status).toBe(403);

    const paid = await api('POST', '/api/orders', {
      customer_id: a.customers[0].id,
      restaurant_id: a.restaurants[0].id,
      items: [{ name: 'Paid order', price: 10, qty: 1 }],
      payment_method: 'MANUAL',
    }, admin, { 'idempotency-key': randomUUID() });
    expect(paid.status).toBe(201);
    expect(paid.body).toMatchObject({ payment_method: 'MANUAL', payment_status: 'PAID' });
    const paidOrder = paid.body;
    expect((await api('POST', `/api/orders/${paidOrder.id}/status`, { status: 'ACCEPTED' }, a.restaurants[0].token)).status).toBe(200);

    const codResult = await order(a, {
      restaurant_id: a.restaurants[0].id,
      items: [{ name: 'COD order', price: 20, qty: 1 }],
      payment_method: 'COD',
    });
    expect(codResult.status).toBe(201);
    const codOrder = codResult.body;
    expect(codOrder).toMatchObject({ payment_method: 'COD', payment_status: 'COD_DUE' });
    expect((await pay(codOrder.id, codOrder.total)).body.outcome).toBe('wrong_payment_method');
    expect((await api('GET', `/api/orders/${codOrder.id}`, undefined, a.customers[0].token)).body.payment_status).toBe('COD_DUE');

    expect((await api('POST', `/api/orders/${codOrder.id}/status`, { status: 'ACCEPTED' }, a.restaurants[0].token)).status).toBe(200);
    expect((await api('POST', `/api/orders/${codOrder.id}/status`, { status: 'READY' }, a.restaurants[0].token)).status).toBe(200);
    const rider = a.riders[0];
    const offer = await waitFor(async () => (await offersFor(rider)).find((f) => f.order_id === codOrder.id) ?? null);
    expect((await api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, undefined, rider.token)).status).toBe(200);
    expect((await api('POST', `/api/orders/${codOrder.id}/status`, { status: 'PICKED_UP' }, rider.token)).status).toBe(200);
    const delivered = await api('POST', `/api/orders/${codOrder.id}/status`, { status: 'DELIVERED' }, rider.token);
    expect(delivered.body).toMatchObject({ payment_method: 'COD', payment_status: 'PAID' });
    expect(delivered.body.timestamps.paid_at).toBeTruthy();
  });

  it('rejects forged, stale and replayed events; applies a valid one once', async () => {
    const a = await actors(0);
    const o = (await order(a)).body;
    const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
    const send = (sig: string, body = raw) => fetch(base + '/api/payments/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': sig }, body });

    expect((await send(sign(raw, undefined, 'whsec_wrong'))).status).toBe(401);
    expect((await send(sign(raw).replace(/v1=.*/, 'v1=00'))).status).toBe(401);
    expect((await send(sign(raw), raw.replace('payment', 'payment '))).status).toBe(401); // body tampered after signing
    expect((await send(sign(raw, Math.floor(Date.now() / 1000) - 3600))).status).toBe(401); // captured an hour ago
    expect((await send('')).status).toBe(401);

    const ok = await send(sign(raw));
    expect(ok.status).toBe(200);
    expect((await ok.json()).outcome).toBe('applied');
    const replay = await send(sign(raw));
    expect(replay.status).toBe(409);
    expect((await replay.json()).error.code).toBe('WEBHOOK_REPLAYED');
    expect((await api('GET', `/api/orders/${o.id}`, undefined, a.customers[0].token)).body.payment_status).toBe('PAID');
  });

  it('an underpayment does not unlock acceptance', async () => {
    const a = await actors(0);
    const o = (await order(a)).body;
    expect((await pay(o.id, o.total - 100)).body.outcome).toBe('amount_mismatch');
    expect((await api('POST', `/api/orders/${o.id}/status`, { status: 'ACCEPTED' }, a.restaurants[0].token)).body.error.code).toBe('PAYMENT_REQUIRED');
  });
});

describe('live tracking over SSE', () => {
  it('streams snapshot, assignment, location with ETA and status changes', async () => {
    const a = await actors(1);
    const o = await readyOrder(a);
    const r = a.riders[0];
    const events: { event: string; data: any }[] = [];
    const ctl = new AbortController();
    const done = fetch(`${base}/api/orders/${o.id}/track?token=${o.customer.token}`, { signal: ctl.signal }).then(async (res) => {
      expect(res.headers.get('content-type')).toContain('text/event-stream');
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.*)$/m.exec(chunk)?.[1];
          const data = /^data: (.*)$/m.exec(chunk)?.[1];
          if (ev && data) events.push({ event: ev, data: JSON.parse(data) });
        }
      }
    });
    await waitFor(async () => events.length > 0);
    const [f] = await waitFor(async () => { const x = await offersFor(r); return x.length && x; });
    await api('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, undefined, r.token);
    const pick = (await api('GET', `/api/orders/${o.id}`, undefined, o.customer.token)).body.pickup;
    await api('POST', `/api/riders/${r.id}/location`, { lat: pick.lat + 0.01, lng: pick.lng }, r.token);
    await api('POST', `/api/riders/${r.id}/location`, { lat: pick.lat + 0.005, lng: pick.lng }, r.token);
    await api('POST', `/api/orders/${o.id}/status`, { status: 'PICKED_UP' }, r.token);
    await api('POST', `/api/riders/${r.id}/location`, { lat: pick.lat, lng: pick.lng }, r.token);
    await api('POST', `/api/orders/${o.id}/status`, { status: 'DELIVERED' }, r.token);
    await done; // stream closes itself after DELIVERED

    const names = events.map((e) => e.event);
    expect(names[0]).toBe('snapshot');
    expect(names).toContain('location');
    expect(events.filter((e) => e.event === 'status').map((e) => e.data.status)).toEqual(expect.arrayContaining(['READY', 'PICKED_UP', 'DELIVERED']));
    const locs = events.filter((e) => e.event === 'location');
    expect(locs[0].data.eta_seconds).toBeGreaterThan(locs[1].data.eta_seconds); // closer to the kitchen -> sooner
    expect(locs.every((l) => l.data.eta_seconds > 0 && l.data.eta_seconds < 3 * 3600)).toBe(true);
  });
});

describe('AI support (rules mode, no API key in tests)', () => {
  it('answers from real data and classifies delays', async () => {
    const a = await actors(0);
    const o = (await order(a)).body;
    const r = await api('POST', '/api/support/ask', { question: 'Where is my order?' }, a.customers[0].token);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ order_id: o.id, intent: 'where', facts: { status: 'PLACED', payment_status: 'PENDING' } });
    expect(r.body.answer).toContain('(status: PLACED)');
    const late = await api('POST', '/api/support/ask', { question: 'why is it late?', order_id: o.id }, a.customers[0].token);
    expect(late.body.intent).toBe('late');
  });

  it('grounding guard rejects answers that invent a status', async () => {
    const { groundedOk } = await import('../src/support.ts');
    const facts: any = { order: { status: 'READY' }, timeline: [{ event: 'PLACED' }, { event: 'PAID' }, { event: 'ACCEPTED' }, { event: 'READY' }] };
    expect(groundedOk('Your food is ready (status: READY).', facts)).toBe(true);
    expect(groundedOk('Your order was DELIVERED (status: DELIVERED).', facts)).toBe(false);
    expect(groundedOk('It is on the way (status: PICKED_UP).', facts)).toBe(false);
    expect(groundedOk('It is coming soon.', facts)).toBe(false);
  });

  it('classifies a paid-but-unaccepted order as the restaurant holding it up', async () => {
    const { classifyDelay } = await import('../src/support.ts');
    const now = Date.now();
    const o = { id: randomUUID(), status: 'PLACED', created_at: new Date(now - 20 * 60000), paid_at: new Date(now - 18 * 60000), pickup_lat: 12.9, pickup_lng: 77.6, dropoff_lat: 12.95, dropoff_lng: 77.62 };
    const d = await classifyDelay(o, now);
    expect(d).toMatchObject({ delayed: true, reason: 'RESTAURANT_NOT_ACCEPTING' });
  });
});
