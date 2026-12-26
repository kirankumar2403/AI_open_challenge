import pg from 'pg';
import { Redis } from 'ioredis';
import { config } from '../src/config.ts';

if (!process.env.DATABASE_URL || !process.env.REDIS_URL || !process.argv.includes('--target=render') || !process.argv.includes('--confirm-eval-cleanup')) {
  throw new Error('Set DATABASE_URL and REDIS_URL, then pass --target=render --confirm-eval-cleanup to delete eval-generated data.');
}

const pool = new pg.Pool({ connectionString: config.databaseUrl });
const client = await pool.connect();
let committed = false;

try {
  await client.query('BEGIN');
  await client.query(`
    CREATE TEMP TABLE cleanup_eval_users ON COMMIT DROP AS
    SELECT id, role FROM users
     WHERE name ~ '^eval-(customer|restaurant|rider)-[0-9]+$'
  `);
  await client.query(`
    CREATE TEMP TABLE cleanup_eval_orders ON COMMIT DROP AS
    SELECT DISTINCT o.id
      FROM orders o
     WHERE o.customer_id IN (SELECT id FROM cleanup_eval_users)
        OR o.restaurant_id IN (SELECT id FROM cleanup_eval_users)
        OR o.rider_id IN (SELECT id FROM cleanup_eval_users)
  `);
  const { rows: matchedUsers } = await client.query('SELECT id, role FROM cleanup_eval_users');
  const { rows: matchedOrders } = await client.query(`
    SELECT o.id, o.rider_id
      FROM orders o
      JOIN cleanup_eval_orders e ON e.id = o.id
  `);

  const counts = await client.query(`
    SELECT
      (SELECT count(*)::int FROM cleanup_eval_users) AS users,
      (SELECT count(*)::int FROM cleanup_eval_orders) AS orders
  `);
  const removedEvents = await client.query(
    'DELETE FROM order_events e USING cleanup_eval_orders o WHERE e.order_id = o.id',
  );
  const removedPayments = await client.query(
    'DELETE FROM payment_events p USING cleanup_eval_orders o WHERE p.order_id = o.id',
  );
  const removedOffers = await client.query(`
    DELETE FROM offers f
     WHERE f.order_id IN (SELECT id FROM cleanup_eval_orders)
        OR f.rider_id IN (SELECT id FROM cleanup_eval_users)
  `);
  const removedOrders = await client.query(
    'DELETE FROM orders o USING cleanup_eval_orders e WHERE o.id = e.id',
  );
  const removedUsers = await client.query(
    'DELETE FROM users u USING cleanup_eval_users e WHERE u.id = e.id',
  );
  await client.query('COMMIT');
  committed = true;

  const postgres = {
    users: removedUsers.rowCount,
    orders: removedOrders.rowCount,
    offers: removedOffers.rowCount,
    orderEvents: removedEvents.rowCount,
    paymentEvents: removedPayments.rowCount,
    matchedUsersBeforeDelete: counts.rows[0].users,
    matchedOrdersBeforeDelete: counts.rows[0].orders,
  };

  const evalRiderIds = matchedUsers.filter((u) => u.role === 'rider').map((u) => u.id as string);
  const ordersByRider = new Map<string, string[]>();
  for (const order of matchedOrders) {
    if (order.rider_id) ordersByRider.set(order.rider_id, [...(ordersByRider.get(order.rider_id) ?? []), order.id]);
  }

  const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
  try {
    const transaction = redis.multi();
    for (const order of matchedOrders) transaction.del(`order:meta:${order.id}`);
    for (const [riderId, orderIds] of ordersByRider) transaction.srem(`rider:orders:${riderId}`, ...orderIds);
    for (const riderId of evalRiderIds) {
      transaction.zrem('riders:geo', riderId);
      transaction.zrem('riders:seen', riderId);
      transaction.del(`rider:loc:${riderId}`, `rider:orders:${riderId}`);
    }
    const redisResults = await transaction.exec();
    const redisError = redisResults?.find(([error]) => error)?.[0];
    if (redisError) throw redisError;
    console.log(JSON.stringify({
      postgres,
      redisCommandsIssued: matchedOrders.length + ordersByRider.size + evalRiderIds.length * 4,
    }, null, 2));
  } catch (error) {
    console.error(JSON.stringify({ postgres, redisCleanup: 'failed after PostgreSQL commit' }, null, 2));
    throw error;
  } finally {
    await redis.quit();
  }
} catch (error) {
  if (!committed) await client.query('ROLLBACK');
  throw error;
} finally {
  client.release();
  await pool.end();
}
