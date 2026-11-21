"""
A* corridor planner for AEROSENTINEL.

The airspace between two hubs is laid on a grid of 100 m cells (local flat-earth projection,
accurate to well under 1% over Delhi NCR distances). Every restriction is drawn onto that grid:

  * DGCA red zones (IGI Airport, Safdarjung Airport, Hindon Air Force Station, Central Vista)
    are BLOCKED cells with a 300 m safety margin. The search can never enter them.
  * Buildings taller than 30 m (OpenStreetMap) are BLOCKED cells with a 50 m margin. Inside the
    400 m take-off / landing circle of a hub they are exempt: the drone climbs and descends vertically there.
  * The DMRC metro network is a RESTRICTED corridor (100 m each side of the track). Flying along it
    is effectively forbidden (9x cost) and crossing it costs the same as a 1.6 km detour, so A*
    crosses the network as few times as possible, at right angles. It cannot be a hard wall: every hub
    sits next to a metro line, so a wall would make every hub unreachable.
  * Soft hazards (bird hotspots, towers, power lines) make cells more expensive.

Cost of a step = step length (km) x (1 + penalty of the cell it enters).
Heuristic      = straight-line distance to the goal (km). It never overestimates, because every
                 step costs at least its length, so A* returns the cheapest path on the grid.

The grid path is then smoothed (line-of-sight shortcuts that never enter a blocked cell and never
add cost) and resampled into evenly spaced waypoints for the flight simulator.
"""
from __future__ import annotations

import heapq
import json
import math
import time
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Dict, List, Sequence, Tuple

import numpy as np

CELL_KM = 0.10           # grid resolution
HARD_MARGIN_KM = 0.30    # clearance around DGCA red zones
TOWER_MARGIN_KM = 0.05   # clearance around buildings taller than 30 m
HUB_EXEMPT_KM = 0.40     # vertical take-off / landing circle around each hub
METRO_HALF_WIDTH_KM = 0.10
METRO_WEIGHT = 8.0       # cost multiplier is 1 + 8 = 9x inside the metro corridor
ADVISORY_KM = 1.0        # soft hazards still cost something this far outside their radius
WAYPOINT_SPACING_KM = 1.0
KM_PER_DEG_LAT = 110.574
SEVERITY_PENALTY = {"CRITICAL": 3.0, "HIGH": 2.0, "MEDIUM": 1.0, "LOW": 0.5}
SQRT2 = math.sqrt(2.0)
LAYERS_PATH = Path(__file__).resolve().parent.parent / "data" / "airspace_layers.json"


@dataclass(frozen=True)
class Zone:
    name: str
    lat: float
    lng: float
    radius_km: float
    hard: bool
    severity: str = "MEDIUM"
    category: str = "RESTRICTED_ZONE"


def zones_from_observations(observations) -> Tuple[Zone, ...]:
    """Turn AirspaceObservation rows into planner zones (hashable, so plans can be cached)."""
    return tuple(
        Zone(o.name, float(o.latitude), float(o.longitude), float(o.radius_m) / 1000.0,
             bool(o.is_hard_constraint), str(o.severity or "MEDIUM"), str(o.category))
        for o in observations
    )


@lru_cache(maxsize=1)
def static_layers() -> Dict:
    """DMRC metro track and 30 m+ buildings from OpenStreetMap (app/data/airspace_layers.json)."""
    if not LAYERS_PATH.exists():
        return {"metro": {"segments": [], "stations": []}, "towers": [], "source": None}
    return json.loads(LAYERS_PATH.read_text(encoding="utf-8"))


class _Projection:
    """Local equirectangular projection: (lat, lng) <-> (x km east, y km north)."""

    def __init__(self, lat0: float, lng0: float):
        self.lat0, self.lng0 = lat0, lng0
        self.kx = 111.320 * math.cos(math.radians(lat0))

    def to_xy(self, lat: float, lng: float) -> Tuple[float, float]:
        return (lng - self.lng0) * self.kx, (lat - self.lat0) * KM_PER_DEG_LAT

    def to_latlng(self, x: float, y: float) -> Tuple[float, float]:
        return self.lat0 + y / KM_PER_DEG_LAT, self.lng0 + x / self.kx


class _Grid:
    def __init__(self, x0, y0, nx, ny):
        self.x0, self.y0, self.nx, self.ny = x0, y0, nx, ny
        self.blocked = np.zeros((nx, ny), dtype=bool)
        self.soft = np.zeros((nx, ny), dtype=np.float32)
        self.metro = np.zeros((nx, ny), dtype=bool)
        self.tower = np.zeros((nx, ny), dtype=bool)

    def window(self, x_lo, x_hi, y_lo, y_hi):
        i0 = max(0, int(math.floor((x_lo - self.x0) / CELL_KM)))
        i1 = min(self.nx - 1, int(math.ceil((x_hi - self.x0) / CELL_KM)))
        j0 = max(0, int(math.floor((y_lo - self.y0) / CELL_KM)))
        j1 = min(self.ny - 1, int(math.ceil((y_hi - self.y0) / CELL_KM)))
        if i0 > i1 or j0 > j1:
            return None
        xs = self.x0 + np.arange(i0, i1 + 1) * CELL_KM
        ys = self.y0 + np.arange(j0, j1 + 1) * CELL_KM
        return (slice(i0, i1 + 1), slice(j0, j1 + 1)), xs[:, None], ys[None, :]

    def disk(self, target, cx, cy, r):
        w = self.window(cx - r, cx + r, cy - r, cy + r)
        if w is None:
            return
        sl, X, Y = w
        target[sl] |= np.hypot(X - cx, Y - cy) < r

    def capsule(self, target, ax, ay, bx, by, r):
        w = self.window(min(ax, bx) - r, max(ax, bx) + r, min(ay, by) - r, max(ay, by) + r)
        if w is None:
            return
        sl, X, Y = w
        dx, dy = bx - ax, by - ay
        L2 = dx * dx + dy * dy
        t = np.clip(((X - ax) * dx + (Y - ay) * dy) / L2, 0.0, 1.0) if L2 > 0 else 0.0
        target[sl] |= np.hypot(X - (ax + t * dx), Y - (ay + t * dy)) < r

    def cell(self, x, y):
        return int(round((x - self.x0) / CELL_KM)), int(round((y - self.y0) / CELL_KM))

    def centre(self, i, j):
        return self.x0 + i * CELL_KM, self.y0 + j * CELL_KM


@lru_cache(maxsize=256)
def plan_path(o_lat: float, o_lng: float, d_lat: float, d_lng: float,
              zones: Tuple[Zone, ...] = (), use_layers: bool = True) -> Dict:
    """Plan the cheapest safe corridor. Returns waypoints [[lat, lng], ...] plus search statistics."""
    t0 = time.perf_counter()
    proj = _Projection((o_lat + d_lat) / 2.0, (o_lng + d_lng) / 2.0)
    sx, sy = proj.to_xy(o_lat, o_lng)
    gx, gy = proj.to_xy(d_lat, d_lng)
    half = CELL_KM / 2.0

    hard = [(*proj.to_xy(z.lat, z.lng), z.radius_km, z) for z in zones if z.hard]
    soft = [(*proj.to_xy(z.lat, z.lng), z.radius_km, SEVERITY_PENALTY.get(z.severity.upper(), 1.0))
            for z in zones if not z.hard]

    # search window: both hubs plus room to fly around a red zone near the line
    pad = 3.0 + max([0.0] + [r + HARD_MARGIN_KM for x, y, r, _ in hard
                             if _point_seg_dist(x, y, sx, sy, gx, gy) < r + 3.0])
    x0, x1 = min(sx, gx) - pad, max(sx, gx) + pad
    y0, y1 = min(sy, gy) - pad, max(sy, gy) + pad
    nx, ny = int(math.ceil((x1 - x0) / CELL_KM)) + 1, int(math.ceil((y1 - y0) / CELL_KM)) + 1
    G = _Grid(x0, y0, nx, ny)

    # 1 · DGCA red zones
    for x, y, r, _z in hard:
        G.disk(G.blocked, x, y, r + HARD_MARGIN_KM + half)
    # 2 · soft hazards (additive penalty with a fading advisory band)
    for x, y, r, w in soft:
        win = G.window(x - r - ADVISORY_KM, x + r + ADVISORY_KM, y - r - ADVISORY_KM, y + r + ADVISORY_KM)
        if win is None:
            continue
        sl, X, Y = win
        d = np.hypot(X - x, Y - y)
        G.soft[sl] += np.where(d < r, w, np.where(d < r + ADVISORY_KM, w * 0.35 * (1.0 - (d - r) / ADVISORY_KM), 0.0))

    towers_in_window, metro_segments_in_window, exempt_towers = [], 0, 0
    if use_layers:
        layers = static_layers()
        # 3 · buildings taller than 30 m
        for t in layers["towers"]:
            tx, ty = proj.to_xy(t["lat"], t["lng"])
            if not (x0 <= tx <= x1 and y0 <= ty <= y1):
                continue
            tr = t["radius_m"] / 1000.0
            if math.hypot(tx - sx, ty - sy) < HUB_EXEMPT_KM + tr or math.hypot(tx - gx, ty - gy) < HUB_EXEMPT_KM + tr:
                exempt_towers += 1
                continue
            towers_in_window.append((tx, ty, tr + TOWER_MARGIN_KM, t))
            G.disk(G.tower, tx, ty, tr + TOWER_MARGIN_KM + half)
        G.blocked |= G.tower
        # 4 · DMRC metro corridor
        for seg in layers["metro"]["segments"]:
            pts = [proj.to_xy(lat, lng) for lat, lng in seg["coords"]]
            if all(not (x0 - 1 <= px <= x1 + 1 and y0 - 1 <= py <= y1 + 1) for px, py in pts):
                continue
            metro_segments_in_window += 1
            for (ax, ay), (bx, by) in zip(pts, pts[1:]):
                G.capsule(G.metro, ax, ay, bx, by, METRO_HALF_WIDTH_KM + half)

    start, goal = G.cell(sx, sy), G.cell(gx, gy)
    G.blocked[start] = G.blocked[goal] = False
    pen_arr = G.soft + G.metro.astype(np.float32) * METRO_WEIGHT
    blocked = G.blocked.tolist()
    pen = pen_arr.tolist()

    def h(c):
        return math.hypot(c[0] - goal[0], c[1] - goal[1]) * CELL_KM

    moves = [(1, 0, 1.0), (-1, 0, 1.0), (0, 1, 1.0), (0, -1, 1.0),
             (1, 1, SQRT2), (1, -1, SQRT2), (-1, 1, SQRT2), (-1, -1, SQRT2)]
    g_cost = {start: 0.0}
    parent: Dict[Tuple[int, int], Tuple[int, int]] = {}
    open_heap = [(h(start), 0.0, start)]
    closed = set()
    expanded = 0
    found = False
    while open_heap:
        _f, g, cur = heapq.heappop(open_heap)
        if cur in closed:
            continue
        if cur == goal:
            found = True
            break
        closed.add(cur)
        expanded += 1
        ci, cj = cur
        for dx, dy, step in moves:
            ni, nj = ci + dx, cj + dy
            if not (0 <= ni < nx and 0 <= nj < ny) or blocked[ni][nj] or (ni, nj) in closed:
                continue
            if dx and dy and (blocked[ci + dx][cj] or blocked[ci][cj + dy]):
                continue                # never cut the corner of a blocked cell
            ng = g + step * CELL_KM * (1.0 + pen[ni][nj])
            nb = (ni, nj)
            if ng < g_cost.get(nb, math.inf):
                g_cost[nb] = ng
                parent[nb] = cur
                heapq.heappush(open_heap, (ng + h(nb), ng, nb))

    def lookup(x, y):
        i, j = G.cell(x, y)
        if 0 <= i < nx and 0 <= j < ny:
            return blocked[i][j] and (i, j) not in (start, goal), pen[i][j]
        return True, 0.0

    if not found:
        smoothed = [(sx, sy), (gx, gy)]   # no safe corridor: the hard-constraint check will reject it
    else:
        grid = [goal]
        while grid[-1] != start:
            grid.append(parent[grid[-1]])
        grid.reverse()
        pts = [(sx, sy)] + [G.centre(*c) for c in grid[1:-1]] + [(gx, gy)]
        smoothed = _smooth(pts, lookup)

    path_km = sum(math.hypot(b[0] - a[0], b[1] - a[1]) for a, b in zip(smoothed, smoothed[1:]))
    dense = _resample(smoothed, WAYPOINT_SPACING_KM)
    waypoints = [[round(lat, 5), round(lng, 5)] for lat, lng in (proj.to_latlng(x, y) for x, y in dense)]
    waypoints[0], waypoints[-1] = [o_lat, o_lng], [d_lat, d_lng]

    # ---- what the straight line would have hit, and what the planned corridor does
    direct = [(sx, sy), (gx, gy)]
    fine_direct, fine_path = _resample(direct, 0.025), _resample(smoothed, 0.025)

    def crosses(poly, zx, zy, r):
        return any(math.hypot(x - zx, y - zy) < r for x, y in poly)

    avoided = [z.name for x, y, r, z in hard if crosses(fine_direct, x, y, r) and not crosses(fine_path, x, y, r)]
    towers_on_direct = [t for x, y, r, t in towers_in_window if crosses(fine_direct, x, y, r)]
    towers_on_path = [t for x, y, r, t in towers_in_window if crosses(fine_path, x, y, r)]

    def metro_runs(poly):
        runs, inside, km = 0, False, 0.0
        for k, (x, y) in enumerate(poly):
            i, j = G.cell(x, y)
            now = 0 <= i < nx and 0 <= j < ny and bool(G.metro[i, j])
            if now and not inside:
                runs += 1
            if now and k:
                km += math.hypot(x - poly[k - 1][0], y - poly[k - 1][1])
            inside = now
        return runs, km

    m_direct, m_direct_km = metro_runs(fine_direct)
    m_path, m_path_km = metro_runs(fine_path)
    return {
        "algorithm": "A* search on a 100 m grid (8-connected), straight-line heuristic, line-of-sight smoothing",
        "found": found,
        "waypoints": waypoints,
        "path_km": round(path_km, 2),
        "straight_line_km": round(math.hypot(gx - sx, gy - sy), 2),
        "detour_km": round(path_km - math.hypot(gx - sx, gy - sy), 2),
        "zones_avoided": avoided,
        "red_zones_considered": len(hard),
        "hazards_considered": len(soft),
        "towers_considered": len(towers_in_window),
        "towers_exempt_at_hubs": exempt_towers,
        "towers_on_straight_line": len(towers_on_direct),
        "towers_on_route": len(towers_on_path),
        "tallest_tower_avoided_m": max((t["height_m"] for t in towers_on_direct), default=None),
        "metro_segments_considered": metro_segments_in_window,
        "metro_crossings": m_path,
        "metro_crossings_straight_line": m_direct,
        "metro_km_on_route": round(m_path_km, 2),
        "metro_km_straight_line": round(m_direct_km, 2),
        "grid_cells": nx * ny,
        "nodes_expanded": expanded,
        "compute_ms": round((time.perf_counter() - t0) * 1000.0, 1),
    }


def _point_seg_dist(px, py, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    L2 = dx * dx + dy * dy
    t = 0.0 if L2 == 0 else max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / L2))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def _segment_cost(a, b, lookup):
    """Cost of flying straight from a to b, or None if it enters a blocked cell."""
    length = math.hypot(b[0] - a[0], b[1] - a[1])
    n = max(2, int(length / (CELL_KM / 2)))
    cost = 0.0
    for k in range(1, n + 1):
        t = k / n
        is_blocked, p = lookup(a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]))
        if is_blocked:
            return None
        cost += (length / n) * (1.0 + p)
    return cost


def _smooth(pts, lookup):
    step_cost = [_segment_cost(a, b, lookup) or math.hypot(b[0] - a[0], b[1] - a[1]) for a, b in zip(pts, pts[1:])]
    out, i = [pts[0]], 0
    while i < len(pts) - 1:
        # greedy: stretch the shortcut forward as long as it stays legal and no more expensive
        j, along = i + 1, step_cost[i]
        while j + 1 < len(pts):
            c = _segment_cost(pts[i], pts[j + 1], lookup)
            if c is None or c > along + step_cost[j] + 1e-6:
                break
            along += step_cost[j]
            j += 1
        out.append(pts[j])
        i = j
    return out


def _resample(poly, spacing):
    out = [poly[0]]
    for a, b in zip(poly, poly[1:]):
        seg = math.hypot(b[0] - a[0], b[1] - a[1])
        n = max(1, int(math.ceil(seg / spacing)))
        for k in range(1, n + 1):
            t = k / n
            out.append((a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])))
    return out
