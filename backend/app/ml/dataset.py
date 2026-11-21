"""
Physics-informed synthetic flight dataset for Delhi NCR delivery drones.

Real fleet logs do not exist yet for an MVP, so we generate flights from a
documented flight-energy model plus a disruption hazard model, add sensor /
operational noise, and let the ML models learn the (non-linear, interacting)
relationships back from the samples. When real telemetry arrives, the same
training pipeline is re-run on logged flights instead of these samples.
"""
from __future__ import annotations

import numpy as np

# name, label, unit, min, max, calm reference value (used for explanations)
FEATURE_SPECS = [
    ("distance_km", "Route distance", "km", 1.0, 40.0, None),
    ("payload_kg", "Payload", "kg", 0.0, 5.0, 2.0),
    ("wind_speed_kmh", "Wind speed", "km/h", 0.0, 45.0, 5.0),
    ("wind_rel_angle_deg", "Wind angle vs route (0=headwind)", "deg", 0.0, 180.0, 90.0),
    ("gust_kmh", "Wind gusts", "km/h", 0.0, 70.0, 8.0),
    ("temperature_c", "Temperature", "°C", 0.0, 48.0, 25.0),
    ("visibility_km", "Visibility", "km", 0.2, 10.0, 10.0),
    ("bird_activity", "Bird activity index", "0-1", 0.0, 1.0, 0.1),
    ("traffic_density", "Corridor traffic index", "0-150", 0.0, 150.0, 10.0),
    ("hazard_proximity_km", "Nearest hazard zone", "km", 0.0, 10.0, 10.0),
    ("hour", "Hour of day (IST)", "h", 0.0, 23.0, 12.0),
    ("battery_health_pct", "Battery health", "%", 60.0, 100.0, 100.0),
]
FEATURES = [f[0] for f in FEATURE_SPECS]

# Nominal pack: 1.8 kWh, 0.035 kWh/km at 60 km/h -> 1.944 % per km
NOMINAL_PCT_PER_KM = 0.035 / 1.8 * 100.0
CRUISE_AIRSPEED_KMH = 60.0


def formula_battery_pct(distance_km):
    """The old rule-of-thumb used by the planner: distance x rate x 1.2 safety."""
    return np.asarray(distance_km) * NOMINAL_PCT_PER_KM * 1.2


def battery_physics(X: np.ndarray) -> np.ndarray:
    d, pay, w, ang, g, t, vis, bird, traf, haz, hour, health = X.T
    head = w * np.cos(np.radians(ang))            # +ve = headwind
    cross = np.abs(w * np.sin(np.radians(ang)))
    ground = np.clip(CRUISE_AIRSPEED_KMH - head, 22.0, 90.0)
    # hazard avoidance detour lengthens short-proximity routes
    d_eff = d * (1.0 + 0.06 * np.exp(-haz / 0.8))
    hours = d_eff / ground
    power_pct_per_h = (NOMINAL_PCT_PER_KM * CRUISE_AIRSPEED_KMH
                       * (1.0 + 0.09 * (pay - 2.0))
                       * (1.0 + 0.004 * cross)
                       * (1.0 + 0.006 * np.clip(g - w, 0, None)))
    capacity = (1.0 - 0.013 * np.clip(15.0 - t, 0, None) - 0.006 * np.clip(t - 38.0, 0, None))
    capacity *= health / 100.0
    takeoff_landing = 3.0 * (1.0 + 0.08 * pay)
    return (power_pct_per_h * hours + takeoff_landing) / capacity


def disruption_logit(X: np.ndarray) -> np.ndarray:
    d, pay, w, ang, g, t, vis, bird, traf, haz, hour, health = X.T
    dawn_dusk = ((hour >= 5) & (hour <= 8)) | ((hour >= 17) & (hour <= 19))
    night = (hour < 5) | (hour >= 21)
    return (-5.9
            + 0.035 * w
            + 0.075 * np.clip(g - 20.0, 0, None)
            + 0.004 * w * pay
            + 2.4 * bird * np.where(dawn_dusk, 1.5, 0.8)
            + 0.015 * traf
            + 2.0 * np.exp(-haz / 0.8)
            + 1.6 * np.clip((3.0 - vis) / 3.0, 0, None)
            + 0.03 * np.clip(d - 15.0, 0, None)
            + 0.05 * np.clip(t - 40.0, 0, None) + 0.04 * np.clip(5.0 - t, 0, None)
            + 0.5 * night
            + 0.025 * (100.0 - health)
            + 0.10 * pay)


def sample_features(n: int, rng: np.random.Generator) -> np.ndarray:
    d = rng.uniform(1.0, 40.0, n)
    pay = rng.uniform(0.0, 5.0, n)
    w = np.clip(rng.gamma(2.2, 4.8, n), 0, 45)
    ang = rng.uniform(0, 180, n)
    g = np.clip(w + rng.gamma(1.8, 4.5, n), 0, 70)
    t = rng.uniform(2.0, 47.0, n)
    fog = rng.random(n) < 0.3
    vis = np.where(fog, np.clip(rng.lognormal(0.0, 0.7, n), 0.2, 10), rng.uniform(3.0, 10.0, n))
    bird = rng.beta(1.5, 3.0, n)
    traf = np.clip(rng.gamma(2.0, 18.0, n), 0, 150)
    haz = np.clip(rng.exponential(3.0, n), 0, 10)
    hour = rng.integers(0, 24, n).astype(float)
    health = rng.uniform(62.0, 100.0, n)
    return np.column_stack([d, pay, w, ang, g, t, vis, bird, traf, haz, hour, health])


def generate(n: int = 60000, seed: int = 42):
    rng = np.random.default_rng(seed)
    X = sample_features(n, rng)
    y_batt = battery_physics(X) * rng.lognormal(0.0, 0.045, n)      # sensor / ops noise
    p = 1.0 / (1.0 + np.exp(-disruption_logit(X)))
    y_disr = (rng.random(n) < p).astype(int)
    return X, y_batt, y_disr
