"""
Glue between live operations data and the trained ML models.

Builds the 12-feature vector for a concrete route from:
  * the route geometry (distance, bearing)          -> distance_km, wind_rel_angle_deg
  * TinyFish live web weather (3 fused sources)      -> wind, gusts, temperature, visibility
  * airspace observations in the DB                  -> bird_activity, hazard_proximity_km
  * live fleet telemetry                             -> traffic_density
  * the drone record                                 -> battery_health_pct
  * the clock (IST)                                  -> hour
"""
from __future__ import annotations

import datetime
import math
from typing import Any, Dict, List, Optional, Sequence

from sqlalchemy.orm import Session

from app.ml import model as ml_model
from app.models.airspace import AirspaceObservation
from app.models.drone import Drone
from app.services.tinyfish_service import WEATHER_BASELINE

IST = datetime.timezone(datetime.timedelta(hours=5, minutes=30))
SEVERITY_WEIGHT = {"LOW": 0.3, "MEDIUM": 0.55, "HIGH": 0.8, "CRITICAL": 1.0}


def _hav(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    x = math.sin(dl) * math.cos(p2)
    y = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(x, y)) + 360.0) % 360.0


def wind_relative_angle(route_bearing: float, wind_from_deg: float) -> float:
    """0 = pure headwind (flying into where the wind comes from), 180 = pure tailwind."""
    diff = abs((route_bearing - wind_from_deg + 180.0) % 360.0 - 180.0)
    return round(diff, 1)


def weather_snapshot(weather: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    if weather and weather.get("fused"):
        return {**WEATHER_BASELINE, **weather["fused"], "_live": bool(weather.get("live"))}
    return {**WEATHER_BASELINE, "_live": False}


def route_features(
    db: Session,
    waypoints: Sequence[Sequence[float]],
    distance_km: float,
    drone: Drone,
    weather: Optional[Dict[str, Any]] = None,
    payload_kg: float = 2.0,
    now: Optional[datetime.datetime] = None,
) -> Dict[str, Any]:
    wx = weather_snapshot(weather)
    o, d = waypoints[0], waypoints[-1]
    brg = bearing_deg(o[0], o[1], d[0], d[1])

    bird, hazard_km = 0.08, 10.0
    bird_src: List[str] = []
    for obs in db.query(AirspaceObservation).all():
        dist = min(_hav(wp[0], wp[1], obs.latitude, obs.longitude) for wp in waypoints)
        edge = max(dist - (obs.radius_m or 0) / 1000.0, 0.0)
        if obs.category == "BIRD_HOTSPOT":
            w = SEVERITY_WEIGHT.get((obs.severity or "MEDIUM").upper(), 0.5) * math.exp(-edge / 1.5)
            if w > 0.15:
                bird_src.append(obs.name)
            bird = max(bird, w)
        else:
            hazard_km = min(hazard_km, edge)

    in_flight_near = 0
    for dr in db.query(Drone).filter(Drone.status == "IN_FLIGHT").all():
        if dr.id == drone.id:
            continue
        if min(_hav(wp[0], wp[1], dr.latitude, dr.longitude) for wp in waypoints[::3]) < 2.0:
            in_flight_near += 1
    traffic = min(10.0 + 15.0 * in_flight_near, 150.0)

    now = now or datetime.datetime.now(IST)
    feats = {
        "distance_km": round(distance_km, 2),
        "payload_kg": payload_kg,
        "wind_speed_kmh": float(wx["wind_speed_kmh"]),
        "wind_rel_angle_deg": wind_relative_angle(brg, float(wx["wind_dir_deg"])),
        "gust_kmh": float(wx["gust_kmh"]),
        "temperature_c": float(wx["temperature_c"]),
        "visibility_km": float(wx["visibility_km"]),
        "bird_activity": round(min(bird, 1.0), 3),
        "traffic_density": traffic,
        "hazard_proximity_km": round(hazard_km, 2),
        "hour": float(now.astimezone(IST).hour),
        "battery_health_pct": float(drone.health_pct or 98.0),
    }
    context = {
        "route_bearing_deg": round(brg, 1),
        "weather_live": wx["_live"],
        "weather_condition": wx.get("condition"),
        "bird_hotspots_near_route": bird_src,
        "in_flight_drones_near_route": in_flight_near,
    }
    return {"features": feats, "context": context}


def assess_route(db: Session, waypoints, distance_km: float, drone: Drone,
                 weather: Optional[Dict[str, Any]] = None, payload_kg: float = 2.0) -> Dict[str, Any]:
    built = route_features(db, waypoints, distance_km, drone, weather, payload_kg)
    pred = ml_model.predict(built["features"], explain=True)
    pred["context"] = built["context"]
    return pred
