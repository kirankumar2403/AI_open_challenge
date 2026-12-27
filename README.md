# Tomato Live: order dispatch and live tracking backend

A single deployable backend (TypeScript on Node 24, Fastify, PostgreSQL, Redis, BullMQ) for a food
delivery city doing ~50k orders a day: idempotent ordering, a strict order state machine, signed
payment webhooks, Redis GEO rider tracking, queue-driven dispatch that **cannot** double-assign,
live SSE tracking with an updating ETA, and a grounded AI support endpoint.

- OpenAPI / Swagger UI: **`/docs`** (raw spec at `/docs/json`)
- Live tracking: **`GET /api/orders/:id/track`** (Server-Sent Events, documented [below](#live-tracking-sse))
- Health: `/health`
- Operations console: **`/`**: an admin-authenticated page ([public/index.html](public/index.html)) for
  database-backed order operations (see [below](#operations-console))

## Quick start

```bash
docker compose up --build          # API + dispatch worker on :3000, Postgres, Redis
npm run simulate                   # 100 riders, 300 orders, full lifecycle (needs EVAL_ENABLED=true)
```

Local development without the app container:

```bash
docker compose up -d postgres redis
npm ci
EVAL_ENABLED=true npm run dev      # node --watch src/index.ts (Node >= 22.18 runs .ts directly)
npm test                           # integration tests against real Postgres + Redis (db tomato_test, redis db 1)
npm run typecheck
```

Create the test database once: `docker compose exec postgres psql -U postgres -c "CREATE DATABASE tomato_test"`.

### Operations console

Open `http://localhost:3000/` and sign in with the configured admin email and password. The console
loads saved orders and customers, kitchens, and riders from the database; it is a dev tool, not a
product UI. Set `ADMIN_PASSWORD` before starting the server so the admin account is seeded.

The order list is restored automatically on page reload while the browser tab session is active.
Admins can create orders for a selected database customer, manage order status, review rider offers,
and use support. Rider locations are read from actual rider pings; the page does not simulate rider
movement. Select Paid or COD before placing an order. Paid is an admin confirmation that funds were
received; COD is marked paid when delivery is confirmed. Online payments can also be recorded by the
signed payment webhook.
No payment processor SDK is integrated; configure a provider to send the webhook format documented here.

Render deployments disable eval endpoints. To remove existing eval-generated data, run this in the
Render service shell after deploying:

```bash
node scripts/cleanup-eval-data.ts --target=render --confirm-eval-cleanup
```

The cleanup matches only generated `eval-customer-*`, `eval-restaurant-*`, and `eval-rider-*` users
and deletes their related orders, offers, events, and payment-event rows. Other database records are
preserved. It also clears the Redis location and route-tracking keys belonging to those generated
riders and their orders.

1. **Customer:** select a database customer and kitchen, place an order, and resend the same request
   (same Idempotency-Key, same order back).
2. **Payment / kitchen:** confirm payment only after receiving it, or select COD. The kitchen can then
   accept the order and mark it ready to start dispatch.
3. **Rider:** select a database rider, see offers with a 30 s countdown, and accept or decline. Rider
   apps send location pings to update the map, ETA and SSE log.
4. **Support:** ask "where is my order?" against the selected order.

The top bar shows `/api/ops/health` (dispatch invariants and supply/demand) every 5 s. The page keeps
the admin token in the current tab session. The map loads Leaflet and OpenStreetMap tiles from the internet.

### Environment

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | `postgres://postgres:postgres@localhost:5432/tomato` | Postgres (schema auto-applied on boot) |
| `REDIS_URL` | `redis://localhost:6379` | locations, queue, pub/sub, rate limits |
| `JWT_SECRET` | dev value | **set in production** |
| `PAYMENT_WEBHOOK_SECRET` | development fallback only | HMAC secret for the payment webhook; Render generates a secret |
| `EVAL_ENABLED` | `false` | exposes `POST /api/eval/actors` and `GET /api/eval/integrity` |
| `ADMIN_PASSWORD` / `ADMIN_EMAIL` | unset / `admin@tomato.local` | seeds an admin user |
| `ANTHROPIC_API_KEY` | unset | turns on Claude for `/api/support/ask` (rules-based otherwise) |
| `PROCESS_ROLE` | `all` | `api`, `worker` or both in one process |
| `OFFER_TTL_MS` | `30000` | rider accept window |
| `RIDER_OFFLINE_MS` | `60000` | silence before a rider is offline |
| `RATE_LIMIT_PER_MIN` | `1200` | per token (per IP when anonymous) |

## Architecture

See [ARCHITECTURE.md](ARCHITECTURE.md) for component/data-flow diagrams, the relational data model,
consistency boundaries, and design trade-offs.

```
            HTTP (Fastify)                               Redis
 customer ──► Order API ──────────── enqueue ──────► BullMQ "dispatch" queue
 restaurant   Payments webhook                              │
 rider    ──► Location ingest ──► GEOADD / ZADD / HSET      ▼
              Offers / accept      (riders:geo, riders:seen) Dispatch worker  ── GEOSEARCH nearest
 customer ◄── SSE tracking ◄── pub/sub order:<id> ◄──────── │  + sweeper (2s) ── offline / expiry / retries
                    │                                        │  + surge (5s)
                    └──────────────── PostgreSQL ◄───────────┘  orders, offers, riders, events, payments
```

| Module | Responsibility |
|---|---|
| [src/orders.ts](src/orders.ts) | order creation (idempotent), state machine, reads, SSE stream |
| [src/dispatch.ts](src/dispatch.ts) | queue, matching, offer expiry, sweeper, surge |
| [src/riders.ts](src/riders.ts) | location pings, offers, accept / reject |
| [src/locations.ts](src/locations.ts) | Redis location store (GEO, last-seen, live ETA push) |
| [src/payments.ts](src/payments.ts) | signed, exactly-once payment webhook |
| [src/support.ts](src/support.ts) | AI support (Claude tool calls + grounding guard), delay classifier, ops |
| [src/events.ts](src/events.ts) | Redis pub/sub fan-out + durable order timeline |
| [src/geo.ts](src/geo.ts) | haversine, bearing, ETA model |
| [src/auth.ts](src/auth.ts) | JWT, roles, register/login |
| [src/eval.ts](src/eval.ts) | test hooks + invariant report |
| [src/schema.sql](src/schema.sql) | tables, constraints and indexes |

HTTP handlers never dispatch. They write state and enqueue; the worker does all matching. One image
runs both by default; `PROCESS_ROLE=api` and `PROCESS_ROLE=worker` scale them apart, and every
background step is safe to run on several replicas at once.

## API

All errors use one shape:

```json
{ "error": { "code": "ILLEGAL_TRANSITION", "message": "A restaurant cannot move an order from PLACED to READY",
             "details": { "from": "PLACED", "to": "READY", "allowed": ["ACCEPTED", "CANCELLED"] } } }
```

Codes include `VALIDATION_ERROR` (400, with per-field details), `UNAUTHORIZED` (401), `FORBIDDEN` (403),
`NOT_FOUND` (404), `ILLEGAL_TRANSITION`, `PAYMENT_REQUIRED`, `OFFER_EXPIRED`, `WEBHOOK_REPLAYED` (409),
`IDEMPOTENCY_KEY_REUSED` (422), `RATE_LIMITED` (429).

| Method & path | Who | Notes |
|---|---|---|
| `POST /api/auth/register`, `POST /api/auth/login` | anyone | JWT (24h). Admins are seeded from env |
| `POST /api/orders` | customer / admin | `Idempotency-Key` required; admins provide `customer_id` and `payment_method` (`ONLINE`, `COD`, `MANUAL`). `MANUAL` is admin-only; customer orders default to `ONLINE`. 201 new, 200 replay, 422 if key reused with a different body |
| `GET /api/orders` | any | own orders (all for admin), `?status=` |
| `GET /api/orders/:id` | owner / restaurant / rider / admin | includes `id`, `status`, `total`, live `rider.location`, `eta_seconds` |
| `POST /api/orders/:id/status` | per state machine | `{status, reason?}` |
| `GET /api/orders/:id/track` | as above | SSE, see below |
| `GET /api/orders/:id/delay` | as above | delay classification |
| `POST /api/riders/:id/location` | the rider | `{lat, lng}`, 202 |
| `GET /api/riders/:id/offers` | the rider | `{"offers":[{"offer_id","order_id","expires_at","expires_in_ms","distance_m","batched","pickup","dropoff","total"}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` | the rider | 409 `OFFER_EXPIRED` after 30s |
| `POST /api/riders/:id/offers/:offerId/reject` | the rider | passes the order on at once |
| `GET /api/riders/:id` | the rider / admin | capacity, load, online, location |
| `POST /api/payments/webhook` | payment provider | `X-Signature: t=..,v1=..` |
| `POST /api/support/ask` | customer / admin | `{question, order_id?}` |
| `GET /api/ops/delays`, `GET /api/ops/health` | admin | delay reasons; invariants + surge |
| `POST /api/eval/actors`, `GET /api/eval/integrity` | test hook | only with `EVAL_ENABLED=true` |

Riders created by `/api/eval/actors` start online at their seeded location (as if they had just
pinged) and go offline after 60s without a ping.

## Order state machine

```
PLACED ──► ACCEPTED ──► READY ──► PICKED_UP ──► DELIVERED
   │           │          │           │
   └───────────┴──────────┴───────────┴──► CANCELLED
```

| From → To | Allowed for | Extra rule |
|---|---|---|
| PLACED → ACCEPTED | restaurant, admin | payment must be paid or COD selected (`PAYMENT_REQUIRED` otherwise) |
| ACCEPTED → READY | restaurant, admin | triggers dispatch |
| READY → PICKED_UP | assigned rider, admin | a rider must have accepted |
| PICKED_UP → DELIVERED | assigned rider, admin | frees one unit of rider capacity |
| PLACED / ACCEPTED → CANCELLED | customer, restaurant, admin | before the food is cooked |
| READY / PICKED_UP → CANCELLED | admin only | ops intervention once food exists |

Every transition runs in one transaction under `SELECT ... FOR UPDATE` on the order, so two
concurrent requests can't both succeed. A move that the role may make from another state returns 409
`ILLEGAL_TRANSITION`. A move the role may never make returns 403. Other people's orders return 404,
so order ids can't be probed. Cancelling releases any pending or accepted offer and the rider capacity
it held.

## Dispatch

### How double assignment is prevented

The worker reads candidates outside any transaction (Redis `GEOSEARCH`, then rider loads), then
commits one offer inside a short transaction. Correctness comes from four database guards, so it
does not depend on the queue delivering exactly once or on a single worker:

1. **Order row lock.** All dispatch, accept, expire and cancel work starts with `SELECT ... FOR UPDATE`
   on the order, so work on one order is serialised.
2. **One live offer per order.** `CREATE UNIQUE INDEX one_live_offer_per_order ON offers(order_id) WHERE status IN ('PENDING','ACCEPTED')`.
   Postgres itself refuses a second pending or accepted offer for the same order.
3. **Capacity is reserved when the offer is made, not on accept.** `UPDATE riders SET load = load + 1 WHERE id = $1 AND load < capacity`,
   backed by `CHECK (load <= capacity)`. A rider with capacity 2 can never hold more than 2 offers
   plus orders, so an accept can never overflow them, even if they accept many offers in parallel.
4. **Assignment is conditional.** `UPDATE orders SET rider_id = $r WHERE id = $o AND rider_id IS NULL AND status = 'READY'`.

All transactions lock in the same order (orders, then offers, then riders), so they cannot deadlock.
`GET /api/eval/integrity` checks the invariants (multiple accepted offers per order, rider/order
mismatch, riders over capacity, load drift) and must return all zeros.

### What happens when a rider accepts after the timeout

An offer has `expires_at = now() + 30s` from the **database clock**. Accept is
`UPDATE offers SET status='ACCEPTED' WHERE id=$1 AND status='PENDING' AND expires_at > now()`. So:

- If the expiry job already ran, the offer is `EXPIRED`. The rider gets 409 `OFFER_EXPIRED` and the
  order has already been offered to the next rider.
- If the rider is late but the expiry job hasn't run yet (queue lag), the accept still fails on
  `expires_at > now()`. The same transaction expires the offer, frees the reserved capacity and
  re-dispatches. The rider gets 409 `OFFER_EXPIRED`.
- Repeating an accept that already succeeded returns 200 with the same order (idempotent).

Expiry is driven three ways: a delayed BullMQ job per offer (30s), a 2-second sweeper that catches
anything the queue lost, and the accept path itself. The next rider excludes anyone who let this
order lapse or declined it in the last 3 minutes. The search radius grows by 1.5 km per failed
attempt, from 3 km up to 12 km.

### Matching and bonus features

- **Nearest available rider:** Redis `GEOSEARCH ... BYRADIUS ... ASC`, filtered to riders seen in
  the last 60s with free capacity.
- **Batching (bonus):** if a rider already carries an unpicked order from a kitchen within 400 m
  whose drop is within 2.5 km, or within 35° of the same heading, they get a distance bonus, so a
  second order on the same route goes to the same rider (`batched: true` on the offer and order).
  Riders who are busy on an unrelated route get a penalty instead.
- **Surge-aware assignment (bonus):** every 5s, surge = unassigned demand ÷ free rider slots
  (1.0 to 2.5). Under surge the starting radius widens, batching is preferred more strongly, and the
  delivery fee scales (`surge_multiplier` is saved on each order).
- **Rate limiting (bonus):** Redis-backed, per token (per IP for anonymous calls), same error format.

## Rider locations: how writes scale

A ping is **one pipelined Redis round trip and no Postgres write**:
`GEOADD riders:geo`, `ZADD riders:seen <ms>`, `HSET rider:loc:<id>` (lat, lng, ts, EWMA speed), and
`SMEMBERS rider:orders:<id>` to find whom to push the update to. Each command is O(log N).
50k orders a day needs a few thousand active riders; at one ping per 5s that is under 1k writes/s,
well inside one Redis node (around 100k ops/s). Past that:

- shard by city or zone (`riders:geo:<city>`), since a rider and the orders they match share a zone;
- API replicas are stateless, so ingestion scales out behind a load balancer;
- for a location history (disputes, analytics), add `XADD` to a capped Redis Stream and drain it
  into Postgres or object storage in batches; that keeps history off the hot path.

**Offline detection:** `riders:seen` is a sorted set by last ping time. The sweeper runs
`ZRANGEBYSCORE riders:seen -inf now-60s` and removes those riders from the geo index. Any pending
offers they hold are withdrawn and re-dispatched immediately. Dispatch also double-checks last-seen,
so a rider between sweeps is never picked.

## Live tracking (SSE)

```
GET /api/orders/{id}/track
Authorization: Bearer <token>          (or ?token=<jwt>, since EventSource cannot set headers)
Accept: text/event-stream
```

| event | when | data |
|---|---|---|
| `snapshot` | first, always | the full order view (same as `GET /api/orders/:id`) including `eta_seconds` |
| `status` | every transition and on assignment | `{status, eta_seconds, rider:{id, location, online}}` |
| `location` | every ping from the rider carrying this order | `{rider_id, lat, lng, speed_mps, status, eta_seconds}` |
| `dispatch` | while finding a rider | `{state: "SEARCHING" \| "OFFERED", ...}` |
| `payment` | payment applied | `{payment_status: "PAID"}` |

A `: hb` comment every 15s keeps proxies from closing the connection. The stream ends after
`DELIVERED` or `CANCELLED`. Events travel over Redis pub/sub, so any replica can serve any
subscriber. Live events are held until the snapshot is sent, so the snapshot always comes first and
nothing is lost in between.

```js
const es = new EventSource(`/api/orders/${id}/track?token=${jwt}`);
es.addEventListener('location', (e) => { const { lat, lng, eta_seconds } = JSON.parse(e.data); /* move pin */ });
```

**ETA model** ([src/geo.ts](src/geo.ts)): straight-line distance × 1.35 road factor, at the rider's
observed speed (an EWMA of pings, clamped to 4–11 m/s, default 6.5 m/s or about 23 km/h), plus
hand-off time. Before pickup it is rider→kitchen + kitchen→customer. After pickup it is
rider→customer. Before a rider is assigned it uses the remaining prep time (15 min) plus dispatch
time plus the ride. It is recomputed on every ping, so it falls as the rider approaches.

## Payments

`POST /api/payments/webhook` with `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`:

- The HMAC is computed over the **raw bytes** (a custom JSON parser keeps them) and compared in
  constant time. Several `v1=` values are accepted, to allow key rotation.
- **Forged:** wrong secret, tampered body or malformed header → 401 `INVALID_SIGNATURE`.
- **Replayed:** a timestamp more than 5 minutes off → 401 `STALE_SIGNATURE`. An event id seen before
  → 409 `WEBHOOK_REPLAYED`, and it is never applied twice. The event id is the primary key of
  `payment_events`, inserted in the same transaction that marks the order paid.
- `payment.succeeded` marks the order paid only if `amount >= total`. Restaurants can't accept an
  unpaid online order. A COD order rejects online payment webhooks with `wrong_payment_method`.
  Outcomes are stored per event: `applied`, `already_paid`, `amount_mismatch`,
  `unknown_order`, `order_cancelled_refund_due`, `wrong_payment_method`, `ignored`.
- Payment is selected when an order is created. The admin payment box can confirm money already
  received (`MANUAL`) or select `COD`; COD stays due while the order is in progress and is marked
  paid when delivery is confirmed. Customers cannot set `MANUAL`.

## AI support

`POST /api/support/ask {"question": "where is my order?", "order_id"?}`

- With `ANTHROPIC_API_KEY` set, Claude (`claude-opus-5-5`, low effort, server-side refusal fallback)
  answers using three tools: `get_order`, `get_delay_analysis` and `get_timeline`. The tools are
  **bound to the one order the caller is allowed to see** and take no arguments, so the model can't
  be talked into reading another customer's order.
- **Grounding guard:** the reply must name the current status code and may name only statuses
  the order actually had (from its event timeline). Otherwise it is discarded and a template answer
  built from the same facts is returned. The same template is used when no key is configured or the
  API is unreachable, so the endpoint works and never invents a status.
- The response includes `facts` (status, ETA, payment, the delay classification) and `source`
  (`llm` or `rules`), so callers can audit every answer.

**Delay classification for ops** (`GET /api/ops/delays`, admin): deterministic rules over the real
timeline, with the expected time compared to the time promised at checkout:
`PAYMENT_PENDING`, `RESTAURANT_NOT_ACCEPTING`, `KITCHEN_DELAY`, `NO_RIDER_AVAILABLE`,
`RIDERS_DECLINING`, `RIDER_OFFLINE`, `RIDER_SLOW_TO_RESTAURANT`, `SLOW_IN_TRANSIT`. Each comes with a
plain-language `detail` and `minutes_late`, plus counts by reason. The support bot uses the same
classifier, so ops and customers always hear the same reason.

## Tests and simulation

`npm test`: 21 integration tests against real Postgres and Redis ([test/](test)), including:

- 50 parallel dispatch runs for one order → exactly one live offer
- one rider with capacity 2 and 8 orders ready at once → exactly 2 reserved, the rest wait
- the same offer accepted 20 times in parallel → one assignment, load 1
- 30 riders × 90 orders, every rider greedily accepting in parallel → zero double assignment,
  zero overload, zero load drift
- a late accept → 409 `OFFER_EXPIRED`, and the order moves to the next rider
- reject, offline sweep, state machine, 20 concurrent idempotent creates, forged, stale and
  replayed webhooks, underpayment, SSE ordering and a falling ETA, grounding guard, delay classifier

`npm run simulate` ([scripts/simulate.ts](scripts/simulate.ts)): 100 moving riders pinging every 5s
and 300 orders over 2 minutes, through payment → accept → ready → offer → accept → pickup →
delivery. About 10% of offers are deliberately left to time out, and half of those are accepted
after the window to show the 409. Every 10th order is retried with the same Idempotency-Key, orders
are watched over SSE, and the run ends with an invariant check.

Last local run (one process, laptop, Postgres and Redis in Docker):

| | |
|---|---|
| orders created / paid / delivered | 300 / 300 / 300 |
| idempotent retries replayed (no duplicates) | 30 / 30 |
| HTTP requests | 36,950. The only errors were the 19 deliberate late accepts (409 `OFFER_EXPIRED`) |
| offers left to time out / late accepts rejected | 39 / 19 |
| orders batched onto a rider already on that route | 53 |
| READY → rider accepted | p50 0.6 s. p95 31 s, because about 10% of offers are deliberately left to lapse for 30 s |
| double assignment (client-observed and DB invariants) | **0** |
| riders over capacity, load drift | **0**, **0** |

## Deployment

- **Docker:** `docker build -t tomato-live .`. The image runs the TypeScript source directly on
  Node 24 (no build step) and has a healthcheck.
- **Render:** [render.yaml](render.yaml) provisions the web service, Postgres and Key Value (Redis,
  `noeviction` for BullMQ). Set `ADMIN_PASSWORD` and, optionally, `ANTHROPIC_API_KEY`.
  Eval endpoints are disabled and the payment webhook secret is generated for the deployment.
- Any host with Postgres 13+ and Redis 6.2+ works (Railway, Fly.io, ECS). The schema is applied on
  boot under an advisory lock, so several replicas can start at once.

## Known limits

- Item prices come from the client. A production system would price from a server-side menu.
- ETA uses straight-line distance × road factor rather than a routing engine (OSRM/Valhalla).
- Riders receive offers by polling `GET /offers` (as the test contract specifies). A rider push
  channel would reuse the same pub/sub hub.
- Refunds for paid orders that get cancelled are recorded (`order_cancelled_refund_due`) but not executed.
