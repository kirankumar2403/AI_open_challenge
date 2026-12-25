import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { config } from './config.ts';
import { pool, redis, tx, type Tx } from './db.ts';
import { bearingDeg, haversineM, type Point } from './geo.ts';
import { publish, recordEvent } from './events.ts';
import { nearbyRiders, onlineRiderIds, sweepOffline } from './locations.ts';

/*
 * Dispatch is never done inside an HTTP request. Requests only enqueue; this module's worker
 * does the matching. Safety does not depend on the queue delivering exactly once: every step
 * re-checks state under a row lock, and Postgres constraints make double assignment and
 * over-capacity impossible even if two workers race on the same order or rider:
 *   1. orders row lock (SELECT ... FOR UPDATE) serialises all dispatch work per order
 *   2. unique partial index one_live_offer_per_order: max one PENDING/ACCEPTED offer per order
 *   3. riders.load is reserved at offer time with UPDATE ... WHERE load < capacity, backed by
 *      CHECK (load <= capacity), so an accept can never put a rider over capacity
 *   4. orders.rider_id is set with WHERE rider_id IS NULL
 * Lock order everywhere is orders -> offers -> riders, so these transactions cannot deadlock.
 */

const QUEUE = 'dispatch';
let queue: Queue | undefined;
const q = () => (queue ??= new Queue(QUEUE, { connection: redis }));

const jobOpts = { removeOnComplete: true, removeOnFail: 500, attempts: 3, backoff: { type: 'exponential', delay: 200 } };

export async function enqueueDispatch(orderId: string) {
  await q().add('dispatch', { orderId }, jobOpts);
}

async function scheduleExpiry(offerId: string) {
  // +250ms so the DB clock has certainly passed expires_at when the job runs
  await q().add('expire', { offerId }, { ...jobOpts, delay: config.offerTtlMs + 250, jobId: `expire-${offerId}` });
}

export async function getSurge(): Promise<number> {
  return Number((await redis.get('surge:multiplier')) ?? 1) || 1;
}

type Candidate = { id: string; distance_m: number; cost: number; batched: boolean };

/** One dispatch attempt for one order. Idempotent: safe to run any number of times. */
export async function dispatchOrder(orderId: string): Promise<'offered' | 'no_rider' | 'skip'> {
  const { rows: [o] } = await pool.query(
    `SELECT o.id, o.status, o.rider_id, o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng, o.dispatch_attempts,
            EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING') AS has_pending
       FROM orders o WHERE o.id = $1`,
    [orderId],
  );
  if (!o || o.status !== 'READY' || o.rider_id || o.has_pending) return 'skip';

  const surge = await getSurge();
  const pickup: Point = { lat: o.pickup_lat, lng: o.pickup_lng };
  const dropoff: Point = { lat: o.dropoff_lat, lng: o.dropoff_lng };
  // radius widens with each failed attempt, and starts wider when demand outstrips supply
  const radius = Math.min(config.dispatchMaxRadiusKm, config.dispatchRadiusKm * (surge >= 1.5 ? 1.5 : 1) + o.dispatch_attempts * 1.5);

  let near = await nearbyRiders(pickup.lat, pickup.lng, radius, 40);
  // don't re-offer to riders who just let this order expire or declined it
  const { rows: tried } = await pool.query(
    `SELECT DISTINCT rider_id FROM offers WHERE order_id = $1 AND created_at > now() - interval '3 minutes'`,
    [orderId],
  );
  const skip = new Set(tried.map((r) => r.rider_id));
  near = near.filter((r) => !skip.has(r.id));

  const ranked: Candidate[] = [];
  if (near.length) {
    const ids = near.map((r) => r.id);
    const [{ rows: free }, { rows: carrying }] = await Promise.all([
      pool.query('SELECT id, load FROM riders WHERE id = ANY($1) AND load < capacity', [ids]),
      pool.query(
        `SELECT rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng FROM orders WHERE rider_id = ANY($1) AND status = 'READY'`,
        [ids],
      ),
    ]);
    const load = new Map(free.map((r) => [r.id, r.load as number]));
    const myBearing = bearingDeg(pickup, dropoff);
    for (const r of near) {
      if (!load.has(r.id)) continue;
      // Batching: a rider heading to the same kitchen with a drop in the same direction gets
      // this order too (one route, two orders). Under surge we lean on batching harder.
      const batched = carrying.some((c) => {
        if (c.rider_id !== r.id) return false;
        if (haversineM(pickup, { lat: c.pickup_lat, lng: c.pickup_lng }) > 400) return false;
        const cd = { lat: c.dropoff_lat, lng: c.dropoff_lng };
        const angle = Math.abs(((bearingDeg({ lat: c.pickup_lat, lng: c.pickup_lng }, cd) - myBearing + 540) % 360) - 180);
        return haversineM(dropoff, cd) < 2500 || angle < 35;
      });
      const busyPenalty = load.get(r.id)! > 0 && !batched ? 1500 : 0;
      const batchBonus = batched ? (surge >= 1.5 ? 3000 : 1500) : 0;
      ranked.push({ id: r.id, distance_m: r.distance_m, cost: r.distance_m + busyPenalty - batchBonus, batched });
    }
    ranked.sort((a, b) => a.cost - b.cost);
  }

  const offer = await tx(async (c) => {
    const { rows: [locked] } = await c.query('SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (locked.status !== 'READY' || locked.rider_id) return 'skip' as const;
    const { rowCount: pending } = await c.query(`SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
    if (pending) return 'skip' as const;

    for (const cand of ranked.slice(0, 10)) {
      const { rowCount } = await c.query('UPDATE riders SET load = load + 1 WHERE id = $1 AND load < capacity', [cand.id]);
      if (!rowCount) continue; // filled up since we looked; try the next one
      const { rows: [f] } = await c.query(
        `INSERT INTO offers (order_id, rider_id, distance_m, batched, expires_at)
         VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5::double precision / 1000)) RETURNING id, expires_at`,
        [orderId, cand.id, cand.distance_m, cand.batched, config.offerTtlMs],
      );
      await c.query('UPDATE orders SET dispatch_attempts = dispatch_attempts + 1, next_dispatch_at = NULL WHERE id = $1', [orderId]);
      await recordEvent(c, orderId, 'OFFERED', { offer_id: f.id, rider_id: cand.id, distance_m: cand.distance_m, batched: cand.batched });
      return { ...f, rider_id: cand.id, batched: cand.batched };
    }
    await c.query(
      `UPDATE orders SET dispatch_attempts = dispatch_attempts + 1, next_dispatch_at = now() + interval '2 seconds' WHERE id = $1`,
      [orderId],
    );
    return null;
  });

  if (offer === 'skip') return 'skip';
  if (!offer) {
    await publish(orderId, 'dispatch', { state: 'SEARCHING', radius_km: radius });
    return 'no_rider';
  }
  await scheduleExpiry(offer.id);
  await publish(orderId, 'dispatch', { state: 'OFFERED', offer_expires_at: offer.expires_at, batched: offer.batched });
  return 'offered';
}

/**
 * Ends a PENDING offer (timeout, rider declined, rider went offline) and puts the order back
 * up for dispatch. Must be called with the order row already locked.
 */
export async function closeOfferLocked(c: Tx, offerId: string, status: 'EXPIRED' | 'REJECTED', onlyIfDue: boolean) {
  const { rows: [f] } = await c.query(
    `UPDATE offers SET status = $2, responded_at = now()
      WHERE id = $1 AND status = 'PENDING' ${onlyIfDue ? 'AND expires_at <= now()' : ''}
      RETURNING order_id, rider_id`,
    [offerId, status],
  );
  if (!f) return null;
  await c.query('UPDATE riders SET load = load - 1 WHERE id = $1', [f.rider_id]);
  await c.query(`UPDATE orders SET next_dispatch_at = now() WHERE id = $1 AND status = 'READY' AND rider_id IS NULL`, [f.order_id]);
  await recordEvent(c, f.order_id, `OFFER_${status}`, { offer_id: offerId, rider_id: f.rider_id });
  return f as { order_id: string; rider_id: string };
}

export async function closeOffer(offerId: string, status: 'EXPIRED' | 'REJECTED', onlyIfDue = true) {
  const closed = await tx(async (c) => {
    const { rows: [f] } = await c.query('SELECT order_id FROM offers WHERE id = $1', [offerId]);
    if (!f) return null;
    await c.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [f.order_id]); // lock order first
    return closeOfferLocked(c, offerId, status, onlyIfDue);
  });
  if (closed) await enqueueDispatch(closed.order_id);
  return closed;
}

/** Periodic safety net + housekeeping. Every query is claim-based, so N replicas can run it. */
export async function sweep() {
  // riders silent > 60s go offline; their pending offers are withdrawn right away
  const offline = await sweepOffline();
  if (offline.length) {
    const { rows } = await pool.query(`SELECT id FROM offers WHERE status = 'PENDING' AND rider_id = ANY($1)`, [offline]);
    for (const r of rows) await closeOffer(r.id, 'EXPIRED', false);
  }
  // offers whose expiry job was lost (crash, Redis flush)
  const { rows: overdue } = await pool.query(
    `SELECT id FROM offers WHERE status = 'PENDING' AND expires_at < now() - interval '1 second' LIMIT 500`,
  );
  for (const r of overdue) await closeOffer(r.id, 'EXPIRED');
  // READY orders waiting for a rider: claim with SKIP LOCKED, push the next check out 5s
  const { rows: due } = await pool.query(
    `UPDATE orders SET next_dispatch_at = now() + interval '5 seconds'
      WHERE id IN (SELECT id FROM orders WHERE status = 'READY' AND rider_id IS NULL AND next_dispatch_at <= now()
                   ORDER BY next_dispatch_at LIMIT 500 FOR UPDATE SKIP LOCKED)
      RETURNING id`,
  );
  await Promise.all(due.map((r) => enqueueDispatch(r.id)));
}

/** Surge = unassigned demand vs free rider slots, refreshed every few seconds. */
export async function refreshSurge() {
  const online = await onlineRiderIds();
  const [{ rows: [s] }, { rows: [d] }] = await Promise.all([
    pool.query('SELECT COALESCE(sum(capacity - load), 0)::int AS slots FROM riders WHERE id = ANY($1)', [online]),
    pool.query(`SELECT count(*)::int AS n FROM orders WHERE status IN ('ACCEPTED','READY') AND rider_id IS NULL`),
  ]);
  const ratio = d.n / Math.max(1, s.slots);
  const surge = Math.min(2.5, Math.max(1, Math.round((1 + (ratio - 1) * 0.5) * 10) / 10));
  await redis.set('surge:multiplier', String(surge), 'EX', 60);
  return { surge, demand: d.n, free_slots: s.slots, online_riders: online.length };
}

let worker: Worker | undefined;
let timers: NodeJS.Timeout[] = [];

export function startWorker(log: { error: (o: unknown, m?: string) => void }) {
  worker = new Worker(
    QUEUE,
    async (job) => (job.name === 'expire' ? closeOffer(job.data.offerId, 'EXPIRED') : dispatchOrder(job.data.orderId)),
    { connection: new Redis(config.redisUrl, { maxRetriesPerRequest: null }), concurrency: config.dispatchConcurrency },
  );
  worker.on('failed', (job, err) => log.error({ err, job: job?.name, data: job?.data }, 'dispatch job failed'));
  let sweeping = false;
  timers = [
    setInterval(async () => {
      if (sweeping) return;
      sweeping = true;
      await sweep().catch((err) => log.error({ err }, 'sweep failed'));
      sweeping = false;
    }, 2000),
    setInterval(() => refreshSurge().catch((err) => log.error({ err }, 'surge failed')), 5000),
  ];
}

export async function stopWorker() {
  timers.forEach(clearInterval);
  await worker?.close();
  await queue?.close();
}

