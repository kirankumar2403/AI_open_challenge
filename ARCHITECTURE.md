# Architecture

Tomato Live is a TypeScript/Fastify API with PostgreSQL as the durable source of truth and Redis
for queues, live rider state, rate limiting, and realtime fan-out. The Render blueprint deploys one
web service, PostgreSQL, and a Redis-compatible Key Value service. The web service runs the API and
dispatch worker together by default; `PROCESS_ROLE=api` and `PROCESS_ROLE=worker` allow them to be
scaled separately.

## Component and data flow

```mermaid
flowchart LR
    Browser["Operations console / API clients"]
    API["Fastify API<br/>JWT + role checks"]
    PG[("PostgreSQL<br/>durable state")]
    Redis[("Redis<br/>ephemeral state + queue")]
    Queue["BullMQ dispatch queue"]
    Worker["Dispatch worker<br/>matching + expiry + sweep"]
    Rider["Rider app"]
    Provider["Payment provider"]

    Browser -->|"orders, status, actors"| API
    API -->|"transactions, reads"| PG
    API -->|"enqueue dispatch"| Queue
    Redis <-->|"BullMQ jobs"| Queue
    Queue --> Worker
    Worker -->|"offers, assignment, events"| PG
    Worker <-->|"GEO search, surge"| Redis
    Rider -->|"location pings"| API
    API -->|"location / last-seen"| Redis
    Rider -->|"accept / reject offers"| API
    Provider -->|"signed webhook"| API
    API -->|"payment events + paid_at"| PG
    API <-->|"per-order pub/sub"| Redis
    API -->|"SSE tracking"| Browser
```

### Order lifecycle

```mermaid
sequenceDiagram
    actor Admin
    participant API as Fastify API
    participant DB as PostgreSQL
    participant Q as BullMQ / Redis
    participant W as Dispatch worker
    participant Rider

    Admin->>API: POST /api/orders (customer, kitchen, items, payment method, idempotency key)
    API->>DB: Validate actors and insert order with timeline events in one transaction
    DB-->>API: Persisted order
    API-->>Admin: 201 + order/payment state
    Admin->>API: ACCEPTED, then READY
    API->>DB: Lock order and validate state transition
    API->>Q: Enqueue dispatch after READY
    Q->>W: Dispatch job (may be retried)
    W->>Redis: Search nearby online riders
    W->>DB: Lock order, reserve rider capacity, and insert offer
    Rider->>API: Accept offer
    API->>DB: Lock order and offer, then assign rider once
    Rider->>API: Location pings and delivery status
    API->>Redis: Update live location and publish tracking events
    API->>DB: Persist status and timeline, including COD collection on delivery
```

The console reads actors and paginated orders from the API after admin sign-in. Admin-created orders
must include an explicit payment method. `MANUAL` means an admin confirms that funds were already
received; `COD` remains due while the order is in progress and is marked paid when delivery is
confirmed. `ONLINE` orders are paid through the signed webhook.

## Data model

```mermaid
erDiagram
    USERS ||--o| RIDERS : "rider profile"
    USERS ||--o{ ORDERS : "customer_id"
    USERS ||--o{ ORDERS : "restaurant_id"
    RIDERS o|--o{ ORDERS : "assigned rider"
    ORDERS ||--o{ OFFERS : "dispatch attempts"
    RIDERS ||--o{ OFFERS : "candidate"
    ORDERS ||--o{ ORDER_EVENTS : "timeline"
    ORDERS o|--o{ PAYMENT_EVENTS : "webhook reference"

    USERS {
        uuid id PK
        text role
        text name
        text email UK
        text password_hash
        float8 lat
        float8 lng
    }
    RIDERS {
        uuid id PK,FK
        int capacity
        int load
    }
    ORDERS {
        uuid id PK
        uuid customer_id FK
        uuid restaurant_id FK
        uuid rider_id FK
        text status
        jsonb items
        numeric subtotal
        numeric delivery_fee
        numeric total
        text payment_method
        timestamptz paid_at
        text idempotency_key
    }
    OFFERS {
        uuid id PK
        uuid order_id FK
        uuid rider_id FK
        text status
        timestamptz expires_at
    }
    ORDER_EVENTS {
        bigint id PK
        uuid order_id FK
        text type
        jsonb data
        timestamptz at
    }
    PAYMENT_EVENTS {
        text id PK
        uuid order_id
        text type
        numeric amount
        text outcome
        timestamptz received_at
    }
```

- `users` is shared by customers, restaurants/kitchens, riders, and admins. A rider has one
  `riders` row; its `load` is reserved capacity for pending offers and active deliveries.
- An order references its customer and kitchen in `users`; its assigned rider is optional until
  dispatch succeeds. `(customer_id, idempotency_key)` is unique.
- `offers` records dispatch attempts and outcomes. A partial unique index allows at most one
  pending or accepted offer per order.
- `order_events` is the durable order timeline. `payment_events` deduplicates provider event IDs;
  its `order_id` is nullable and intentionally has no foreign key.
- Payment methods are `ONLINE`, `MANUAL`, and `COD`. `paid_at` is the persisted settlement marker;
  the API derives `PENDING`, `COD_DUE`, or `PAID` from the method and timestamp.
- Rider locations and order-to-rider tracking metadata are Redis data, not relational rows.

The schema is applied on startup under a PostgreSQL advisory lock. Existing databases receive
idempotent schema changes from [`src/schema.sql`](src/schema.sql).

## State ownership and consistency

| Concern | Owner | Consistency approach |
|---|---|---|
| Orders, payment state, offers, rider capacity, timeline | PostgreSQL | Transactions, row locks, foreign keys, checks, and unique indexes |
| Dispatch work and delayed offer expiry | BullMQ on Redis | Jobs may retry; handlers re-check PostgreSQL state and are safe to repeat |
| Rider coordinates and last-seen time | Redis GEO/ZSET/HASH | Updated by pings; offline riders are filtered by last-seen timestamp |
| Rider-to-order tracking keys | Redis sets/strings | Updated on assignment and removed on completion; location metadata expires |
| Live order events | Redis Pub/Sub | Low-latency SSE fan-out; reconnecting clients get a fresh DB-backed snapshot |
| Durable order history | PostgreSQL `order_events` | Written in the same transaction as state changes |

Dispatch correctness does not rely on exactly-once queue delivery. The worker serializes work on an
order row, reserves capacity conditionally, and relies on database constraints to prevent duplicate
offers, double assignments, and rider overload. The periodic sweeper recovers ready orders and
expired offers if a queued job is delayed or lost.

## Trade-offs and limits

- **PostgreSQL for decisions; Redis for speed.** Keeping assignment, capacity, and payment decisions
  in PostgreSQL costs transactional writes, but makes the database—not queue timing—the authority.
  Redis's last-known rider locations are refreshed by new pings; a Redis flush loses those locations
  until riders ping again.
- **At-least-once jobs instead of distributed transactions.** Queue operations and SQL commits are
  not atomic together. The worker rechecks durable state and the sweeper repairs missed scheduling
  work; this favors recovery and invariant enforcement over a cross-system transaction.
- **Pub/Sub instead of a replayable stream.** Redis Pub/Sub gives immediate SSE updates but does not
  retain messages. Clients reconnect using a new order snapshot; use `order_events` for history.
- **Approximate geographic ETA.** Distance uses straight-line geometry, a road multiplier, and rider
  ping speed rather than a routing service. It is lightweight but not a turn-by-turn estimate.
- **No menu/catalog or payment SDK.** Item names and prices currently come from the order request.
  Online payment requires an external provider to send the documented signed webhook. `MANUAL`
  requires an admin to confirm received funds; COD is collected at delivery.
- **One deployable process by default.** Running API and worker together simplifies deployment.
  `PROCESS_ROLE` separates them when independent scaling or isolation is needed.
- **Optional AI support.** The support endpoint uses bounded order-specific tools and a grounding
  check when an Anthropic key is configured; otherwise it returns deterministic rule-based answers.
