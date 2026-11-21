/**
 * AeroSentinel Swarm Traffic Engine
 *
 * Simulates thousands of delivery drones flying between the 4 Delhi NCR hubs in two modes:
 *  - NAIVE: every drone flies the straight line between hubs at one altitude, no coordination.
 *  - SWARM: a central planner gives each drone a lane, an altitude layer and a departure slot,
 *           and every drone applies local swarm rules in flight (spacing, separation, shared
 *           hazard intelligence).
 *
 * Coordinates are local metres (x = east, y = north) around a Delhi reference point.
 * All per-drone state lives in typed arrays so 10,000+ agents run in real time.
 */

export type Mode = 'naive' | 'swarm';
export type HazardKind = 'RED' | 'OBSTACLE' | 'BIRD' | 'FLOCK';

const LAT0 = 28.6;
const LNG0 = 77.15;
const KX = Math.cos((LAT0 * Math.PI) / 180) * 111320;
const KY = 110540;

export const toXY = (lat: number, lng: number): [number, number] => [(lng - LNG0) * KX, (lat - LAT0) * KY];
export const toLatLng = (x: number, y: number): [number, number] => [y / KY + LAT0, x / KX + LNG0];

// ---------------------------------------------------------------- parameters
export const SEP_H = 50; // m horizontal separation minimum
export const SEP_V = 15; // m vertical separation minimum
const SPACING = 120; // m desired in-lane gap (swarm)
const TERMINAL = 500; // m around hubs managed by vertiport (not counted)
export const LANE_OFFSETS = [120, 220, 320, 420, 520]; // m to the right of the corridor centreline
// Altitude levels 15 m apart; eastbound and westbound traffic never share a level
export const LEVELS = [
  [45, 75, 105, 135], // eastbound
  [60, 90, 120, 150], // westbound
];
const NAIVE_ALT = 100;
const DETECT_RANGE = 900; // m a drone can spot a bird flock
const CELL = 120; // spatial hash cell size (m); 3x3 neighbourhood always covers >= 120 m

export interface HubDef {
  code: string;
  name: string;
  short: string;
  lat: number;
  lng: number;
}

export interface HazardDef {
  name: string;
  kind: HazardKind;
  lat: number;
  lng: number;
  r: number;
}

export const DEFAULT_HUBS: HubDef[] = [
  { code: 'DEPOT-CP-01', name: 'Connaught Place Central Hub', short: 'CP', lat: 28.6328, lng: 77.2197 },
  { code: 'DEPOT-DWK-02', name: 'Dwarka Sector 12 Depot', short: 'DWK', lat: 28.5921, lng: 77.046 },
  { code: 'DEPOT-GGN-03', name: 'Gurugram Cyber Hub Depot', short: 'GGN', lat: 28.495, lng: 77.0895 },
  { code: 'DEPOT-NDA-04', name: 'Noida Sector 62 Tech Depot', short: 'NDA', lat: 28.628, lng: 77.3649 },
];

export const DEFAULT_HAZARDS: HazardDef[] = [
  { name: 'IGI Airport Core Buffer', kind: 'RED', lat: 28.5562, lng: 77.1, r: 4200 },
  { name: 'Central Vista VIP Zone', kind: 'RED', lat: 28.6143, lng: 77.2005, r: 750 },
  { name: 'Pitampura TV Tower', kind: 'OBSTACLE', lat: 28.6998, lng: 77.1438, r: 350 },
  { name: 'Signature Bridge Pylon', kind: 'OBSTACLE', lat: 28.718, lng: 77.2285, r: 300 },
  { name: 'Noida-Dadri HV Grid', kind: 'OBSTACLE', lat: 28.615, lng: 77.34, r: 450 },
  { name: 'Okhla Bird Sanctuary', kind: 'BIRD', lat: 28.535, lng: 77.305, r: 1400 },
  { name: 'Yamuna Bio-Corridor', kind: 'BIRD', lat: 28.665, lng: 77.24, r: 900 },
  { name: 'Najafgarh Eco Crossing', kind: 'BIRD', lat: 28.515, lng: 76.995, r: 1100 },
];

export interface Hub extends HubDef {
  x: number;
  y: number;
}

export interface Hazard {
  id: number;
  name: string;
  kind: HazardKind;
  x: number;
  y: number;
  r: number;
  vx: number;
  vy: number;
  known: boolean;
  detectedAt: number;
  detector: number;
}

export interface Track {
  route: number;
  from: number;
  to: number;
  pts: Float64Array; // x0,y0,x1,y1,...
  cum: Float64Array; // cumulative length at each vertex
  len: number;
  alt: number;
  lane: number;
  group: number; // 0 eastbound, 1 westbound
  layer: number; // 0..2
  lastDep: number;
  colorIdx: number;
}

export interface SimEvent {
  t: number;
  kind: 'DETECT' | 'REDZONE' | 'INFO' | 'FLOCK';
  text: string;
}

export interface Pulse {
  x: number;
  y: number;
  born: number; // wall-clock ms
}

export interface SimStats {
  mode: Mode;
  total: number;
  airborne: number;
  queued: number;
  conflictsNow: number;
  conflictDrones: number;
  conflictEvents: number;
  conflictsPerMin: number;
  incursions: number;
  redIncursions: number;
  deliveries: number;
  deliveriesPerHour: number;
  rerouting: number;
  holding: number;
  simTime: number;
  separationPct: number;
  stepMs: number;
}

// Small seeded RNG so stress tests are repeatable
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function distPointSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy || 1;
  let t = ((px - ax) * dx + (py - ay) * dy) / l2;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return { d: Math.hypot(px - cx, py - cy), cx, cy };
}

/**
 * Plan a corridor from A to B that keeps `margin` metres clear of every hazard.
 * A* on a 200 m grid, then string-pulled to a few straight legs. Hazards that contain A or B are ignored
 * (the hub has to be able to take off). The grid search matters when zones sit close together, like
 * Central Vista and Safdarjung: there is no safe gap between them, and bending around one zone at a time
 * pushes the corridor into the other. Falls back to the simple bend-around planner if A* finds nothing.
 */
function planPath(ax: number, ay: number, bx: number, by: number, hazards: Hazard[], margin: number): number[] {
  const hz = hazards.filter(
    (h) => Math.hypot(ax - h.x, ay - h.y) >= h.r + margin && Math.hypot(bx - h.x, by - h.y) >= h.r + margin,
  );
  const clear = (x1: number, y1: number, x2: number, y2: number) =>
    hz.every((h) => distPointSeg(h.x, h.y, x1, y1, x2, y2).d >= h.r + margin);
  if (clear(ax, ay, bx, by)) return [ax, ay, bx, by];

  const C = 200;
  let x0 = Math.min(ax, bx), x1 = Math.max(ax, bx), y0 = Math.min(ay, by), y1 = Math.max(ay, by);
  for (const h of hz) {
    const e = h.r + margin;
    x0 = Math.min(x0, h.x - e); x1 = Math.max(x1, h.x + e);
    y0 = Math.min(y0, h.y - e); y1 = Math.max(y1, h.y + e);
  }
  x0 -= 3000; y0 -= 3000; x1 += 3000; y1 += 3000;
  const W = Math.ceil((x1 - x0) / C) + 1, H = Math.ceil((y1 - y0) / C) + 1;
  const blocked = new Uint8Array(W * H);
  for (const h of hz) {
    const e = h.r + margin + C * 0.75;
    const i0 = Math.max(0, Math.floor((h.x - e - x0) / C)), i1 = Math.min(W - 1, Math.ceil((h.x + e - x0) / C));
    const j0 = Math.max(0, Math.floor((h.y - e - y0) / C)), j1 = Math.min(H - 1, Math.ceil((h.y + e - y0) / C));
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        if (Math.hypot(x0 + i * C - h.x, y0 + j * C - h.y) < e) blocked[j * W + i] = 1;
      }
    }
  }
  const cell = (x: number, y: number) => Math.round((y - y0) / C) * W + Math.round((x - x0) / C);
  const start = cell(ax, ay), goal = cell(bx, by);
  blocked[start] = 0;
  blocked[goal] = 0;
  const gx = goal % W, gy = Math.floor(goal / W);
  const g = new Float64Array(W * H).fill(Infinity);
  const prev = new Int32Array(W * H).fill(-1);
  const done = new Uint8Array(W * H);
  // binary heap of [f, idx]
  const heap: number[] = [];
  const push = (f: number, k: number) => {
    heap.push(f, k);
    let c = heap.length / 2 - 1;
    while (c > 0) {
      const p = (c - 1) >> 1;
      if (heap[p * 2] <= heap[c * 2]) break;
      [heap[p * 2], heap[c * 2]] = [heap[c * 2], heap[p * 2]];
      [heap[p * 2 + 1], heap[c * 2 + 1]] = [heap[c * 2 + 1], heap[p * 2 + 1]];
      c = p;
    }
  };
  const pop = () => {
    const k = heap[1];
    const lastK = heap.pop()!;
    const lastF = heap.pop()!;
    if (heap.length) {
      heap[0] = lastF;
      heap[1] = lastK;
      let c = 0;
      const n = heap.length / 2;
      for (;;) {
        const l = c * 2 + 1, r = l + 1;
        let m = c;
        if (l < n && heap[l * 2] < heap[m * 2]) m = l;
        if (r < n && heap[r * 2] < heap[m * 2]) m = r;
        if (m === c) break;
        [heap[m * 2], heap[c * 2]] = [heap[c * 2], heap[m * 2]];
        [heap[m * 2 + 1], heap[c * 2 + 1]] = [heap[c * 2 + 1], heap[m * 2 + 1]];
        c = m;
      }
    }
    return k;
  };
  const hcost = (k: number) => {
    const dx = Math.abs((k % W) - gx), dy = Math.abs(Math.floor(k / W) - gy);
    return Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
  };
  g[start] = 0;
  push(hcost(start), start);
  while (heap.length) {
    const k = pop();
    if (done[k]) continue;
    done[k] = 1;
    if (k === goal) break;
    const ci = k % W, cj = Math.floor(k / W);
    for (let dj = -1; dj <= 1; dj++) {
      for (let di = -1; di <= 1; di++) {
        if (!di && !dj) continue;
        const ni = ci + di, nj = cj + dj;
        if (ni < 0 || nj < 0 || ni >= W || nj >= H) continue;
        const nk = nj * W + ni;
        if (blocked[nk] || done[nk]) continue;
        if (di && dj && (blocked[cj * W + ni] || blocked[nj * W + ci])) continue; // no corner cutting
        const ng = g[k] + (di && dj ? Math.SQRT2 : 1);
        if (ng < g[nk]) {
          g[nk] = ng;
          prev[nk] = k;
          push(ng + hcost(nk), nk);
        }
      }
    }
  }
  if (prev[goal] < 0) return bendPath(ax, ay, bx, by, hazards, margin);

  const raw: number[] = [];
  for (let k = goal; k >= 0; k = prev[k]) raw.unshift(x0 + (k % W) * C, y0 + Math.floor(k / W) * C);
  raw[0] = ax; raw[1] = ay;
  raw[raw.length - 2] = bx; raw[raw.length - 1] = by;
  // String-pull: from each kept point, jump to the farthest later point still in clear line of sight
  const out = [ax, ay];
  let i = 0;
  const n = raw.length / 2;
  while (i < n - 1) {
    let j = n - 1;
    while (j > i + 1 && !clear(raw[i * 2], raw[i * 2 + 1], raw[j * 2], raw[j * 2 + 1])) j--;
    out.push(raw[j * 2], raw[j * 2 + 1]);
    i = j;
  }
  return out;
}

/** Simple planner: bend the straight line around one hazard at a time (fallback). */
function bendPath(ax: number, ay: number, bx: number, by: number, hazards: Hazard[], margin: number): number[] {
  const pts = [ax, ay, bx, by];
  for (let iter = 0; iter < 12; iter++) {
    let changed = false;
    for (let i = 0; i < pts.length / 2 - 1 && !changed; i++) {
      const x1 = pts[i * 2], y1 = pts[i * 2 + 1], x2 = pts[i * 2 + 2], y2 = pts[i * 2 + 3];
      for (const h of hazards) {
        const clear = h.r + margin;
        if (Math.hypot(ax - h.x, ay - h.y) < clear || Math.hypot(bx - h.x, by - h.y) < clear) continue;
        const { d, cx, cy } = distPointSeg(h.x, h.y, x1, y1, x2, y2);
        if (d < clear) {
          let ux = cx - h.x, uy = cy - h.y;
          let ul = Math.hypot(ux, uy);
          if (ul < 1) {
            ux = -(y2 - y1);
            uy = x2 - x1;
            ul = Math.hypot(ux, uy) || 1;
          }
          const push = clear + 250;
          pts.splice(i * 2 + 2, 0, h.x + (ux / ul) * push, h.y + (uy / ul) * push);
          changed = true;
          break;
        }
      }
    }
    if (!changed) break;
  }
  return pts;
}

/** Offset a polyline to its right by `off` metres (positive = right of travel direction). */
function offsetPath(pts: number[], off: number): number[] {
  const n = pts.length / 2;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    let nx = 0, ny = 0;
    if (i > 0) {
      const dx = pts[i * 2] - pts[i * 2 - 2], dy = pts[i * 2 + 1] - pts[i * 2 - 1];
      const l = Math.hypot(dx, dy) || 1;
      nx += dy / l;
      ny += -dx / l;
    }
    if (i < n - 1) {
      const dx = pts[i * 2 + 2] - pts[i * 2], dy = pts[i * 2 + 3] - pts[i * 2 + 1];
      const l = Math.hypot(dx, dy) || 1;
      nx += dy / l;
      ny += -dx / l;
    }
    const nl = Math.hypot(nx, ny) || 1;
    out.push(pts[i * 2] + (nx / nl) * off, pts[i * 2 + 1] + (ny / nl) * off);
  }
  return out;
}

function makeTrack(pts: number[], route: number, from: number, to: number, alt: number, lane: number, group: number, layer: number): Track {
  const n = pts.length / 2;
  const cum = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    cum[i] = cum[i - 1] + Math.hypot(pts[i * 2] - pts[i * 2 - 2], pts[i * 2 + 1] - pts[i * 2 - 1]);
  }
  return {
    route, from, to,
    pts: Float64Array.from(pts),
    cum,
    len: cum[n - 1],
    alt, lane, group, layer,
    lastDep: -1e9,
    colorIdx: group * 3 + layer,
  };
}

export class SwarmEngine {
  mode: Mode;
  N: number;
  hubs: Hub[];
  hazards: Hazard[];
  tracks: Track[] = [];
  routeTracks: number[][] = []; // route index -> track ids
  basePaths: number[][] = []; // route index -> planned centreline (for drawing)
  t = 0;
  rand: () => number;

  // per-drone state
  x: Float32Array; y: Float32Array; z: Float32Array;
  s: Float32Array; d: Float32Array; dz: Float32Array;
  v: Float32Array; vc: Float32Array;
  trk: Int32Array; seg: Int32Array;
  st: Uint8Array; hub: Uint8Array; timer: Float32Array;
  cf: Uint8Array; hz: Uint8Array; rr: Uint8Array;
  tx: Float32Array; ty: Float32Array;

  // spatial grid
  private gx0 = 0; private gy0 = 0; private gw = 0; private gh = 0;
  private cellStart!: Int32Array; private cellItems!: Int32Array; private cellOf!: Int32Array;
  // per-track ordering
  private order!: Int32Array; private trackStart!: Int32Array;

  // stats
  conflictsNow = 0;
  conflictDrones = 0;
  conflictEvents = 0;
  incursions = 0;
  redIncursions = 0;
  deliveries = 0;
  rerouting = 0;
  holding = 0;
  private detourSide = new Map<string, { t: number; side: number }>(); // flockId:route -> -1 left, 1 right, 0 hold
  airborne = 0;
  queued = 0;
  stepMs = 0;
  private recentConflicts: { t: number; n: number }[] = [];
  events: SimEvent[] = [];
  pulses: Pulse[] = [];
  private nextHazardId = 100;

  constructor(opts: { N: number; mode: Mode; hubs?: HubDef[]; hazards?: HazardDef[]; seed?: number }) {
    this.N = opts.N;
    this.mode = opts.mode;
    this.rand = mulberry32(opts.seed ?? 7);
    this.hubs = (opts.hubs ?? DEFAULT_HUBS).map((h) => {
      const [x, y] = toXY(h.lat, h.lng);
      return { ...h, x, y };
    });
    this.hazards = (opts.hazards ?? DEFAULT_HAZARDS).map((h, i) => {
      const [x, y] = toXY(h.lat, h.lng);
      return { id: i, name: h.name, kind: h.kind, x, y, r: h.r, vx: 0, vy: 0, known: true, detectedAt: 0, detector: -1 };
    });

    const N = this.N;
    this.x = new Float32Array(N); this.y = new Float32Array(N); this.z = new Float32Array(N);
    this.s = new Float32Array(N); this.d = new Float32Array(N); this.dz = new Float32Array(N);
    this.v = new Float32Array(N); this.vc = new Float32Array(N);
    this.trk = new Int32Array(N); this.seg = new Int32Array(N);
    this.st = new Uint8Array(N); this.hub = new Uint8Array(N); this.timer = new Float32Array(N);
    this.cf = new Uint8Array(N); this.hz = new Uint8Array(N); this.rr = new Uint8Array(N);
    this.tx = new Float32Array(N); this.ty = new Float32Array(N);

    this.buildTracks();
    this.setupGrid();
    this.warmStart();
  }

  // ------------------------------------------------------------ planning
  routeIndex(from: number, to: number) {
    const H = this.hubs.length;
    return from * (H - 1) + (to < from ? to : to - 1);
  }

  routeLevel: number[] = []; // route index -> altitude level (swarm)

  private buildTracks() {
    const H = this.hubs.length;
    const staticHaz = this.hazards.filter((h) => h.kind !== 'FLOCK');
    const routes: { ri: number; a: number; b: number; group: number }[] = [];
    for (let a = 0; a < H; a++) {
      for (let b = 0; b < H; b++) {
        if (a === b) continue;
        const ri = this.routeIndex(a, b);
        const A = this.hubs[a], B = this.hubs[b];
        // Swarm planner bends every corridor around known hazards; naive flies the straight line
        this.basePaths[ri] = this.mode === 'naive'
          ? [A.x, A.y, B.x, B.y]
          : planPath(A.x, A.y, B.x, B.y, staticHaz, 700);
        routes.push({ ri, a, b, group: B.x >= A.x ? 0 : 1 });
      }
    }

    if (this.mode === 'naive') {
      for (const r of routes) {
        this.routeTracks[r.ri] = [this.tracks.length];
        this.tracks.push(makeTrack(this.basePaths[r.ri], r.ri, r.a, r.b, NAIVE_ALT, 0, 0, 1));
      }
      return;
    }

    // Altitude planning = graph colouring: routes that share airspace get different levels
    const overlap = (p: number[], q: number[]) => {
      let m = 0;
      for (let i = 0; i < p.length / 2 - 1; i++) {
        const L = Math.hypot(p[i * 2 + 2] - p[i * 2], p[i * 2 + 3] - p[i * 2 + 1]);
        const n = Math.max(1, Math.floor(L / 300));
        for (let k = 0; k < n; k++) {
          const px = p[i * 2] + ((p[i * 2 + 2] - p[i * 2]) * k) / n;
          const py = p[i * 2 + 1] + ((p[i * 2 + 3] - p[i * 2 + 1]) * k) / n;
          let best = Infinity;
          for (let j = 0; j < q.length / 2 - 1; j++) {
            best = Math.min(best, distPointSeg(px, py, q[j * 2], q[j * 2 + 1], q[j * 2 + 2], q[j * 2 + 3]).d);
          }
          if (best < 1200) m += L / n;
        }
      }
      return m;
    };
    const lenOf = (p: number[]) => {
      let s = 0;
      for (let i = 0; i < p.length / 2 - 1; i++) s += Math.hypot(p[i * 2 + 2] - p[i * 2], p[i * 2 + 3] - p[i * 2 + 1]);
      return s;
    };
    const byLength = [...routes].sort((u, w) => lenOf(this.basePaths[w.ri]) - lenOf(this.basePaths[u.ri]));
    const assigned: { ri: number; group: number; level: number }[] = [];
    for (const r of byLength) {
      let bestLevel = 0, bestCost = Infinity;
      for (let level = 0; level < LEVELS[r.group].length; level++) {
        let cost = 0;
        for (const o of assigned) {
          if (o.group === r.group && o.level === level) cost += overlap(this.basePaths[r.ri], this.basePaths[o.ri]);
        }
        if (cost < bestCost) { bestCost = cost; bestLevel = level; }
      }
      assigned.push({ ri: r.ri, group: r.group, level: bestLevel });
      this.routeLevel[r.ri] = bestLevel;
    }

    for (const r of routes) {
      const level = this.routeLevel[r.ri];
      const ids: number[] = [];
      for (let lane = 0; lane < LANE_OFFSETS.length; lane++) {
        ids.push(this.tracks.length);
        const t = makeTrack(offsetPath(this.basePaths[r.ri], LANE_OFFSETS[lane]), r.ri, r.a, r.b, LEVELS[r.group][level], lane, r.group, level);
        t.colorIdx = r.group * 4 + level;
        this.tracks.push(t);
      }
      this.routeTracks[r.ri] = ids;
    }
  }

  private setupGrid() {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const t of this.tracks) {
      for (let i = 0; i < t.pts.length; i += 2) {
        minX = Math.min(minX, t.pts[i]); maxX = Math.max(maxX, t.pts[i]);
        minY = Math.min(minY, t.pts[i + 1]); maxY = Math.max(maxY, t.pts[i + 1]);
      }
    }
    const pad = 6000; // room for lateral avoidance manoeuvres
    this.gx0 = minX - pad; this.gy0 = minY - pad;
    this.gw = Math.ceil((maxX - minX + pad * 2) / CELL);
    this.gh = Math.ceil((maxY - minY + pad * 2) / CELL);
    this.cellStart = new Int32Array(this.gw * this.gh + 1);
    this.cellItems = new Int32Array(this.N);
    this.cellOf = new Int32Array(this.N);
    this.order = new Int32Array(this.N);
    this.trackStart = new Int32Array(this.tracks.length + 1);
  }

  private trackCapacity(t: Track) {
    return Math.max(0, Math.floor((t.len - 2 * TERMINAL) / SPACING));
  }

  private warmStart() {
    const N = this.N;
    const r = this.rand;
    for (let i = 0; i < N; i++) {
      this.vc[i] = 14 + r() * 5; // 50-68 km/h cruise
      this.st[i] = 0;
      this.hub[i] = Math.floor(r() * this.hubs.length);
      this.timer[i] = r() * 30;
    }
    const target = Math.floor(N * 0.93);
    if (this.mode === 'naive') {
      for (let i = 0; i < target; i++) {
        const from = Math.floor(r() * this.hubs.length);
        let to = Math.floor(r() * (this.hubs.length - 1));
        if (to >= from) to++;
        const tid = this.routeTracks[this.routeIndex(from, to)][0];
        this.launch(i, tid, r() * this.tracks[tid].len);
      }
    } else {
      // Fill every lane evenly (proportional to length, capped by lane capacity)
      const totalLen = this.tracks.reduce((a, t) => a + t.len, 0);
      let i = 0;
      for (let tid = 0; tid < this.tracks.length && i < target; tid++) {
        const t = this.tracks[tid];
        const k = Math.min(this.trackCapacity(t), Math.round((target * t.len) / totalLen));
        const usable = t.len - 2 * TERMINAL;
        for (let j = 0; j < k && i < target; j++, i++) {
          this.launch(i, tid, TERMINAL + ((j + 0.5) / k) * usable);
        }
        t.lastDep = 0;
      }
    }
  }

  private launch(i: number, tid: number, s: number) {
    const t = this.tracks[tid];
    this.st[i] = 1;
    this.trk[i] = tid;
    this.s[i] = s;
    this.d[i] = 0;
    this.dz[i] = 0;
    this.v[i] = this.vc[i];
    this.rr[i] = 0;
    let seg = 0;
    while (seg < t.cum.length - 2 && t.cum[seg + 1] < s) seg++;
    this.seg[i] = seg;
    this.place(i);
  }

  /** Centreline position and unit tangent of a track at distance s: [x, y, tx, ty]. */
  private trackPose(t: Track, s: number): [number, number, number, number] {
    const sc = Math.max(0, Math.min(t.len, s));
    let lo = 0, hi = t.cum.length - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (t.cum[mid] <= sc) lo = mid; else hi = mid - 1;
    }
    const x1 = t.pts[lo * 2], y1 = t.pts[lo * 2 + 1], x2 = t.pts[lo * 2 + 2], y2 = t.pts[lo * 2 + 3];
    const sl = t.cum[lo + 1] - t.cum[lo] || 1;
    const u = (sc - t.cum[lo]) / sl;
    return [x1 + (x2 - x1) * u, y1 + (y2 - y1) * u, (x2 - x1) / sl, (y2 - y1) / sl];
  }

  /** Update world position from track coordinate (s, d). */
  private place(i: number) {
    const t = this.tracks[this.trk[i]];
    let seg = this.seg[i];
    const s = this.s[i];
    while (seg < t.cum.length - 2 && t.cum[seg + 1] < s) seg++;
    this.seg[i] = seg;
    const x1 = t.pts[seg * 2], y1 = t.pts[seg * 2 + 1], x2 = t.pts[seg * 2 + 2], y2 = t.pts[seg * 2 + 3];
    const sl = t.cum[seg + 1] - t.cum[seg] || 1;
    const u = (s - t.cum[seg]) / sl;
    const tx = (x2 - x1) / sl, ty = (y2 - y1) / sl;
    this.tx[i] = tx; this.ty[i] = ty;
    // right-hand normal = (ty, -tx)
    this.x[i] = x1 + (x2 - x1) * u + ty * this.d[i];
    this.y[i] = y1 + (y2 - y1) * u - tx * this.d[i];
    this.z[i] = t.alt + this.dz[i];
  }

  // ------------------------------------------------------------ hazards
  addFlock(x?: number, y?: number) {
    const r = this.rand;
    if (x === undefined || y === undefined) {
      // Drop it on the middle of a random corridor
      const ri = Math.floor(r() * this.basePaths.length);
      const p = this.basePaths[ri];
      const k = Math.floor((p.length / 2 - 1) * (0.3 + r() * 0.4));
      const u = 0.3 + r() * 0.4;
      x = p[k * 2] + (p[k * 2 + 2] - p[k * 2]) * u;
      y = p[k * 2 + 1] + (p[k * 2 + 3] - p[k * 2 + 1]) * u;
    }
    const ang = r() * Math.PI * 2;
    const h: Hazard = {
      id: this.nextHazardId++,
      name: `Bird flock #${this.nextHazardId - 100}`,
      kind: 'FLOCK',
      x, y,
      r: 500 + r() * 250,
      vx: Math.cos(ang) * 2.5, vy: Math.sin(ang) * 2.5,
      known: false, detectedAt: 0, detector: -1,
    };
    this.hazards.push(h);
    this.log('FLOCK', `${h.name} entered a corridor (${Math.round(h.r)} m wide)`);
    return h;
  }

  clearFlocks() {
    this.hazards = this.hazards.filter((h) => h.kind !== 'FLOCK');
  }

  private log(kind: SimEvent['kind'], text: string) {
    this.events.unshift({ t: this.t, kind, text });
    if (this.events.length > 40) this.events.pop();
  }

  // ------------------------------------------------------------ simulation
  step(dt: number) {
    const t0 = performance.now();
    const N = this.N;
    const swarm = this.mode === 'swarm';
    this.t += dt;

    // 1. Move flocks; swarm drones that spot one broadcast it to the whole fleet
    for (const h of this.hazards) {
      if (h.kind !== 'FLOCK') continue;
      h.x += h.vx * dt;
      h.y += h.vy * dt;
      if (swarm && !h.known) {
        const rng = h.r + DETECT_RANGE;
        for (let i = 0; i < N; i++) {
          if (this.st[i] !== 1) continue;
          const dx = this.x[i] - h.x, dy = this.y[i] - h.y;
          if (dx * dx + dy * dy < rng * rng) {
            h.known = true;
            h.detectedAt = this.t;
            h.detector = i;
            this.pulses.push({ x: this.x[i], y: this.y[i], born: performance.now() });
            this.log('DETECT', `Drone D-${String(i).padStart(5, '0')} spotted ${h.name} and shared it with the swarm`);
            break;
          }
        }
      }
    }

    // 2. Dispatch idle drones (swarm: wait for a free departure slot on the emptiest lane)
    let queued = 0;
    for (let i = 0; i < N; i++) {
      if (this.st[i] !== 0) continue;
      this.timer[i] -= dt;
      if (this.timer[i] > 0) continue;
      const from = this.hub[i];
      let to = Math.floor(this.rand() * (this.hubs.length - 1));
      if (to >= from) to++;
      const ids = this.routeTracks[this.routeIndex(from, to)];
      if (!swarm) {
        this.launch(i, ids[0], 0);
        continue;
      }
      let best = -1, bestDep = Infinity;
      for (const tid of ids) {
        if (this.tracks[tid].lastDep < bestDep) { bestDep = this.tracks[tid].lastDep; best = tid; }
      }
      const headway = SPACING / this.vc[i];
      if (this.t - bestDep >= headway) {
        this.tracks[best].lastDep = this.t;
        this.launch(i, best, 0);
      } else {
        queued++;
        this.timer[i] = 0.5;
      }
    }
    this.queued = queued;

    // 3. Spatial hash of airborne drones (counting sort)
    const cs = this.cellStart;
    cs.fill(0);
    let airborne = 0;
    for (let i = 0; i < N; i++) {
      if (this.st[i] !== 1) { this.cellOf[i] = -1; continue; }
      airborne++;
      const cx = Math.min(this.gw - 1, Math.max(0, ((this.x[i] - this.gx0) / CELL) | 0));
      const cy = Math.min(this.gh - 1, Math.max(0, ((this.y[i] - this.gy0) / CELL) | 0));
      const c = cy * this.gw + cx;
      this.cellOf[i] = c;
      cs[c + 1]++;
    }
    this.airborne = airborne;
    for (let c = 0; c < cs.length - 1; c++) cs[c + 1] += cs[c];
    {
      const fill = cs.slice(0, cs.length - 1);
      for (let i = 0; i < N; i++) {
        const c = this.cellOf[i];
        if (c >= 0) this.cellItems[fill[c]++] = i;
      }
    }

    // 4. Conflict detection + swarm separation forces
    let conflicts = 0, conflictDrones = 0;
    const prevCf = this.cf;
    const newCf = new Uint8Array(N);
    const pushD = new Float32Array(N);
    const pushZ = new Float32Array(N);
    const brake = new Uint8Array(N);
    const follow = new Float32Array(N).fill(Infinity);
    const sepAct = SEP_H * 1.8;
    for (let i = 0; i < N; i++) {
      const c = this.cellOf[i];
      if (c < 0) continue;
      const tr = this.tracks[this.trk[i]];
      const inTerminal = this.s[i] < TERMINAL || tr.len - this.s[i] < TERMINAL;
      const cx = c % this.gw, cy = (c / this.gw) | 0;
      for (let oy = -1; oy <= 1; oy++) {
        const yy = cy + oy;
        if (yy < 0 || yy >= this.gh) continue;
        for (let ox = -1; ox <= 1; ox++) {
          const xx = cx + ox;
          if (xx < 0 || xx >= this.gw) continue;
          const cc = yy * this.gw + xx;
          for (let k = cs[cc]; k < cs[cc + 1]; k++) {
            const j = this.cellItems[k];
            if (j === i) continue;
            const dx = this.x[j] - this.x[i], dy = this.y[j] - this.y[i];
            const dz = this.z[j] - this.z[i];
            const h2 = dx * dx + dy * dy;
            if (j > i && !inTerminal && h2 < SEP_H * SEP_H && Math.abs(dz) < SEP_V) {
              const trj = this.tracks[this.trk[j]];
              if (!(this.s[j] < TERMINAL || trj.len - this.s[j] < TERMINAL)) {
                conflicts++;
                newCf[i] = 1; newCf[j] = 1;
              }
            }
            if (!swarm || Math.abs(dz) >= SEP_V * 1.6) continue;
            const same = this.tx[i] * this.tx[j] + this.ty[i] * this.ty[j];
            const ahead = dx * this.tx[i] + dy * this.ty[i];
            const lateral = Math.abs(dx * this.ty[i] - dy * this.tx[i]);
            if (same > 0.6 && ahead > 0 && lateral < SEP_H * 1.2) {
              // Alignment: follow any same-direction drone ahead (any route) at a safe gap
              const k = Math.max(0, Math.min(1, (ahead - SEP_H * 1.3) / (CELL - SEP_H * 1.3)));
              follow[i] = Math.min(follow[i], this.v[j] * k);
            }
            if (h2 < sepAct * sepAct && this.trk[j] !== this.trk[i]) {
              // Separation for crossing traffic: slide sideways, climb/descend apart, lower id yields
              const h = Math.sqrt(h2) || 1;
              const w = 1 - h / sepAct;
              pushD[i] -= ((dx * this.ty[i] - dy * this.tx[i]) / h) * w * 30;
              pushZ[i] -= Math.sign(dz || (i < j ? 1 : -1)) * w * (SEP_V + 8);
              if (ahead / h > 0.2 && i > j) brake[i] = 1;
            }
          }
        }
      }
    }
    for (let i = 0; i < N; i++) {
      if (newCf[i]) {
        conflictDrones++;
        if (!prevCf[i]) this.conflictEvents++;
      }
    }
    this.cf = newCf;
    this.conflictsNow = conflicts;
    this.conflictDrones = conflictDrones;
    this.recentConflicts.push({ t: this.t, n: 0 });
    // conflict events per minute (rolling 60 s)
    {
      const ev = this.conflictEvents;
      this.recentConflicts[this.recentConflicts.length - 1].n = ev;
      while (this.recentConflicts.length > 2 && this.t - this.recentConflicts[0].t > 60) this.recentConflicts.shift();
    }

    // 5. Per-track ordering for in-lane spacing (alignment rule)
    if (swarm) {
      const ts = this.trackStart;
      ts.fill(0);
      for (let i = 0; i < N; i++) if (this.st[i] === 1) ts[this.trk[i] + 1]++;
      for (let k = 0; k < ts.length - 1; k++) ts[k + 1] += ts[k];
      const fill = ts.slice(0, ts.length - 1);
      for (let i = 0; i < N; i++) if (this.st[i] === 1) this.order[fill[this.trk[i]]++] = i;
      for (let k = 0; k < this.tracks.length; k++) {
        const a = ts[k], b = ts[k + 1];
        if (b - a > 1) {
          const sub = Array.from(this.order.subarray(a, b)).sort((p, q) => this.s[p] - this.s[q]);
          this.order.set(sub, a);
        }
      }
    }

    // 6. Velocity, avoidance and movement
    let rerouting = 0, holding = 0;
    const flocks = this.hazards.filter((h) => h.kind === 'FLOCK' && h.known);
    const redZones = this.hazards.filter((h) => h.kind === 'RED');
    // Would shifting the lane bundle by D (metres, right-positive) put any part of it in a RED zone?
    // Sampled every 400 m along the real (bending) track geometry over the whole detour stretch.
    const detourBlocked = (tr: Track, sFrom: number, sTo: number, D: number, lo: number, hi: number) => {
      for (let s = Math.max(0, sFrom); s <= Math.min(tr.len, sTo) + 1; s += 400) {
        const [bx, by, tx, ty] = this.trackPose(tr, s);
        for (const edge of [D + lo, D + (lo + hi) / 2, D + hi]) {
          const px = bx + ty * edge, py = by - tx * edge;
          for (const z of redZones) {
            const m = z.r + 150;
            const dx = px - z.x, dy = py - z.y;
            if (dx * dx + dy * dy < m * m) return true;
          }
        }
      }
      return false;
    };
    const leader = new Int32Array(N).fill(-1);
    if (swarm) {
      const ts = this.trackStart;
      for (let k = 0; k < this.tracks.length; k++) {
        for (let p = ts[k]; p < ts[k + 1] - 1; p++) leader[this.order[p]] = this.order[p + 1];
      }
    }
    for (let i = 0; i < N; i++) {
      if (this.st[i] !== 1) continue;
      const tr = this.tracks[this.trk[i]];
      let vTarget = this.vc[i];
      let dTarget = 0;
      if (swarm) {
        // Alignment: keep SPACING behind the drone ahead in the same lane
        const L = leader[i];
        if (L >= 0) {
          const gap = this.s[L] - this.s[i];
          if (gap < SPACING) vTarget = Math.min(vTarget, this.v[L] * Math.max(0, gap / SPACING) * 0.95);
          else if (gap < SPACING * 2) vTarget = Math.min(vTarget, this.v[L] + (gap - SPACING) * 0.05);
        }
        if (follow[i] < vTarget) vTarget = follow[i];
        if (brake[i]) vTarget *= 0.6;
        // Shared hazard intelligence: the whole lane bundle shifts around a reported flock,
        // so every lane keeps its spacing while detouring
        const cxp = this.x[i] - this.ty[i] * this.d[i];
        const cyp = this.y[i] + this.tx[i] * this.d[i];
        const o = LANE_OFFSETS[tr.lane];
        const bandLo = LANE_OFFSETS[0] - o, bandHi = LANE_OFFSETS[LANE_OFFSETS.length - 1] - o;
        for (const h of flocks) {
          const hx = h.x - cxp, hy = h.y - cyp;
          const along = hx * this.tx[i] + hy * this.ty[i];
          if (along < -h.r - 300 || along > h.r + 3000) continue;
          const lat = hx * this.ty[i] - hy * this.tx[i]; // right-normal component
          const clear = h.r + 200;
          if (lat + clear > bandLo && lat - clear < bandHi) {
            const left = lat - clear - bandHi; // move bundle left of the flock
            const right = lat + clear - bandLo; // or right of it
            // One decision per (flock, route) so the whole bundle moves together, refreshed every
            // 10 s as the flock drifts. Keep-right rule: detour to the right, away from oncoming
            // traffic. If the right side would enter a DGCA red zone, the only other way is across
            // the oncoming bundle, so the corridor holds short instead (an ATC-style ground stop).
            const key = `${h.id}:${tr.route}`;
            let rec = this.detourSide.get(key);
            if (!rec || this.t - rec.t > 10) {
              const sF = this.s[i] + along;
              const sFrom = sF - h.r - 3000, sTo = sF + h.r;
              const side = detourBlocked(tr, sFrom, sTo, right, bandLo, bandHi) ? 0 : 1;
              rec = { t: this.t, side };
              if (this.detourSide.size > 2000) this.detourSide.clear();
              this.detourSide.set(key, rec);
            }
            if (rec.side !== 0) {
              dTarget = rec.side < 0 ? left : right;
            } else if (along > 0) {
              // Both sides blocked: hold short of the flock until it drifts clear
              vTarget = 0;
              holding++;
            }
            this.rr[i] = 1;
          }
        }
        if (this.rr[i]) rerouting++;
        dTarget += pushD[i];
        const dzTarget = Math.max(-25, Math.min(25, pushZ[i]));
        this.dz[i] += Math.max(-6 * dt, Math.min(6 * dt, dzTarget - this.dz[i]));
        if (this.rr[i] && Math.abs(dTarget) < 1) this.rr[i] = 0;
      }
      // speed and lateral response limits
      const dv = vTarget - this.v[i];
      this.v[i] += Math.max(-3 * dt, Math.min(2 * dt, dv));
      const dd = dTarget - this.d[i];
      this.d[i] += Math.max(-12 * dt, Math.min(12 * dt, dd));
      this.s[i] += this.v[i] * dt;
      if (this.s[i] >= tr.len) {
        this.st[i] = 0;
        this.hub[i] = tr.to;
        this.timer[i] = 5 + this.rand() * 20;
        this.deliveries++;
        this.cf[i] = 0;
        this.hz[i] = 0;
        this.rr[i] = 0;
        continue;
      }
      this.place(i);

      // Hazard incursion check
      let inside = 0, red = 0;
      for (const h of this.hazards) {
        const dx = this.x[i] - h.x, dy = this.y[i] - h.y;
        if (dx * dx + dy * dy < h.r * h.r) {
          inside = 1;
          if (h.kind === 'RED') red = 1;
          break;
        }
      }
      if (inside && !this.hz[i]) {
        this.incursions++;
        if (red) {
          this.redIncursions++;
          if (this.redIncursions % 250 === 1) this.log('REDZONE', `Drone D-${String(i).padStart(5, '0')} breached a DGCA Red Zone`);
        }
      }
      this.hz[i] = inside;
    }
    this.rerouting = rerouting;
    this.holding = holding;
    this.stepMs = performance.now() - t0;
  }

  conflictsPerMin() {
    const r = this.recentConflicts;
    if (r.length < 2) return 0;
    const a = r[0], b = r[r.length - 1];
    const span = b.t - a.t;
    return span > 0 ? ((b.n - a.n) / span) * 60 : 0;
  }

  stats(): SimStats {
    return {
      mode: this.mode,
      total: this.N,
      airborne: this.airborne,
      queued: this.queued,
      conflictsNow: this.conflictsNow,
      conflictDrones: this.conflictDrones,
      conflictEvents: this.conflictEvents,
      conflictsPerMin: this.conflictsPerMin(),
      incursions: this.incursions,
      redIncursions: this.redIncursions,
      deliveries: this.deliveries,
      deliveriesPerHour: this.t > 0 ? (this.deliveries / this.t) * 3600 : 0,
      rerouting: this.rerouting,
      holding: this.holding,
      simTime: this.t,
      separationPct: this.airborne > 0 ? 100 * (1 - this.conflictDrones / this.airborne) : 100,
      stepMs: this.stepMs,
    };
  }
}

export interface StressPoint {
  drones: number;
  naiveConflicts: number;
  swarmConflicts: number;
  naiveSeparation: number;
  swarmSeparation: number;
  naiveRedIncursions: number;
  swarmRedIncursions: number;
}

/**
 * Run one headless scenario (with a bird flock released halfway) and return averaged metrics.
 * Runs in slices so the browser stays responsive.
 */
export async function runScenario(mode: Mode, N: number, seconds: number, hubs?: HubDef[], hazards?: HazardDef[]) {
  const e = new SwarmEngine({ N, mode, hubs, hazards, seed: 42 });
  let sepSum = 0, conflictSum = 0, samples = 0;
  for (let k = 0; k < seconds; k++) {
    if (k === Math.floor(seconds / 2)) e.addFlock();
    e.step(1);
    if (k >= 10) {
      sepSum += e.stats().separationPct;
      conflictSum += e.conflictsNow;
      samples++;
    }
    if (k % 8 === 0) await new Promise((r) => setTimeout(r, 0));
  }
  return {
    conflicts: samples ? conflictSum / samples : 0,
    separation: samples ? sepSum / samples : 100,
    redIncursions: e.redIncursions,
  };
}
