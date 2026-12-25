export type Point = { lat: number; lng: number };

export function haversineM(a: Point, b: Point): number {
  const R = 6371000;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function bearingDeg(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const y = Math.sin((b.lng - a.lng) * rad) * Math.cos(b.lat * rad);
  const x = Math.cos(a.lat * rad) * Math.sin(b.lat * rad) - Math.sin(a.lat * rad) * Math.cos(b.lat * rad) * Math.cos((b.lng - a.lng) * rad);
  return (Math.atan2(y, x) / rad + 360) % 360;
}

// shortcut: straight-line distance x road factor at the rider's observed speed; swap in a routing
// engine (OSRM/Valhalla) when per-street accuracy matters more than zero external dependencies.
const ROAD_FACTOR = 1.35;
const DEFAULT_SPEED_MPS = 6.5; // ~23 km/h, typical city two-wheeler average
const PREP_S = 15 * 60;
const HANDOFF_S = 60;
const DISPATCH_S = 90;

const legS = (a: Point, b: Point, speed: number) => (haversineM(a, b) * ROAD_FACTOR) / speed;

export type EtaInput = {
  status: string;
  pickup: Point;
  dropoff: Point;
  accepted_at?: Date | string | null;
  rider_id?: string | null;
};

/** Seconds until the food reaches the customer, given what we know right now. null once finished. */
export function etaSeconds(o: EtaInput, rider?: (Point & { speed?: number }) | null, now = Date.now()): number | null {
  const speed = Math.min(11, Math.max(4, rider?.speed || DEFAULT_SPEED_MPS));
  const toCustomer = legS(o.pickup, o.dropoff, DEFAULT_SPEED_MPS) + HANDOFF_S;
  switch (o.status) {
    case 'PLACED':
      return Math.round(120 + PREP_S + DISPATCH_S + toCustomer);
    case 'ACCEPTED': {
      const cooked = o.accepted_at ? (now - new Date(o.accepted_at).getTime()) / 1000 : 0;
      return Math.round(Math.max(120, PREP_S - cooked) + DISPATCH_S + toCustomer);
    }
    case 'READY':
      if (!o.rider_id || !rider) return Math.round(DISPATCH_S + 1500 / DEFAULT_SPEED_MPS + toCustomer);
      return Math.round(legS(rider, o.pickup, speed) + HANDOFF_S + legS(o.pickup, o.dropoff, speed) + HANDOFF_S);
    case 'PICKED_UP':
      return Math.round((rider ? legS(rider, o.dropoff, speed) : toCustomer) + HANDOFF_S);
    default:
      return null;
  }
}
