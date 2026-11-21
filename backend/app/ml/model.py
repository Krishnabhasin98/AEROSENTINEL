"""
Training + inference for the two AeroSentinel models:

  * BatteryNet  - HistGradientBoostingRegressor  -> battery % a flight will consume
  * RiskNet     - HistGradientBoostingClassifier -> probability the flight is disrupted
                  (abort / emergency landing / near-miss)

Run `python -m app.ml.model` from backend/ to retrain. Artifacts live in app/ml/artifacts.
"""
from __future__ import annotations

import json
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

import joblib
import numpy as np

from app.ml import dataset as ds

ART_DIR = Path(__file__).resolve().parent / "artifacts"
BATT_PATH = ART_DIR / "battery_model.joblib"
BATT90_PATH = ART_DIR / "battery_p90_model.joblib"
RISK_PATH = ART_DIR / "risk_model.joblib"
META_PATH = ART_DIR / "model_card.json"
MODEL_VERSION = "1.0.0"

_lock = threading.Lock()
_models: Dict[str, Any] = {}


def train(n_samples: int = 60000, seed: int = 42) -> Dict[str, Any]:
    from sklearn.ensemble import HistGradientBoostingClassifier, HistGradientBoostingRegressor
    from sklearn.inspection import permutation_importance
    from sklearn.metrics import (brier_score_loss, mean_absolute_error, r2_score,
                                 roc_auc_score)
    from sklearn.model_selection import train_test_split

    t0 = time.time()
    X, y_b, y_r = ds.generate(n_samples, seed)
    Xtr, Xte, ybtr, ybte, yrtr, yrte = train_test_split(X, y_b, y_r, test_size=0.2, random_state=seed)

    batt = HistGradientBoostingRegressor(max_iter=400, learning_rate=0.08, max_leaf_nodes=31,
                                         l2_regularization=0.1, random_state=seed)
    batt.fit(Xtr, ybtr)
    batt90 = HistGradientBoostingRegressor(loss="quantile", quantile=0.9, max_iter=400, learning_rate=0.08,
                                           max_leaf_nodes=31, l2_regularization=0.1, random_state=seed)
    batt90.fit(Xtr, ybtr)
    risk = HistGradientBoostingClassifier(max_iter=300, learning_rate=0.05, max_leaf_nodes=31,
                                          l2_regularization=0.5, random_state=seed)
    risk.fit(Xtr, yrtr)

    pb = batt.predict(Xte)
    pb90 = batt90.predict(Xte)
    pr = risk.predict_proba(Xte)[:, 1]
    formula = ds.formula_battery_pct(Xte[:, 0])

    sub = slice(0, 5000)
    imp_b = permutation_importance(batt, Xte[sub], ybte[sub], n_repeats=3, random_state=seed,
                                   scoring="neg_mean_absolute_error")
    imp_r = permutation_importance(risk, Xte[sub], yrte[sub], n_repeats=3, random_state=seed,
                                   scoring="roc_auc")

    def _imp(res):
        v = np.clip(res.importances_mean, 0, None)
        v = v / v.sum() if v.sum() > 0 else v
        return sorted(({"feature": f, "label": s[1], "importance": round(float(x), 4)}
                       for f, s, x in zip(ds.FEATURES, ds.FEATURE_SPECS, v)),
                      key=lambda r: -r["importance"])

    # under-estimating battery is the dangerous error
    under_ml = float(np.mean(pb < ybte - 2.0) * 100)
    under_formula = float(np.mean(formula < ybte - 2.0) * 100)
    under_p90 = float(np.mean(pb90 < ybte - 2.0) * 100)
    p90_coverage = float(np.mean(ybte <= pb90) * 100)

    card = {
        "version": MODEL_VERSION,
        "trained_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "train_seconds": round(time.time() - t0, 1),
        "samples": {"total": int(n_samples), "train": int(len(Xtr)), "test": int(len(Xte))},
        "dataset": "Physics-informed synthetic Delhi NCR flights (energy model + disruption hazard model + noise)",
        "features": [{"name": n, "label": l, "unit": u, "min": lo, "max": hi, "reference": ref}
                     for n, l, u, lo, hi, ref in ds.FEATURE_SPECS],
        "battery_model": {
            "algorithm": "Gradient Boosted Trees (HistGradientBoostingRegressor, 400 trees)",
            "target": "Battery % consumed by the flight",
            "r2": round(float(r2_score(ybte, pb)), 4),
            "mae_pct": round(float(mean_absolute_error(ybte, pb)), 3),
            "formula_mae_pct": round(float(mean_absolute_error(ybte, formula)), 3),
            "formula_r2": round(float(r2_score(ybte, formula)), 4),
            "underestimate_rate_pct": round(under_ml, 2),
            "formula_underestimate_rate_pct": round(under_formula, 2),
            "p90_underestimate_rate_pct": round(under_p90, 2),
            "p90_coverage_pct": round(p90_coverage, 2),
            "p90_algorithm": "Quantile Gradient Boosting (q=0.90) - conservative upper bound used for dispatch",
            "feature_importance": _imp(imp_b),
        },
        "risk_model": {
            "algorithm": "Gradient Boosted Trees (HistGradientBoostingClassifier, 300 trees)",
            "target": "Probability of mission disruption (abort / emergency landing / near-miss)",
            "roc_auc": round(float(roc_auc_score(yrte, pr)), 4),
            "brier": round(float(brier_score_loss(yrte, pr)), 4),
            "base_rate_pct": round(float(yrte.mean() * 100), 2),
            "feature_importance": _imp(imp_r),
        },
    }

    ART_DIR.mkdir(parents=True, exist_ok=True)
    joblib.dump(batt, BATT_PATH, compress=3)
    joblib.dump(batt90, BATT90_PATH, compress=3)
    joblib.dump(risk, RISK_PATH, compress=3)
    META_PATH.write_text(json.dumps(card, indent=2), encoding="utf-8")
    with _lock:
        _models.clear()
        _models.update(batt=batt, batt90=batt90, risk=risk, card=card)
    return card


def _ensure_loaded() -> Dict[str, Any]:
    with _lock:
        if _models:
            return _models
        if all(p.exists() for p in (BATT_PATH, BATT90_PATH, RISK_PATH, META_PATH)):
            _models.update(batt=joblib.load(BATT_PATH), batt90=joblib.load(BATT90_PATH),
                           risk=joblib.load(RISK_PATH),
                           card=json.loads(META_PATH.read_text(encoding="utf-8")))
            return _models
    train()
    return _models


REAL_PATH = ART_DIR / "real_validation.json"


def model_card() -> Dict[str, Any]:
    card = dict(_ensure_loaded()["card"])
    # Same pipeline re-trained and cross-validated on real CMU delivery-drone flights (app/ml/real_validation.py)
    if REAL_PATH.exists():
        card["real_validation"] = json.loads(REAL_PATH.read_text(encoding="utf-8"))
    return card


def _vector(features: Dict[str, float]) -> np.ndarray:
    row = []
    for name, _label, _unit, lo, hi, ref in ds.FEATURE_SPECS:
        v = features.get(name, ref if ref is not None else lo)
        row.append(float(np.clip(float(v), lo, hi)))
    return np.array([row])


def _risk_level(score: float) -> str:
    if score >= 60:
        return "CRITICAL"
    if score >= 35:
        return "HIGH"
    if score >= 15:
        return "MEDIUM"
    return "LOW"


def _describe(name: str, value: float) -> str:
    spec = next(s for s in ds.FEATURE_SPECS if s[0] == name)
    if name == "wind_rel_angle_deg":
        kind = "headwind" if value < 60 else "tailwind" if value > 120 else "crosswind"
        return f"{kind} ({value:.0f}°)"
    if name == "hazard_proximity_km" and value < 0.05:
        return "route crosses a hazard buffer"
    if name == "hour":
        return f"{int(value):02d}:00 IST"
    if name in ("bird_activity",):
        return f"{value:.2f}"
    return f"{value:.1f} {spec[2]}"


def predict(features: Dict[str, float], explain: bool = True) -> Dict[str, Any]:
    m = _ensure_loaded()
    x = _vector(features)
    batt = float(m["batt"].predict(x)[0])
    batt90 = max(batt, float(m["batt90"].predict(x)[0]))
    prob = float(m["risk"].predict_proba(x)[:, 1][0])
    formula = float(ds.formula_battery_pct(x[0, 0]))
    out: Dict[str, Any] = {
        "model_version": m["card"]["version"],
        "inputs": {n: round(float(v), 3) for n, v in zip(ds.FEATURES, x[0])},
        "battery_pct": round(batt, 1),
        "battery_p90_pct": round(batt90, 1),
        "formula_battery_pct": round(formula, 1),
        "disruption_probability": round(prob, 4),
        "risk_score": round(prob * 100.0, 1),
        "risk_level": _risk_level(prob * 100.0),
    }
    if explain:
        # Counterfactual attribution: how much does each condition move the prediction
        # versus a calm-day reference value for that one feature?
        rows, idx = [], []
        for i, (name, _l, _u, _lo, _hi, ref) in enumerate(ds.FEATURE_SPECS):
            if ref is None or abs(x[0, i] - ref) < 0.03 * (ds.FEATURE_SPECS[i][4] - ds.FEATURE_SPECS[i][3]):
                continue
            xr = x.copy()
            xr[0, i] = ref
            rows.append(xr[0])
            idx.append(i)
        drivers: List[Dict[str, Any]] = []
        if rows:
            R = np.array(rows)
            pb = m["batt"].predict(R)
            pr = m["risk"].predict_proba(R)[:, 1]
            for k, i in enumerate(idx):
                name, label = ds.FEATURE_SPECS[i][0], ds.FEATURE_SPECS[i][1]
                drivers.append({
                    "feature": name,
                    "label": label,
                    "value": round(float(x[0, i]), 2),
                    "display": _describe(name, float(x[0, i])),
                    "battery_delta_pct": round(batt - float(pb[k]), 2),
                    "risk_delta_pts": round((prob - float(pr[k])) * 100.0, 2),
                })
        out["risk_drivers"] = sorted([d for d in drivers if abs(d["risk_delta_pts"]) >= 0.3],
                                     key=lambda d: -abs(d["risk_delta_pts"]))[:6]
        out["battery_drivers"] = sorted([d for d in drivers if abs(d["battery_delta_pct"]) >= 0.2],
                                        key=lambda d: -abs(d["battery_delta_pct"]))[:6]
    return out


if __name__ == "__main__":
    card = train()
    print(json.dumps({k: card[k] for k in ("train_seconds", "samples")}, indent=2))
    for k in ("battery_model", "risk_model"):
        print(k, {a: b for a, b in card[k].items() if a != "feature_importance"})
        print("  top:", [(r["feature"], r["importance"]) for r in card[k]["feature_importance"][:5]])
