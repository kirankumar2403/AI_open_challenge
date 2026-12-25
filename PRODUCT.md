# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Backend: TypeScript on Node 24, Fastify, PostgreSQL, Redis, BullMQ (existing).
Verification console: one static HTML file (`public/index.html`, plain HTML/CSS/JS, no build step, no new npm dependencies) served by the backend at `/`. Live map: Leaflet + OpenStreetMap tiles loaded from a CDN (browser needs internet).

## Users

The developer who built Tomato Live and the hiring reviewers evaluating it. They click through the whole order lifecycle during the walkthrough to see, live, that dispatch, tracking, payments and support behave as the brief requires.

## Product Purpose

Tomato Live is the backend for a food delivery city doing about 50,000 orders a day: when food is ready the nearest free rider is offered it within seconds, no order goes to two riders, no rider exceeds capacity, and customers watch the rider move with an updating ETA. The verification console exists to make those guarantees visible and testable by hand. Success: a reviewer can create actors, take one order from placement to delivery, watch it on a map, and see the integrity check stay at zero, without reading code.

## Positioning

Correctness is enforced by the database (row locks, a partial unique index of one live offer per order, capacity reserved at offer time with a CHECK constraint), not by application timing; the console surfaces that evidence (offers, 409s on late accepts, the integrity report) rather than asserting it.

## Operating Context

Run locally or against a deployment with `EVAL_ENABLED=true`. Actors come from `POST /api/eval/actors` (riders, restaurants, customers with JWTs). Payments are simulated by signing webhooks with the test secret `whsec_aiopen_r2_test`. Used live in a walkthrough, often screen-shared.

## Capabilities and Constraints

- Roles: customer, restaurant, rider, admin (JWT). One error shape `{"error":{"code","message","details"}}`.
- Order states: PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED, plus CANCELLED.
- Offers expire after 30s; late accepts return 409 `OFFER_EXPIRED`.
- Live tracking over SSE (`/api/orders/:id/track?token=`), events: snapshot, status, location (with eta_seconds), dispatch, payment.
- Support Q&A: `POST /api/support/ask`; rules-based unless `ANTHROPIC_API_KEY` is set.
- Invariant report: `GET /api/eval/integrity`.
- The console is a test tool: it holds test tokens and the test webhook secret in the browser, which is acceptable only for eval deployments.

## Evidence on Hand

Real API, integration tests and simulator results (see README.md). No real customers, restaurants, menus, brand assets or logo exist; any names in the console are test data and must read as such.

## Product Principles

1. Show evidence, not claims: every guarantee is demonstrated by a live API response.
2. One order, end to end, in a few clicks.
3. Nothing hidden: raw responses and errors are visible next to the friendly view.
