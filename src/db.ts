import pg from 'pg';
import { Redis } from 'ioredis';
import { readFileSync } from 'node:fs';
import { config } from './config.ts';

// numeric -> JS number (money fits comfortably in a double at 2dp)
pg.types.setTypeParser(1700, (v) => Number(v));

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: Number(process.env.PG_POOL_MAX ?? 30) });
export const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: null });

export type Tx = pg.PoolClient;

export async function tx<T>(fn: (c: Tx) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export async function migrate() {
  const sql = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
  await tx(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(424242)'); // several replicas may boot at once
    await c.query(sql);
  });
}

export async function closeAll() {
  await Promise.allSettled([pool.end(), redis.quit()]);
}
