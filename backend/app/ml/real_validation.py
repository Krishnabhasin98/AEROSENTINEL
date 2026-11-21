"""
Validate the AEROSENTINEL battery pipeline on REAL delivery-drone flights.

Dataset: "Data Collected with Package Delivery Quadcopter Drone", Rodrigues et al.,
Carnegie Mellon University, KiltHub, doi:10.1184/R1/12683453 (CC BY 4.0); paper in
Scientific Data 8, 155 (2021). 209 DJI Matrice 100 flights with on-board wind sensor,
GNSS and battery voltage / current.

Not in the repo (41 MB). Download flights.zip and parameters.csv from the DOI above, then:

    python -m app.ml.real_validation <folder with flights.zip and parameters.csv>

What it does, per flight (take-off to landing):
  target   = battery energy used, V x I integrated over time, as % of a 4.5 Ah x 22.2 V pack
  features = what a planner knows or forecasts before take-off: route distance, payload,
             cruise speed, cruise altitude, headwind along the route, wind gustiness
  baseline = the planner's old rule: distance x rate x 1.2 (rate fitted on training folds)
  models   = the same HistGradientBoosting mean + P90 quantile models as the Delhi model
Evaluation is 5-fold cross-validation repeated 5 times, so every flight is predicted by
a model that never saw it. Results go to artifacts/real_validation.json.
"""
from __future__ import annotations

import csv
import io
import json
import math
import sys
import zipfile
from pathlib import Path

import numpy as np
from sklearn.ensemble import HistGradientBoostingRegressor
from sklearn.linear_model import LinearRegression
from sklearn.metrics import mean_absolute_error, r2_score
from sklearn.model_selection import KFold

PACK_WH = 4.5 * 22.2  # Matrice 100 standard TB47D pack, 4500 mAh
OUT = Path(__file__).parent / "artifacts" / "real_validation.json"
FEATURES = ["distance_km", "payload_kg", "cruise_speed_ms", "altitude_m", "headwind_ms", "gust_ms"]
LABELS = {"distance_km": "Route distance", "payload_kg": "Payload", "cruise_speed_ms": "Cruise speed",
          "altitude_m": "Cruise altitude", "headwind_ms": "Headwind", "gust_ms": "Wind gustiness"}


def _haversine_m(lat1, lon1, lat2, lon2):
    r = 6371000.0
    p1, p2 = np.radians(lat1), np.radians(lat2)
    dp, dl = p2 - p1, np.radians(lon2 - lon1)
    a = np.sin(dp / 2) ** 2 + np.cos(p1) * np.cos(p2) * np.sin(dl / 2) ** 2
    return 2 * r * np.arcsin(np.sqrt(a))


def flight_row(rows: list[dict], params: dict) -> dict | None:
    t = np.array([float(r["time"]) for r in rows])
    v = np.array([float(r["battery_voltage"]) for r in rows])
    i = np.abs(np.array([float(r["battery_current"]) for r in rows]))
    lon = np.array([float(r["position_x"]) for r in rows])
    lat = np.array([float(r["position_y"]) for r in rows])
    air = np.array([float(r["wind_speed"]) for r in rows])
    vx = np.array([float(r["velocity_x"]) for r in rows])
    vy = np.array([float(r["velocity_y"]) for r in rows])
    if len(t) < 50:
        return None
    energy_wh = float(np.trapezoid(v * i, t)) / 3600.0
    step = _haversine_m(lat[:-1], lon[:-1], lat[1:], lon[1:])
    step[step > 30] = 0.0                       # drop GNSS jumps
    dist_km = float(step.sum()) / 1000.0
    ground = np.hypot(vx, vy)
    cruise = ground > 0.6 * float(params["speed"])
    if cruise.sum() < 20 or dist_km < 0.1:
        return None
    # The anemometer measures airflow over the drone; minus ground speed = headwind along track
    headwind = float(np.mean(air[cruise] - ground[cruise]))
    gust = float(np.std(air[cruise]))
    return {
        "flight": int(params["flight"]),
        "distance_km": dist_km,
        "payload_kg": float(params["payload"]) / 1000.0,
        "cruise_speed_ms": float(params["speed"]),
        "altitude_m": float(params["altitude"]),
        "headwind_ms": headwind,
        "gust_ms": gust,
        "duration_s": float(t[-1] - t[0]),
        "energy_pct": 100.0 * energy_wh / PACK_WH,
    }


def load(folder: Path) -> list[dict]:
    params = {r["flight"]: r for r in csv.DictReader(open(folder / "parameters.csv", encoding="utf-8"))}
    out = []
    with zipfile.ZipFile(folder / "flights.zip") as z:
        for fid, p in params.items():
            # cruise flights only: routes R1-R7 with a fixed speed and altitude (no hover tests)
            if not p["route"].startswith("R") or float(p["speed"]) <= 0:
                continue
            try:
                float(p["altitude"])
            except ValueError:
                continue
            name = f"flights/{fid}.csv"
            if name not in z.namelist():
                continue
            rows = list(csv.DictReader(io.TextIOWrapper(z.open(name), encoding="utf-8")))
            fr = flight_row(rows, p)
            if fr:
                out.append(fr)
    return out


def evaluate(data: list[dict], repeats: int = 5, folds: int = 5) -> dict:
    X = np.array([[d[f] for f in FEATURES] for d in data])
    y = np.array([d["energy_pct"] for d in data])
    n = len(y)
    pred_ml = np.zeros((repeats, n))
    pred_p90 = np.zeros((repeats, n))
    pred_lin = np.zeros((repeats, n))
    pred_formula = np.zeros((repeats, n))
    pred_rate = np.zeros((repeats, n))
    imp = np.zeros(len(FEATURES))
    for rep in range(repeats):
        for tr, te in KFold(folds, shuffle=True, random_state=rep).split(X):
            m = HistGradientBoostingRegressor(max_iter=300, learning_rate=0.05, min_samples_leaf=8,
                                              max_leaf_nodes=15, l2_regularization=1.0, random_state=rep)
            m.fit(X[tr], y[tr])
            q = HistGradientBoostingRegressor(loss="quantile", quantile=0.9, max_iter=300, learning_rate=0.05,
                                              min_samples_leaf=8, max_leaf_nodes=15, random_state=rep)
            q.fit(X[tr], y[tr])
            lin = LinearRegression().fit(X[tr], y[tr])
            # the planner's rule: % per km fitted on training flights, times the 1.2 safety factor
            rate = float(np.sum(X[tr, 0] * y[tr]) / np.sum(X[tr, 0] ** 2))
            pred_ml[rep, te] = m.predict(X[te])
            pred_p90[rep, te] = q.predict(X[te])
            pred_lin[rep, te] = lin.predict(X[te])
            pred_rate[rep, te] = rate * X[te, 0]
            pred_formula[rep, te] = rate * X[te, 0] * 1.2
        from sklearn.inspection import permutation_importance
        full = HistGradientBoostingRegressor(max_iter=300, learning_rate=0.05, min_samples_leaf=8,
                                             max_leaf_nodes=15, l2_regularization=1.0, random_state=rep).fit(X, y)
        imp += permutation_importance(full, X, y, n_repeats=10, random_state=rep).importances_mean

    def stats(P):
        r2 = [r2_score(y, p) for p in P]
        mae = [mean_absolute_error(y, p) for p in P]
        return round(float(np.mean(r2)), 3), round(float(np.mean(mae)), 2)

    def under(P):  # plan short of the real use by more than 2 battery points
        return round(float(np.mean([np.mean(p < y - 2.0) for p in P]) * 100), 1)

    ml_r2, ml_mae = stats(pred_ml)
    lin_r2, lin_mae = stats(pred_lin)
    rate_r2, rate_mae = stats(pred_rate)
    imp = np.clip(imp / repeats, 0, None)
    imp = imp / imp.sum() if imp.sum() > 0 else imp
    return {
        "dataset": "CMU package-delivery quadcopter (DJI Matrice 100), Rodrigues et al. 2021, doi:10.1184/R1/12683453, CC BY 4.0",
        "flights": n,
        "protocol": f"{folds}-fold cross-validation x {repeats} repeats; every flight predicted by a model that never saw it",
        "target": "battery energy used per flight, % of a 4.5 Ah x 22.2 V pack (V x I integrated)",
        "energy_pct_range": [round(float(y.min()), 1), round(float(y.max()), 1)],
        "energy_pct_mean": round(float(y.mean()), 1),
        "distance_km_range": [round(float(X[:, 0].min()), 2), round(float(X[:, 0].max()), 2)],
        "ml": {"r2": ml_r2, "mae_pct": ml_mae},
        "linear": {"r2": lin_r2, "mae_pct": lin_mae},
        "distance_rule": {"r2": rate_r2, "mae_pct": rate_mae, "note": "distance x fitted rate, no safety factor"},
        "underbudget_pct": {"ml_p90": under(pred_p90), "formula_x1_2": under(pred_formula), "distance_rule": under(pred_rate)},
        "p90_mean_margin_pct": round(float(np.mean(pred_p90 - y)), 2),
        "formula_mean_margin_pct": round(float(np.mean(pred_formula - y)), 2),
        "feature_importance": sorted(
            [{"feature": f, "label": LABELS[f], "importance": round(float(v), 4)} for f, v in zip(FEATURES, imp)],
            key=lambda r: -r["importance"]),
    }


def main():
    folder = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(".")
    data = load(folder)
    res = evaluate(data)
    OUT.write_text(json.dumps(res, indent=2), encoding="utf-8")
    print(json.dumps(res, indent=2))


if __name__ == "__main__":
    main()
