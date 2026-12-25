/**
 * Load simulator: N moving riders, M orders over a time window, full lifecycle.
 *   node scripts/simulate.ts --riders 100 --orders 300 --window 120
 * Needs a server with EVAL_ENABLED=true. BASE_URL defaults to http://localhost:3000.
 * Riders ping every 5s, poll offers every second, ignore ~10% of offers (to exercise the
 * 30s timeout), batch orders from the same kitchen, and drive to pickup and drop-off.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    riders: { type: 'string', default: '100' },
    orders: { type: 'string', default: '300' },
    window: { type: 'string', default: '120' }, // seconds over which orders arrive
    ignore: { type: 'string', default: '0.1' }, // share of offers a rider lets lapse
    speed: { type: 'string', default: '60' }, // sim rider speed, m/s (time-compressed city)
    watch: { type: 'string', default: '5' }, // orders followed over SSE
  },
});
const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const N_RIDERS = +args.riders!, N_ORDERS = +args.orders!, WINDOW = +args.window! * 1000;
const IGNORE = +args.ignore!, SPEED = +args.speed!, WATCH = +args.watch!;
const CENTER = { lat: 12.9716, lng: 77.5946 };

type P = { lat: number; lng: number };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dist = (a: P, b: P) => Math.hypot((a.lat - b.lat) * 111_320, (a.lng - b.lng) * 111_320 * Math.cos((a.lat * Math.PI) / 180));

const stats = { http: 0, httpErrors: 0, created: 0, dupReplays: 0, paid: 0, delivered: 0, accepts: 0, lateAccepts: 0, lostRaces: 0, ignored: 0, batched: 0, sseEvents: 0, sseLocations: 0 };
const errorsByCode: Record<string, number> = {};
const readyAt = new Map<string, number>();
const assignLatency: number[] = [];
const winner = new Map<string, string>(); // order -> rider, as seen by clients
let clientDoubleAssign = 0;

async function call(method: string, path: string, body?: unknown, token?: string, headers: Record<string, string> = {}) {
  stats.http++;
  const raw = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(raw ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: raw,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (res.status >= 400) {
    stats.httpErrors++;
    const code = data?.error?.code ?? String(res.status);
    errorsByCode[code] = (errorsByCode[code] ?? 0) + 1;
  }
  return { status: res.status, data };
}

const sign = (raw: string) => {
  const t = Math.floor(Date.now() / 1000);
  return `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}`;
};

// ------------------------------------------------------------------ setup
const t0 = Date.now();
const actors = await call('POST', '/api/eval/actors', { riders: N_RIDERS, restaurants: 25, customers: 200, near: CENTER, rider_capacity: 2 });
if (actors.status !== 201) throw new Error(`eval hook failed: ${JSON.stringify(actors.data)} (is EVAL_ENABLED=true?)`);
const { riders, restaurants, customers } = actors.data as Record<string, { id: string; token: string; location: P }[]>;
console.log(`created ${riders.length} riders, ${restaurants.length} restaurants, ${customers.length} customers`);

let running = true;

// ------------------------------------------------------------------ riders
type Job = { id: string; pickup: P; dropoff: P; picked: boolean };
async function riderLoop(r: (typeof riders)[number]) {
  let pos = { ...r.location };
  const jobs: Job[] = [];
  const ignored = new Set<string>();
  let lastPing = 0;
  while (running) {
    const now = Date.now();
    if (now - lastPing >= 5000) {
      lastPing = now;
      await call('POST', `/api/riders/${r.id}/location`, pos, r.token);
    }
    // offers
    const { data } = await call('GET', `/api/riders/${r.id}/offers`, undefined, r.token);
    for (const f of data?.offers ?? []) {
      if (ignored.has(f.offer_id)) continue;
      if (Math.random() < IGNORE) {
        // let it lapse; sometimes try to grab it after the 30s window to prove late accepts bounce
        stats.ignored++;
        ignored.add(f.offer_id);
        if (Math.random() < 0.5) {
          setTimeout(async () => {
            const late = await call('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, undefined, r.token);
            if (late.data?.error?.code === 'OFFER_EXPIRED') stats.lateAccepts++;
            else if (late.status === 200) clientDoubleAssign += winner.has(f.order_id) && winner.get(f.order_id) !== r.id ? 1 : 0;
          }, 31_000);
        }
        continue;
      }
      const res = await call('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, undefined, r.token);
      if (res.status === 200) {
        stats.accepts++;
        if (winner.has(f.order_id) && winner.get(f.order_id) !== r.id) clientDoubleAssign++;
        winner.set(f.order_id, r.id);
        if (f.batched) stats.batched++;
        const ra = readyAt.get(f.order_id);
        if (ra) assignLatency.push(Date.now() - ra);
        jobs.push({ id: f.order_id, pickup: f.pickup, dropoff: f.dropoff, picked: false });
      } else if (res.data?.error?.code === 'OFFER_EXPIRED') stats.lateAccepts++;
      else stats.lostRaces++;
    }
    // move one second's worth toward the next stop
    const next = jobs.find((j) => !j.picked) ?? jobs[0];
    if (next) {
      const target = next.picked ? next.dropoff : next.pickup;
      const d = dist(pos, target);
      const step = Math.min(1, SPEED / Math.max(d, 1));
      pos = { lat: pos.lat + (target.lat - pos.lat) * step, lng: pos.lng + (target.lng - pos.lng) * step };
      if (dist(pos, target) < 30) {
        if (!next.picked) {
          // pick up everything waiting at this kitchen (batched orders)
          for (const j of jobs.filter((j) => !j.picked && dist(j.pickup, pos) < 50)) {
            const res = await call('POST', `/api/orders/${j.id}/status`, { status: 'PICKED_UP' }, r.token);
            if (res.status === 200) j.picked = true;
          }
        } else {
          const res = await call('POST', `/api/orders/${next.id}/status`, { status: 'DELIVERED' }, r.token);
          if (res.status === 200) stats.delivered++;
          jobs.splice(jobs.indexOf(next), 1);
          lastPing = 0; // report position promptly after a drop
        }
      }
    }
    await sleep(1000);
  }
}

// ------------------------------------------------------------------ orders
async function watch(orderId: string, token: string) {
  try {
    const res = await fetch(`${BASE}/api/orders/${orderId}/track?token=${token}`);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = dec.decode(value);
      stats.sseEvents += (chunk.match(/^event: /gm) ?? []).length;
      stats.sseLocations += (chunk.match(/^event: location/gm) ?? []).length;
    }
  } catch { /* stream closed */ }
}

async function placeOrder(i: number) {
  const c = customers[i % customers.length];
  const rest = restaurants[Math.floor(Math.random() * restaurants.length)];
  const key = randomUUID();
  const body = { restaurant_id: rest.id, items: [{ name: 'Masala Dosa', price: 90, qty: 1 + (i % 3) }, { name: 'Filter Coffee', price: 30, qty: 1 }] };
  const o = await call('POST', '/api/orders', body, c.token, { 'idempotency-key': key });
  if (o.status !== 201) return;
  stats.created++;
  if (i % 10 === 0) {
    // client retry with the same key (flaky network): must replay, not duplicate
    const again = await call('POST', '/api/orders', body, c.token, { 'idempotency-key': key });
    if (again.status === 200 && again.data.id === o.data.id) stats.dupReplays++;
  }
  if (i < WATCH) watch(o.data.id, c.token);
  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.data.id, amount: o.data.total } });
  const p = await call('POST', '/api/payments/webhook', raw, undefined, { 'x-signature': sign(raw) });
  if (p.data?.outcome === 'applied') stats.paid++;
  await call('POST', `/api/orders/${o.data.id}/status`, { status: 'ACCEPTED' }, rest.token);
  await sleep(2000 + Math.random() * 6000); // kitchen prep, time-compressed
  const r = await call('POST', `/api/orders/${o.data.id}/status`, { status: 'READY' }, rest.token);
  if (r.status === 200) readyAt.set(o.data.id, Date.now());
}

const riderLoops = riders.map((r, i) => sleep((i * 5000) / riders.length).then(() => riderLoop(r))); // stagger pings
const orderJobs: Promise<void>[] = [];
for (let i = 0; i < N_ORDERS; i++) {
  orderJobs.push(sleep((i * WINDOW) / N_ORDERS).then(() => placeOrder(i)));
}
const progress = setInterval(() => {
  console.log(`t+${Math.round((Date.now() - t0) / 1000)}s created=${stats.created} ready=${readyAt.size} assigned=${winner.size} delivered=${stats.delivered} http=${stats.http}`);
}, 10_000);

await Promise.all(orderJobs);
const deadline = Date.now() + 180_000;
while (stats.delivered < stats.created && Date.now() < deadline) await sleep(1000);
running = false;
clearInterval(progress);
await Promise.all(riderLoops);

// ------------------------------------------------------------------ report
const integrity = (await call('GET', '/api/eval/integrity')).data;
const pct = (xs: number[], p: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))] : 0);
console.log('\n================ simulation report ================');
console.log({
  duration_s: Math.round((Date.now() - t0) / 1000),
  ...stats,
  assign_latency_ms: { p50: pct(assignLatency, 50), p95: pct(assignLatency, 95), max: Math.max(0, ...assignLatency) },
  client_observed_double_assignment: clientDoubleAssign,
  errors_by_code: errorsByCode,
});
console.log('server integrity:', integrity);
const pass = integrity.ok && clientDoubleAssign === 0 && stats.delivered === stats.created;
console.log(pass ? 'PASS: every order delivered once, no double assignment, no rider over capacity' : 'FAIL');
process.exit(pass ? 0 : 1);
