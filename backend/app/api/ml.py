from typing import Dict, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.db.database import get_db
from app.ml import model as ml_model
from app.ml.dataset import FEATURES
from app.models.depot import Depot
from app.models.drone import Drone
from app.services.ml_service import route_features
from app.services.route_service import airspace_zones, generate_flight_corridor_waypoints, haversine_distance_km
from app.services.tinyfish_service import tinyfish_service

router = APIRouter(prefix="/ml", tags=["AI/ML Risk Engine"])


class PredictRequest(BaseModel):
    features: Dict[str, float] = Field(default_factory=dict)


def _route(db: Session, o: Depot, d: Depot):
    wps = generate_flight_corridor_waypoints(o.latitude, o.longitude, d.latitude, d.longitude, zones=airspace_zones(db))
    dist = sum(haversine_distance_km(wps[i][0], wps[i][1], wps[i + 1][0], wps[i + 1][1]) for i in range(len(wps) - 1))
    return wps, round(dist, 2)


@router.get("/status")
def ml_status():
    """Model card: algorithms, hold-out metrics, feature importance, feature specs."""
    return {"model_card": ml_model.model_card(), "weather_cached": tinyfish_service.cached_weather() is not None}


@router.post("/predict")
def ml_predict(req: PredictRequest):
    unknown = [k for k in req.features if k not in FEATURES]
    if unknown:
        raise HTTPException(status_code=400, detail=f"Unknown features: {unknown}")
    return ml_model.predict(req.features, explain=True)


@router.get("/live-context")
async def ml_live_context(
    origin_depot_id: Optional[int] = None,
    destination_depot_id: Optional[int] = None,
    drone_id: Optional[int] = None,
    payload_kg: float = 2.0,
    db: Session = Depends(get_db),
):
    """TinyFish reads live Delhi weather from the web -> features -> ML prediction for a real route."""
    weather = await tinyfish_service.get_live_weather()
    depots = db.query(Depot).order_by(Depot.id).all()
    if len(depots) < 2:
        raise HTTPException(status_code=400, detail="Need at least two depots")
    o = next((x for x in depots if x.id == origin_depot_id), depots[0])
    d = next((x for x in depots if x.id == destination_depot_id and x.id != o.id), None) \
        or next(x for x in depots if x.id != o.id)
    drone = (db.query(Drone).filter(Drone.id == drone_id).first() if drone_id else None) \
        or db.query(Drone).order_by(Drone.id).first()
    if not drone:
        raise HTTPException(status_code=400, detail="No drones available")
    wps, dist = _route(db, o, d)
    built = route_features(db, wps, dist, drone, weather, max(0.0, min(payload_kg, 5.0)))
    pred = ml_model.predict(built["features"], explain=True)
    return {
        "weather": weather,
        "route": {"origin": o.name, "destination": d.name, "origin_depot_id": o.id,
                  "destination_depot_id": d.id, "distance_km": dist, "drone_code": drone.drone_code},
        "features": built["features"],
        "context": built["context"],
        "prediction": pred,
    }


@router.get("/route-board")
async def ml_route_board(payload_kg: float = 2.0, db: Session = Depends(get_db)):
    """Scores every depot-to-depot corridor right now with live weather, riskiest first."""
    weather = await tinyfish_service.get_live_weather()
    depots = db.query(Depot).order_by(Depot.id).all()
    drone = db.query(Drone).order_by(Drone.id).first()
    if not drone or len(depots) < 2:
        return {"weather_live": weather.get("live", False), "routes": []}
    rows = []
    for o in depots:
        for d in depots:
            if o.id == d.id:
                continue
            wps, dist = _route(db, o, d)
            built = route_features(db, wps, dist, drone, weather, payload_kg)
            pred = ml_model.predict(built["features"], explain=True)
            top = pred["risk_drivers"][0] if pred["risk_drivers"] else None
            rows.append({
                "origin": o.name, "destination": d.name,
                "origin_depot_id": o.id, "destination_depot_id": d.id,
                "distance_km": dist,
                "battery_pct": pred["battery_pct"], "battery_p90_pct": pred["battery_p90_pct"],
                "formula_battery_pct": pred["formula_battery_pct"],
                "risk_score": pred["risk_score"], "risk_level": pred["risk_level"],
                "top_driver": f"{top['label']} {top['display']} (+{top['risk_delta_pts']} pts)" if top else None,
                "wind_rel_angle_deg": built["features"]["wind_rel_angle_deg"],
            })
    rows.sort(key=lambda r: -r["risk_score"])
    return {"weather_live": weather.get("live", False), "condition": weather["fused"].get("condition"), "routes": rows}
