from app.ml import model as ml_model
from app.services.ml_service import wind_relative_angle
from app.services.tinyfish_service import _parse_open_meteo, _parse_timeanddate, _parse_wttr

CALM = {"distance_km": 15, "payload_kg": 2, "wind_speed_kmh": 5, "wind_rel_angle_deg": 90, "gust_kmh": 8,
        "temperature_c": 25, "visibility_km": 10, "bird_activity": 0.1, "traffic_density": 10,
        "hazard_proximity_km": 10, "hour": 12, "battery_health_pct": 100}


def test_model_card_quality():
    card = ml_model.model_card()
    b, r = card["battery_model"], card["risk_model"]
    assert b["r2"] > 0.95
    assert b["mae_pct"] < b["formula_mae_pct"]
    assert b["p90_underestimate_rate_pct"] < b["formula_underestimate_rate_pct"]
    assert r["roc_auc"] > 0.7
    assert len(b["feature_importance"]) == 12


def test_headwind_and_storm_increase_predictions():
    calm = ml_model.predict(CALM)
    headwind = ml_model.predict({**CALM, "wind_speed_kmh": 30, "wind_rel_angle_deg": 0, "gust_kmh": 45})
    tailwind = ml_model.predict({**CALM, "wind_speed_kmh": 30, "wind_rel_angle_deg": 180, "gust_kmh": 45})
    assert headwind["battery_pct"] > calm["battery_pct"] + 3
    assert tailwind["battery_pct"] < headwind["battery_pct"]
    assert headwind["risk_score"] > calm["risk_score"]
    assert headwind["battery_p90_pct"] >= headwind["battery_pct"]
    assert any(d["feature"] == "gust_kmh" for d in headwind["risk_drivers"])


def test_fog_and_birds_raise_risk():
    calm = ml_model.predict(CALM)
    bad = ml_model.predict({**CALM, "visibility_km": 0.5, "bird_activity": 0.9, "hour": 6})
    assert bad["risk_score"] > calm["risk_score"] + 10


def test_wind_relative_angle():
    assert wind_relative_angle(90, 90) == 0       # flying east into an easterly wind = headwind
    assert wind_relative_angle(90, 270) == 180    # tailwind
    assert wind_relative_angle(0, 90) == 90


def test_weather_parsers():
    assert _parse_wttr('{"current\\_condition": [{"temp\\_C": "16", "windspeedKmph": "4", "winddirDegree": "307", '
                       '"visibility": "6", "humidity": "61", "weatherDesc": [{"value": "Haze"}]}]}') == {
        "temperature_c": 16.0, "wind_speed_kmh": 4.0, "wind_dir_deg": 307.0, "visibility_km": 6.0,
        "humidity_pct": 61.0, "condition": "Haze"}
    om = _parse_open_meteo('```\n{"current": {"temperature_2m": 18.1, "wind_speed_10m": 4.8, "wind_direction_10m": 103,'
                           ' "wind_gusts_10m": 7.2, "visibility": 6980.0, "relative_humidity_2m": 72}}\n```')
    assert om["gust_kmh"] == 7.2 and om["visibility_km"] == 6.98
    td = _parse_timeanddate("Now |  | 64 °F |  | Fog. |  | Wind: No wind | Visibility: | 1 mi | Humidity: | 86%")
    assert td["condition"] == "Fog" and td["wind_speed_kmh"] == 0.0 and td["visibility_km"] == 1.6


def test_real_flight_validation_in_model_card():
    import pytest
    if not ml_model.REAL_PATH.exists():
        pytest.skip("run app.ml.real_validation on the CMU dataset first")
    rv = ml_model.model_card()["real_validation"]
    assert rv["flights"] >= 150
    # ML must beat the distance rule on real flights, and the P90 budget must be safer than the formula
    assert rv["ml"]["r2"] > rv["distance_rule"]["r2"]
    assert rv["ml"]["mae_pct"] < rv["distance_rule"]["mae_pct"]
    assert rv["underbudget_pct"]["ml_p90"] < rv["underbudget_pct"]["formula_x1_2"]
