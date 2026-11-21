import math

from app.services.astar import KM_PER_DEG_LAT, Zone, plan_path, static_layers


def _km(a, b):
    """Flat-earth distance in km between two [lat, lng] points (good to <1% over Delhi)."""
    kx = 111.32 * math.cos(math.radians((a[0] + b[0]) / 2))
    return math.hypot((a[0] - b[0]) * KM_PER_DEG_LAT, (a[1] - b[1]) * kx)


def _min_clearance(waypoints, zone):
    """Smallest distance (km) from the polyline to the zone centre, sampled every ~50 m."""
    best = math.inf
    for a, b in zip(waypoints, waypoints[1:]):
        n = max(1, int(_km(a, b) / 0.05))
        for k in range(n + 1):
            t = k / n
            p = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]
            best = min(best, _km(p, [zone.lat, zone.lng]))
    return best


A, B = (28.60, 77.00), (28.60, 77.20)            # 19.5 km due east
RED = Zone("Test red zone", 28.60, 77.10, 2.0, hard=True, severity="CRITICAL")
BIRDS = Zone("Test bird hotspot", 28.60, 77.10, 0.8, hard=False, severity="HIGH", category="BIRD_HOTSPOT")


def test_open_sky_is_a_straight_line():
    r = plan_path(*A, *B, (), use_layers=False)
    assert r["found"]
    assert abs(r["path_km"] - r["straight_line_km"]) < 0.05
    assert r["waypoints"][0] == [A[0], A[1]] and r["waypoints"][-1] == [B[0], B[1]]


def test_red_zone_is_never_entered():
    r = plan_path(*A, *B, (RED,), use_layers=False)
    assert r["found"]
    assert _min_clearance(r["waypoints"], RED) >= RED.radius_km + 0.25   # 300 m margin, minus sampling slack
    assert r["zones_avoided"] == ["Test red zone"]
    # A* finds a tight detour, not a wide loop
    assert r["path_km"] < r["straight_line_km"] * 1.15


def test_soft_hazard_is_avoided_when_the_detour_is_cheap():
    r = plan_path(*A, *B, (BIRDS,), use_layers=False)
    assert _min_clearance(r["waypoints"], BIRDS) >= BIRDS.radius_km
    assert r["path_km"] < r["straight_line_km"] + 1.0


def test_waypoints_are_evenly_spaced_for_the_simulator():
    r = plan_path(*A, *B, (RED,), use_layers=False)
    steps = [_km(a, b) for a, b in zip(r["waypoints"], r["waypoints"][1:])]
    assert max(steps) <= 1.05


def test_unreachable_goal_falls_back_to_direct_line():
    # goal sits inside a red zone wider than the search window can route around
    wall = Zone("Wall", 28.60, 77.10, 30.0, hard=True)
    r = plan_path(*A, *B, (wall,), use_layers=False)
    assert r["found"] is False


# ---------------------------------------------------------------- real OpenStreetMap layers
HUBS = {"CP": (28.6328, 77.2197), "DWK": (28.5921, 77.0460), "GGN": (28.4950, 77.0895), "NDA": (28.6280, 77.3649)}
SAFDARJUNG = Zone("Safdarjung Airport Restricted Zone", 28.5845, 77.2058, 2.0, hard=True, severity="CRITICAL")
HINDON = Zone("Hindon Air Force Station Restricted Zone", 28.6996, 77.3584, 4.0, hard=True, severity="CRITICAL")


def test_layers_file_has_metro_and_towers():
    L = static_layers()
    lines = {s["line"] for s in L["metro"]["segments"]}
    assert {"Blue Line", "Yellow Line", "Red Line", "Magenta Line", "Pink Line", "Airport Express"} <= lines
    assert len(L["metro"]["stations"]) > 150
    assert len(L["towers"]) > 300 and all(t["height_m"] >= 30 for t in L["towers"])


def test_routes_never_touch_a_30m_tower_and_avoid_flying_along_metro():
    for a, b in [("DWK", "NDA"), ("CP", "GGN"), ("GGN", "NDA")]:
        r = plan_path(*HUBS[a], *HUBS[b], (SAFDARJUNG, HINDON))
        assert r["found"]
        assert r["towers_on_route"] == 0
        assert r["metro_km_on_route"] <= r["metro_km_straight_line"]


def test_safdarjung_red_zone_is_avoided():
    # Connaught Place -> Gurugram passes right over Safdarjung Airport on a straight line
    r = plan_path(*HUBS["CP"], *HUBS["GGN"], (SAFDARJUNG,))
    assert _min_clearance(r["waypoints"], SAFDARJUNG) >= SAFDARJUNG.radius_km + 0.25
