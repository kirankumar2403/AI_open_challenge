import type { FastifyInstance } from 'fastify';
import Anthropic from '@anthropic-ai/sdk';
import { auth, type Principal } from './auth.ts';
import { config } from './config.ts';
import { pool } from './db.ts';
import { badRequest, errorSchema, notFound } from './errors.ts';
import { etaSeconds, haversineM } from './geo.ts';
import { loadVisibleOrder, metaOf, orderView, STATUSES } from './orders.ts';
import { getRiderLoc, isOnline } from './locations.ts';
import { integrityReport } from './eval.ts';
import { refreshSurge } from './dispatch.ts';

// ---------------------------------------------------------------------------------------------
// Delay classification: deterministic, explainable rules over the order's real timeline.
// The same function feeds ops dashboards and the support bot (so both always agree).
// ---------------------------------------------------------------------------------------------
export type DelayReason =
  | 'ON_TIME' | 'PAYMENT_PENDING' | 'RESTAURANT_NOT_ACCEPTING' | 'KITCHEN_DELAY' | 'NO_RIDER_AVAILABLE'
  | 'RIDERS_DECLINING' | 'RIDER_OFFLINE' | 'RIDER_SLOW_TO_RESTAURANT' | 'SLOW_IN_TRANSIT' | 'COMPLETED';

const min = (ms: number) => Math.round(ms / 60000);

export async function classifyDelay(o: any, now = Date.now()) {
  const t = (d: Date | null) => (d ? new Date(d).getTime() : null);
  // promise made at checkout: prep + dispatch + ride, computed the same way as the live ETA
  const promisedAt = t(o.created_at)! + etaSeconds({ ...metaOf(o), status: 'PLACED' }, null)! * 1000;
  const loc = o.rider_id ? await getRiderLoc(o.rider_id) : null;
  const eta = etaSeconds(metaOf(o), loc, now);
  const expectedAt = eta === null ? t(o.delivered_at ?? o.cancelled_at) ?? now : now + eta * 1000;
  const minutesLate = Math.max(0, min(expectedAt - promisedAt));

  let reason: DelayReason = 'ON_TIME';
  let detail = 'Everything is on schedule';
  const since = (d: Date | null) => (d ? now - new Date(d).getTime() : 0);

  if (o.status === 'DELIVERED' || o.status === 'CANCELLED') {
    reason = 'COMPLETED';
    detail = `Order ${o.status.toLowerCase()}`;
  } else if (o.status === 'PLACED' && !o.paid_at && since(o.created_at) > 5 * 60000) {
    reason = 'PAYMENT_PENDING';
    detail = `No successful payment ${min(since(o.created_at))} min after placing`;
  } else if (o.status === 'PLACED' && o.paid_at && since(o.paid_at) > 5 * 60000) {
    reason = 'RESTAURANT_NOT_ACCEPTING';
    detail = `Paid ${min(since(o.paid_at))} min ago, restaurant has not accepted`;
  } else if (o.status === 'ACCEPTED' && since(o.accepted_at) > 20 * 60000) {
    reason = 'KITCHEN_DELAY';
    detail = `Being prepared for ${min(since(o.accepted_at))} min (expected ~15)`;
  } else if (o.status === 'READY' && !o.rider_id && since(o.ready_at) > 3 * 60000) {
    const { rows: [f] } = await pool.query(
      `SELECT count(*) FILTER (WHERE status IN ('EXPIRED','REJECTED'))::int AS declined FROM offers WHERE order_id = $1`, [o.id]);
    reason = f.declined >= 2 ? 'RIDERS_DECLINING' : 'NO_RIDER_AVAILABLE';
    detail = f.declined >= 2
      ? `${f.declined} riders let the offer lapse or declined; still searching`
      : `Food ready ${min(since(o.ready_at))} min, no free rider nearby yet (${o.dispatch_attempts} dispatch attempts)`;
  } else if ((o.status === 'READY' || o.status === 'PICKED_UP') && o.rider_id && !isOnline(loc)) {
    reason = 'RIDER_OFFLINE';
    detail = loc ? `Rider's last location ping was ${min(now - loc.ts)} min ago` : 'Rider has never sent a location';
  } else if (o.status === 'READY' && o.rider_id && since(o.assigned_at) > 15 * 60000) {
    reason = 'RIDER_SLOW_TO_RESTAURANT';
    detail = `Rider assigned ${min(since(o.assigned_at))} min ago, not yet picked up` + (loc ? `, ${Math.round(haversineM(loc, { lat: o.pickup_lat, lng: o.pickup_lng }))} m from the restaurant` : '');
  } else if (o.status === 'PICKED_UP' && minutesLate > 5) {
    reason = 'SLOW_IN_TRANSIT';
    detail = `Picked up ${min(since(o.picked_up_at))} min ago; running ${minutesLate} min behind the promise`;
  } else if (minutesLate > 5) {
    reason = o.status === 'ACCEPTED' ? 'KITCHEN_DELAY' : o.status === 'READY' && !o.rider_id ? 'NO_RIDER_AVAILABLE' : 'SLOW_IN_TRANSIT';
    detail = `Running ${minutesLate} min behind the promised time`;
  }
  return {
    delayed: reason !== 'ON_TIME' && reason !== 'COMPLETED',
    reason, detail, minutes_late: minutesLate,
    promised_by: new Date(promisedAt).toISOString(),
    expected_by: new Date(expectedAt).toISOString(),
  };
}

// ---------------------------------------------------------------------------------------------
// Support bot. The model only sees data through tools bound to ONE order the caller may see,
// so it can't be talked into reading someone else's order, and every claim must come from a tool.
// ---------------------------------------------------------------------------------------------
async function timeline(orderId: string) {
  const { rows } = await pool.query('SELECT type, data, at FROM order_events WHERE order_id = $1 ORDER BY id', [orderId]);
  return rows.map((r) => ({ event: r.type, at: r.at.toISOString(), ...(r.data.reason ? { reason: r.data.reason } : {}) }));
}

type Facts = { order: Awaited<ReturnType<typeof orderView>>; delay: Awaited<ReturnType<typeof classifyDelay>>; timeline: Awaited<ReturnType<typeof timeline>> };

async function gather(o: any): Promise<Facts> {
  const [order, delay, tl] = await Promise.all([orderView(o), classifyDelay(o), timeline(o.id)]);
  return { order, delay, timeline: tl };
}

const STATUS_TEXT: Record<string, string> = {
  PLACED: 'placed and waiting for the restaurant to confirm',
  ACCEPTED: 'confirmed and being prepared by the restaurant',
  READY: 'ready at the restaurant',
  PICKED_UP: 'picked up and on its way to you',
  DELIVERED: 'delivered',
  CANCELLED: 'cancelled',
};

export function detectIntent(q: string): 'where' | 'late' | 'other' {
  if (/\b(late|delay|delayed|slow|taking (so )?long|why)\b/i.test(q)) return 'late';
  if (/\b(where|status|track|when|eta|arriv|how long|coming)\b/i.test(q)) return 'where';
  return 'other';
}

/** Template answer built only from facts. Used without an API key and as the guard fallback. */
export function ruleAnswer(intent: string, f: Facts) {
  const o = f.order;
  const mins = o.eta_seconds != null ? Math.max(1, Math.round(o.eta_seconds / 60)) : null;
  let s = `Your order is ${STATUS_TEXT[o.status]} (status: ${o.status}).`;
  if (o.status === 'READY' && !o.rider_id) s += ' We are assigning a delivery partner now.';
  if (o.status === 'READY' && o.rider_id) s += ' Your delivery partner is heading to the restaurant.';
  if (mins && o.status !== 'DELIVERED' && o.status !== 'CANCELLED') s += ` Estimated arrival in about ${mins} min.`;
  if (intent === 'late' || f.delay.delayed) {
    s += f.delay.delayed ? ` It is running about ${f.delay.minutes_late} min late. Reason: ${f.delay.detail.toLowerCase()}.` : ' It is currently on schedule.';
  }
  return s;
}

/** Grounding guard: every status code the answer mentions must be one the order really had, and the current one must appear. */
export function groundedOk(answer: string, f: Facts) {
  const had = new Set<string>([f.order.status, ...f.timeline.map((e) => e.event)]);
  const mentioned = STATUSES.filter((s) => new RegExp(`\\b${s}\\b`).test(answer));
  return mentioned.includes(f.order.status) && mentioned.every((s) => had.has(s));
}

const SYSTEM = `You are Tomato's customer support assistant for food delivery orders.
Answer the customer's question about their order using ONLY data returned by the tools. Call get_order first; call get_delay_analysis for anything about lateness or timing, and get_timeline when history helps.
Rules:
- Never guess or invent a status, time, rider detail or reason. If the tools don't say it, say you don't know.
- Mention the current status code exactly once in the form "(status: CODE)", using the code from get_order. Do not write any other status code.
- Convert eta_seconds to whole minutes. For delays, give the reason from get_delay_analysis in plain words.
- Two to four short sentences, friendly, no markdown.`;

const tools: Anthropic.Tool[] = [
  { name: 'get_order', description: 'Current order: status, total, payment status, rider id, live rider location, eta_seconds.', input_schema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'get_delay_analysis', description: 'Whether the order is delayed, minutes late, the classified reason, promised and expected delivery times.', input_schema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'get_timeline', description: 'Chronological order events (PLACED, PAID, ACCEPTED, READY, OFFERED, ASSIGNED, PICKED_UP, ...).', input_schema: { type: 'object', properties: {}, additionalProperties: false } },
];

let client: Anthropic | undefined;

async function askClaude(question: string, f: Facts) {
  client ??= new Anthropic({ timeout: 20_000, maxRetries: 1 });
  const run: Record<string, () => unknown> = { get_order: () => f.order, get_delay_analysis: () => f.delay, get_timeline: () => f.timeline };
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: 'user', content: question }];
  const used: string[] = [];
  for (let turn = 0; turn < 5; turn++) {
    const res = await client.beta.messages.create({
      model: config.anthropicModel,
      max_tokens: 2000,
      system: SYSTEM,
      tools,
      messages,
      output_config: { effort: 'low' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default', // on a policy decline the API retries on a fallback model instead of failing
    });
    if (res.stop_reason === 'refusal') return null;
    messages.push({ role: 'assistant', content: res.content });
    if (res.stop_reason !== 'tool_use') {
      const text = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join(' ').trim();
      return text ? { text, used } : null;
    }
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = res.content.flatMap((b) => {
      if (b.type !== 'tool_use') return [];
      used.push(b.name);
      const fn = run[b.name];
      return [{ type: 'tool_result' as const, tool_use_id: b.id, content: fn ? JSON.stringify(fn()) : 'unknown tool', is_error: !fn }];
    });
    messages.push({ role: 'user', content: results });
  }
  return null;
}

export async function answer(question: string, o: any, log?: { warn: (o: unknown, m: string) => void }) {
  const f = await gather(o);
  const intent = detectIntent(question);
  let source: 'llm' | 'rules' = 'rules';
  let text = ruleAnswer(intent, f);
  let used = ['get_order', 'get_delay_analysis'];
  if (config.aiEnabled) {
    try {
      const r = await askClaude(question, f);
      if (r && groundedOk(r.text, f)) {
        text = r.text;
        used = r.used;
        source = 'llm';
      } else if (r) log?.warn({ answer: r.text }, 'LLM answer failed grounding check; using rules answer');
    } catch (err) {
      log?.warn({ err }, 'LLM unavailable; using rules answer');
    }
  }
  return {
    order_id: o.id, intent, answer: text, source, tools_used: [...new Set(used)],
    facts: { status: f.order.status, eta_seconds: f.order.eta_seconds, payment_status: f.order.payment_status, rider_assigned: !!f.order.rider_id, delay: f.delay },
  };
}

export async function supportRoutes(app: FastifyInstance) {
  app.post('/api/support/ask', {
    onRequest: auth('customer', 'admin'),
    schema: {
      tags: ['support'], security: [{ bearer: [] }],
      summary: 'Ask about an order ("where is my order?", "why is it late?"). Answers only from real order data',
      description: 'Uses Claude with tool calls when ANTHROPIC_API_KEY is set, otherwise a deterministic responder. Either way the answer is checked against the order record: a reply mentioning a status the order never had is discarded. `facts` carries the raw data behind the answer.',
      body: {
        type: 'object', required: ['question'],
        properties: { question: { type: 'string', minLength: 1, maxLength: 1000 }, order_id: { type: 'string', description: "Defaults to the customer's most recent order" } },
      },
      response: { 400: errorSchema, 404: errorSchema },
    },
  }, async (req) => {
    const { question, order_id } = req.body as { question: string; order_id?: string };
    let id = order_id;
    if (!id) {
      if (req.user.role !== 'customer') throw badRequest('order_id is required');
      const { rows } = await pool.query('SELECT id FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1', [req.user.sub]);
      if (!rows[0]) throw notFound('Order');
      id = rows[0].id as string;
    }
    return answer(question, await loadVisibleOrder(id, req.user as Principal), req.log);
  });

  app.get('/api/ops/delays', {
    onRequest: auth('admin'),
    schema: { tags: ['ops'], security: [{ bearer: [] }], summary: 'Classified delay reasons for all active orders, worst first' },
  }, async () => {
    const { rows } = await pool.query(`SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT 2000`);
    const list = await Promise.all(rows.map(async (o) => ({ order_id: o.id, status: o.status, ...(await classifyDelay(o)) })));
    const delayed = list.filter((d) => d.delayed).sort((a, b) => b.minutes_late - a.minutes_late);
    const by_reason: Record<string, number> = {};
    for (const d of delayed) by_reason[d.reason] = (by_reason[d.reason] ?? 0) + 1;
    return { active: list.length, delayed: delayed.length, by_reason, orders: delayed };
  });

  app.get('/api/orders/:id/delay', {
    onRequest: auth(),
    schema: { tags: ['support'], security: [{ bearer: [] }], summary: 'Delay classification for one order' },
  }, async (req) => classifyDelay(await loadVisibleOrder((req.params as any).id, req.user)));

  app.get('/api/ops/health', {
    onRequest: auth('admin'),
    schema: { tags: ['ops'], security: [{ bearer: [] }], summary: 'Dispatch invariants, surge and supply/demand' },
  }, async () => ({ integrity: await integrityReport(), market: await refreshSurge() }));
}
