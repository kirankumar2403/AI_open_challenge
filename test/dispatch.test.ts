import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { actors, api, offersFor, readyOrder, sleep, startServer, stopServer, waitFor, type Actors } from './helpers.ts';

beforeAll(startServer);
afterAll(stopServer);

const integrity = async () => (await api('GET', '/api/eval/integrity')).body;

describe('dispatch under concurrency', () => {
  it('50 parallel dispatch runs for one order create exactly one live offer', async () => {
    const a = await actors(10);
    const o = await readyOrder(a);
    const { dispatchOrder } = await import('../src/dispatch.ts');
    await Promise.all(Array.from({ length: 50 }, () => dispatchOrder(o.id)));
    const { pool } = await import('../src/db.ts');
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [o.id]);
    expect(rows[0].n).toBe(1);
  });

  it('one rider (capacity 2) and 8 orders ready at once: never more than 2 reserved', async () => {
    const a = await actors(1, 1, 1, 2);
    const orders = await Promise.all(Array.from({ length: 8 }, (_, i) => readyOrder(a, i)));
    const { dispatchOrder } = await import('../src/dispatch.ts');
    await Promise.all(orders.flatMap((o) => [dispatchOrder(o.id), dispatchOrder(o.id)]));
    const rider = a.riders[0];
    const offers = await waitFor(async () => { const f = await offersFor(rider); return f.length === 2 && f; });
    const accepts = await Promise.all(offers.map((f) => api('POST', `/api/riders/${rider.id}/offers/${f.offer_id}/accept`, undefined, rider.token)));
    expect(accepts.map((r) => r.status)).toEqual([200, 200]);
    await sleep(500);
    expect(await offersFor(rider)).toHaveLength(0); // full: nothing more is offered
    const state = await api('GET', `/api/riders/${rider.id}`, undefined, rider.token);
    expect(state.body).toMatchObject({ capacity: 2, load: 2 });
    expect((await integrity()).ok).toBe(true);
  });

  it('the same offer accepted 20 times in parallel assigns the order once', async () => {
    const a = await actors(1);
    const o = await readyOrder(a);
    const r = a.riders[0];
    const [f] = await waitFor(async () => { const x = await offersFor(r); return x.length && x; });
    const res = await Promise.all(Array.from({ length: 20 }, () => api('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, undefined, r.token)));
    expect(res.every((x) => x.status === 200 && x.body.order.rider_id === r.id)).toBe(true);
    const { pool } = await import('../src/db.ts');
    const { rows } = await pool.query('SELECT load FROM riders WHERE id = $1', [r.id]);
    expect(rows[0].load).toBe(1);
    expect((await api('GET', `/api/orders/${o.id}`, undefined, o.customer.token)).body.rider_id).toBe(r.id);
  });

  it('30 riders x 90 orders, every rider greedily accepting: zero double assignment, zero overload', async () => {
    const a = await actors(30, 5, 10, 2);
    const orders = await Promise.all(Array.from({ length: 90 }, (_, i) => readyOrder(a, i)));
    const ids = new Set(orders.map((o) => o.id));
    const assigned = new Map<string, string>();
    let rounds = 0;
    // riders accept everything they see; once full they deliver an order to free capacity
    while (assigned.size < ids.size && rounds++ < 120) {
      await Promise.all(a.riders.map(async (r) => {
        const offers = await offersFor(r);
        await Promise.all(offers.map(async (f) => {
          const res = await api('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, undefined, r.token);
          if (res.status === 200) {
            expect(assigned.get(f.order_id) ?? r.id).toBe(r.id);
            assigned.set(f.order_id, r.id);
            await api('POST', `/api/orders/${f.order_id}/status`, { status: 'PICKED_UP' }, r.token);
            await api('POST', `/api/orders/${f.order_id}/status`, { status: 'DELIVERED' }, r.token);
          }
        }));
      }));
      await sleep(150);
    }
    expect(assigned.size).toBe(90);
    const rep = await integrity();
    expect(rep).toMatchObject({
      ok: true, orders_with_multiple_accepted_offers: 0, orders_rider_mismatch: 0, riders_over_capacity: 0, riders_with_load_drift: 0,
    });
  });
});

describe('offer timeout and rejection', () => {
  it('admin can accept an offer for a database rider', async () => {
    const a = await actors(1);
    const o = await readyOrder(a);
    const rider = a.riders[0];
    const { signToken } = await import('../src/auth.ts');
    const admin = signToken({ sub: '00000000-0000-4000-8000-000000000001', role: 'admin' });
    const offers = await waitFor(async () => {
      const r = await api('GET', `/api/riders/${rider.id}/offers`, undefined, admin);
      return r.body.offers.length ? r.body.offers : null;
    });
    const accepted = await api('POST', `/api/riders/${rider.id}/offers/${offers[0].offer_id}/accept`, undefined, admin);
    expect(accepted.status).toBe(200);
    expect(accepted.body.order).toMatchObject({ id: o.id, rider_id: rider.id });
  });

  it('a late accept gets 409 OFFER_EXPIRED and the order moves to the next rider', async () => {
    const a = await actors(2);
    const o = await readyOrder(a);
    const first = await waitFor(async () => {
      for (const r of a.riders) { const f = await offersFor(r); if (f.length) return { r, f: f[0] }; }
    });
    await sleep(2600); // OFFER_TTL_MS is 2000 in tests (30000 in production)
    const late = await api('POST', `/api/riders/${first.r.id}/offers/${first.f.offer_id}/accept`, undefined, first.r.token);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('OFFER_EXPIRED');
    const other = a.riders.find((r) => r.id !== first.r.id)!;
    const [f2] = await waitFor(async () => { const x = await offersFor(other); return x.length && x; });
    expect(f2.order_id).toBe(o.id);
    const ok = await api('POST', `/api/riders/${other.id}/offers/${f2.offer_id}/accept`, undefined, other.token);
    expect(ok.status).toBe(200);
    expect((await integrity()).ok).toBe(true);
  });

  it('offers go nearest first, one rider at a time: decline, then timeout, then the next nearest accepts', async () => {
    const a = await actors(3);
    const k = a.restaurants[0].location;
    const place = (r: Actors['riders'][number], metres: number) =>
      api('POST', `/api/riders/${r.id}/location`, { lat: k.lat + metres / 111_320, lng: k.lng }, r.token);
    const [far, near, mid] = a.riders; // index order deliberately differs from distance order
    await Promise.all([place(far, 800), place(near, 100), place(mid, 400)]);
    const o = await readyOrder(a);
    const offerTo = async (r: Actors['riders'][number]) => {
      const f = await waitFor(async () => (await offersFor(r)).find((x) => x.order_id === o.id), 5000);
      for (const other of a.riders) if (other !== r) expect(await offersFor(other)).toEqual([]); // one rider at a time
      return f;
    };

    const f1 = await offerTo(near);
    expect((await api('POST', `/api/riders/${near.id}/offers/${f1.offer_id}/reject`, undefined, near.token)).status).toBe(200);
    const f2 = await offerTo(mid);
    await sleep(2600); // mid lets it time out (OFFER_TTL_MS is 2000 in tests)
    const f3 = await offerTo(far);
    expect([f1.distance_m, f2.distance_m, f3.distance_m]).toEqual([...[f1.distance_m, f2.distance_m, f3.distance_m]].sort((x, y) => x - y));
    const ok = await api('POST', `/api/riders/${far.id}/offers/${f3.offer_id}/accept`, undefined, far.token);
    expect(ok.status).toBe(200);
    expect(ok.body.order.rider_id).toBe(far.id);
    expect((await integrity()).ok).toBe(true);
  });

  it('rejecting passes the order on immediately and frees the capacity', async () => {
    const a = await actors(2);
    const o = await readyOrder(a);
    const first = await waitFor(async () => {
      for (const r of a.riders) { const f = await offersFor(r); if (f.length) return { r, f: f[0] }; }
    });
    const rej = await api('POST', `/api/riders/${first.r.id}/offers/${first.f.offer_id}/reject`, undefined, first.r.token);
    expect(rej.status).toBe(200);
    const other = a.riders.find((r) => r.id !== first.r.id)!;
    const [f2] = await waitFor(async () => { const x = await offersFor(other); return x.length && x; }, 3000);
    expect(f2.order_id).toBe(o.id);
    expect((await api('GET', `/api/riders/${first.r.id}`, undefined, first.r.token)).body.load).toBe(0);
  });

  it('riders silent for 60s go offline, lose pending offers and get no new ones', async () => {
    const a = await actors(1);
    const o = await readyOrder(a);
    const r = a.riders[0];
    await waitFor(async () => (await offersFor(r)).length);
    const { sweepOffline } = await import('../src/locations.ts');
    const { closeOffer } = await import('../src/dispatch.ts');
    const { pool } = await import('../src/db.ts');
    const gone = await sweepOffline(Date.now() + 61_000);
    expect(gone).toContain(r.id);
    const { rows } = await pool.query(`SELECT id FROM offers WHERE rider_id = $1 AND status = 'PENDING'`, [r.id]);
    for (const f of rows) await closeOffer(f.id, 'EXPIRED', false);
    expect((await api('GET', `/api/riders/${r.id}`, undefined, r.token)).body.load).toBe(0);
    await sleep(800);
    expect(await offersFor(r)).toHaveLength(0);
    expect((await api('GET', `/api/orders/${o.id}`, undefined, o.customer.token)).body.rider_id).toBeNull();
  });
});
