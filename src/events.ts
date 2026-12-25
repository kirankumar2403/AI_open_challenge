import { Redis } from 'ioredis';
import { config } from './config.ts';
import { redis, type Tx } from './db.ts';

/**
 * Realtime fan-out goes through Redis pub/sub, so any API replica can serve a tracking stream
 * no matter which replica (or worker) produced the event.
 */
export const channel = (orderId: string) => `order:${orderId}`;

export function publish(orderId: string, event: string, data: object) {
  return redis.publish(channel(orderId), JSON.stringify({ event, data: { order_id: orderId, ...data, at: new Date().toISOString() } }));
}

/** Durable timeline row (used by support/ops) + live push. */
export async function recordEvent(c: Tx, orderId: string, type: string, data: object = {}) {
  await c.query('INSERT INTO order_events (order_id, type, data) VALUES ($1,$2,$3)', [orderId, type, data]);
}

type Listener = (msg: string) => void;
const listeners = new Map<string, Set<Listener>>();
let sub: Redis | undefined;

/** One shared subscriber connection per process; subscribe/unsubscribe per channel refcount. */
export async function subscribe(orderId: string, fn: Listener): Promise<() => void> {
  if (!sub) {
    sub = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
    sub.on('message', (ch: string, msg: string) => listeners.get(ch)?.forEach((l) => l(msg)));
  }
  const ch = channel(orderId);
  let set = listeners.get(ch);
  if (!set) {
    listeners.set(ch, (set = new Set()));
    await sub.subscribe(ch);
  }
  set.add(fn);
  return () => {
    set.delete(fn);
    if (set.size === 0 && listeners.get(ch) === set) {
      listeners.delete(ch);
      sub?.unsubscribe(ch).catch(() => {});
    }
  };
}

export async function closeEvents() {
  await sub?.quit().catch(() => {});
}
