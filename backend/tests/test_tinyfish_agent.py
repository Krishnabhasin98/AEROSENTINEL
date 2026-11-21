"""TinyFish Agent + Browser integration: METAR parsing, the agent-output guard, fusion and cross-check (no network)."""
import time

from app.services.tinyfish_agent_service import (
    TinyFishAgentService, metar_to_source_values, parse_metar,
)

IGI = "METAR VIDP 210700Z 09006KT 2700 HZ NSC 25/12 Q1019 BECMG 3000 HZ"
SFD = "METAR VIDD 210700Z 05007KT 3000 HZ NSC 27/14 Q1019 NOSIG"


def test_parse_metar_reads_drone_relevant_groups():
    p = parse_metar(IGI)
    assert p["icao"] == "VIDP" and p["obs_group"] == "210700Z"
    assert p["wind_dir_deg"] == 90 and p["wind_kt"] == 6 and p["gust_kt"] is None
    assert p["visibility_m"] == 2700          # current visibility, not the BECMG forecast part
    assert p["temperature_c"] == 25 and p["weather"] == "Haze"
    g = parse_metar("METAR VIDP 211130Z 28015G28KT 0800 FG M02/M03 Q1022")
    assert g["gust_kt"] == 28 and g["visibility_m"] == 800 and g["temperature_c"] == -2 and g["weather"] == "Fog"
    assert parse_metar("METAR VIDD 211200Z VRB02KT CAVOK 30/10 Q1012")["visibility_m"] == 10000


def test_airport_source_is_conservative():
    v = metar_to_source_values([parse_metar(IGI), parse_metar(SFD)])
    assert v["visibility_km"] == 2.7                      # worst airport visibility
    assert v["wind_speed_kmh"] == round(6.5 * 1.852, 1)   # mean wind, knots -> km/h
    assert v["temperature_c"] == 26.0 and v["condition"] == "Haze"


def test_agent_output_is_reparsed_and_wrong_numbers_are_overridden():
    svc = TinyFishAgentService()
    svc.run = {"run_id": "r1", "num_of_steps": 6}
    # The agent claims 9 km visibility, but its own raw METAR says 2700 m: our parse wins.
    svc._accept_result({"airports": [
        {"icao": "VIDP", "raw_metar": IGI, "wind_kt": 6, "visibility_m": 9000, "temperature_c": 25},
        {"icao": "VIDD", "raw_metar": SFD, "wind_kt": 7, "visibility_m": 3000, "temperature_c": 27},
        {"icao": "XXXX", "raw_metar": "not a metar"},
    ]})
    ap = svc.airport["airports"]
    assert [a["icao"] for a in ap] == ["VIDP", "VIDD"]   # junk row rejected
    assert ap[0]["visibility_m"] == 2700 and ap[0]["agent_fields_consistent"] is False
    assert ap[1]["agent_fields_consistent"] is True
    src = svc.weather_source()
    assert src["via"] == "TinyFish Agent" and src["values"]["visibility_km"] == 2.7


def test_browser_cross_check_and_staleness():
    svc = TinyFishAgentService()
    svc.run = {"run_id": "r1", "num_of_steps": 6}
    svc._accept_result({"airports": [{"icao": "VIDP", "raw_metar": IGI}, {"icao": "VIDD", "raw_metar": SFD}]})
    svc.evidence = {"at": time.time(), "raw": {
        "VIDP": "METAR VIDP 210730Z 09007KT 3000 HZ NSC 26/12 Q1019 NOSIG",   # newer half-hourly report
        "VIDD": SFD}}
    verdicts = {r["icao"]: r["verdict"] for r in svc.cross_check()}
    assert verdicts == {"VIDP": "NEWER_REPORT_CONSISTENT", "VIDD": "IDENTICAL"}
    svc.evidence["raw"]["VIDD"] = "METAR VIDD 210730Z 27030KT 0500 DS 30/10 Q1010"
    assert {r["icao"]: r["verdict"] for r in svc.cross_check()}["VIDD"] == "MISMATCH"
    svc.airport["at"] -= 2 * 3600                         # older than 1 h: no longer fed to the ML
    assert svc.weather_source() is None
