import { config } from './config.ts';
import { redis } from './db.ts';
import { etaSeconds, haversineM, type EtaInput } from './geo.ts';
import { publish } from './events.ts';

/*
 * Location store (Redis only, no Postgres write per ping):
 *   riders:geo          GEO set   - nearest-rider queries (GEOSEARCH, O(N+log M))
 *   riders:seen         ZSET ms   - last ping time; range scan finds riders silent > 60s
 *   rider:loc:<id>      HASH      - lat, lng, ts, speed (for ETA)
 *   rider:orders:<id>   SET       - orders this rider is carrying (whom to push pings to)
 *   order:meta:<id>     STRING    - JSON snapshot the ping path needs to compute ETA
 * A ping is one pipelined round trip of O(log N) writes.
 */
const GEO = 'riders:geo';
const SEEN = 'riders:seen';
const locKey = (id: string) => `rider:loc:${id}`;
const ordersKey = (id: string) => `rider:orders:${id}`;
const metaKey = (id: string) => `order:meta:${id}`;

export type RiderLoc = { lat: number; lng: number; ts: number; speed: number };

export async function getRiderLoc(id: string): Promise<RiderLoc | null> {
  const h = await redis.hgetall(locKey(id));
  if (!h.lat) return null;
  return { lat: +h.lat, lng: +h.lng, ts: +h.ts, speed: +h.speed || 0 };
}

export const isOnline = (loc: RiderLoc | null, now = Date.now()) => !!loc && now - loc.ts < config.riderOfflineMs;

export async function recordPing(riderId: string, lat: number, lng: number, now = Date.now()) {
  const prev = await getRiderLoc(riderId);
  let speed = prev?.speed ?? 0;
  if (prev && now - prev.ts > 1000 && now - prev.ts < 120_000) {
    const inst = haversineM(prev, { lat, lng }) / ((now - prev.ts) / 1000);
    if (inst < 40) speed = speed ? 0.7 * speed + 0.3 * inst : inst; // EWMA; drop GPS teleports
  }
  const res = await redis
    .multi()
    .geoadd(GEO, lng, lat, riderId)
    .zadd(SEEN, now, riderId)
    .hset(locKey(riderId), { lat, lng, ts: now, speed: speed.toFixed(2) })
    .expire(locKey(riderId), 86400)
    .smembers(ordersKey(riderId))
    .exec();
  const orderIds = (res?.[4]?.[1] as string[]) ?? [];
  if (orderIds.length) {
    const metas = await redis.mget(orderIds.map(metaKey));
    await Promise.all(
      orderIds.map((oid, i) => {
        if (!metas[i]) return;
        const meta = JSON.parse(metas[i]!) as EtaInput;
        return publish(oid, 'location', {
          rider_id: riderId, lat, lng, speed_mps: +speed.toFixed(2), status: meta.status,
          eta_seconds: etaSeconds(meta, { lat, lng, speed }, now),
        });
      }),
    );
  }
  return { tracked_orders: orderIds.length, wasOffline: !isOnline(prev, now) };
}

/** Nearest online riders, closest first. */
export async function nearbyRiders(lat: number, lng: number, radiusKm: number, count = 30) {
  const hits = (await redis.geosearch(GEO, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', count, 'WITHDIST')) as [string, string][];
  if (!hits.length) return [];
  const seen = await redis.zmscore(SEEN, ...hits.map((h) => h[0]));
  const cutoff = Date.now() - config.riderOfflineMs;
  return hits
    .map(([id, d], i) => ({ id, distance_m: Math.round(+d * 1000), seen: Number(seen[i] ?? 0) }))
    .filter((r) => r.seen > cutoff);
}

/** Removes riders silent for longer than the offline window from the geo index. Returns their ids. */
export async function sweepOffline(now = Date.now()) {
  const stale = await redis.zrangebyscore(SEEN, '-inf', now - config.riderOfflineMs);
  if (stale.length) await redis.multi().zrem(GEO, ...stale).zrem(SEEN, ...stale).exec();
  return stale;
}

export async function onlineRiderIds(now = Date.now()) {
  return redis.zrangebyscore(SEEN, now - config.riderOfflineMs, '+inf');
}

export type OrderMeta = EtaInput & { id: string };

export async function trackOrder(riderId: string, meta: OrderMeta) {
  await redis.multi().sadd(ordersKey(riderId), meta.id).set(metaKey(meta.id), JSON.stringify(meta), 'EX', 86400).exec();
}
export async function updateOrderMeta(meta: OrderMeta) {
  await redis.set(metaKey(meta.id), JSON.stringify(meta), 'EX', 86400);
}
export async function untrackOrder(riderId: string, orderId: string) {
  await redis.multi().srem(ordersKey(riderId), orderId).del(metaKey(orderId)).exec();
}
export async function riderOrderIds(riderId: string) {
  return redis.smembers(ordersKey(riderId));
}
