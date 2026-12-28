"""
TinyFish.ai Integration Service for AeroSentinel
Provides live web retrieval & autonomous agent intelligence for:
- DGCA Drone Regulations 2021/2023 & DigitalSky Airspace Zoning
- Real-time IMD Weather Advisories (Wind gusts, visibility, rain radar)
- Delhi NCR Drone Traffic, Air Corridor Density & NOTAM warnings
- Natural language query answering for UAV operators
"""

import json
import logging
import re
import statistics
import time
from typing import Dict, Any, List, Optional, Tuple
from urllib.parse import urlparse
import httpx
from app.core.config import settings

logger = logging.getLogger("aerosentinel.tinyfish")

FALLBACK_DGCA_RULES = [
    {
        "id": "DGCA-RULE-01",
        "title": "Airspace Zoning Classification (DigitalSky 2.0)",
        "category": "AIRSPACE_ZONING",
        "status": "ACTIVE",
        "summary": "Green Zone: Up to 400 ft (120 m) requires no flight permission for micro/small drones. Yellow Zone: 8-12 km from operational airport perimeter requires ATC clearance. Red Zone: Strictly no-fly without Central Government approval.",
        "effective_date": "Updated 2024",
        "source": "DGCA Drone Rules 2021 (Amended 2023)",
        "max_altitude_m": 120,
        "impact_level": "CRITICAL"
    },
    {
        "id": "DGCA-RULE-02",
        "title": "Mandatory NPNT & DigitalSky Remote Pilot Logs",
        "category": "COMPLIANCE",
        "status": "ENFORCED",
        "summary": "All autonomous depots and fleet units above 250g must log telemetry heartbeats and maintain geo-fencing fail-safes with DigitalSky server endpoints.",
        "effective_date": "Mandatory across India",
        "source": "Ministry of Civil Aviation (MoCA)",
        "max_altitude_m": 120,
        "impact_level": "HIGH"
    },
    {
        "id": "DGCA-RULE-03",
        "title": "Micro & Small Drone Operations Near Populated Corridors",
        "category": "OPERATIONAL_SAFETY",
        "status": "ACTIVE",
        "summary": "Commercial payload flights in NCR designated logistics corridors must preserve minimum 50m lateral distance from high-voltage transmission pylons and rail corridors.",
        "effective_date": "Active",
        "source": "DGCA Circular CAR Series X",
        "max_altitude_m": 60,
        "impact_level": "MEDIUM"
    }
]

FALLBACK_WEATHER_ADVISORIES = [
    {
        "id": "WX-DELHI-01",
        "station": "Delhi Safdarjung (VIDD) / IGI (VIDP)",
        "severity": "WARNING",
        "alert_type": "WIND_GUST_CONVERGENCE",
        "headline": "Surface Wind Gusts Exceeding 32 km/h in West Delhi / Dwarka",
        "details": "Localized thermal updrafts detected between 14:00 - 18:30 IST. Micro-UAVs advised to increase battery reserve buffer to 25% due to headwind drag.",
        "recommended_action": "Restrict lightweight payload transits along Dwarka-Gurugram corridor.",
        "valid_until": "Today, 19:00 IST",
        "grounding_recommended": False
    },
    {
        "id": "WX-DELHI-02",
        "station": "East Delhi / Yamuna Floodplain Corridor",
        "severity": "INFO",
        "alert_type": "VISIBILITY_INDEX",
        "headline": "Optical Visibility Good (4,500m), Humidity 48%",
        "details": "Optimal conditions for optical camera reconnaissance swarms. Thermal sensors operating with nominal contrast.",
        "recommended_action": "All survey flights cleared for nominal cruise altitudes.",
        "valid_until": "Today, 22:00 IST",
        "grounding_recommended": False
    }
]

FALLBACK_TRAFFIC_ANALYSIS = {
    "airspace_status": "MODERATE_DENSITY",
    "active_commercial_corridors": 6,
    "delhi_ncr_congestion_index": 42.5,
    "notam_alerts": [
        {
            "code": "NOTAM-DEL-2401",
            "corridor": "VVIP Airspace Envelope (Central Delhi / Rajpath)",
            "restriction": "Red Zone buffer permanently active up to 1000m AGL. Absolute autonomous drone lockout.",
            "status": "RESTRICTED"
        },
        {
            "code": "NOTAM-DEL-2402",
            "corridor": "Gurugram Cyber City Expressway Drone Path",
            "restriction": "High drone logistics traffic reported between 16:00 and 19:00. Maintain 30m altitude separation.",
            "status": "CAUTION"
        }
    ],
    "recommendation": "Delhi NCR Green Zone logistics lanes fully operational. Avoid South-West Dwarka approach during peak IGI airport civilian departure banks."
}

# Domains treated as authoritative for regulatory / meteorological data
TRUSTED_GOV_SUFFIXES = (".gov.in", ".nic.in")
DGCA_DOMAINS = "dgca.gov.in,digitalsky.dgca.gov.in,civilaviation.gov.in,pib.gov.in,egazette.gov.in"

WARNING_TERMS = ("thunderstorm", "squall", "gust", "dust storm", "heavy rain", "dense fog", "hail", "orange alert", "red alert", "cyclone")
RESTRICTION_TERMS = ("no-fly", "no fly", "ban", "prohibit", "restricted", "red zone", "notam", "temporary flight restriction")


def _host(url: str) -> str:
    try:
        return (urlparse(url).hostname or "").lower()
    except Exception:
        return ""


def _is_trusted(url: str) -> bool:
    return _host(url).endswith(TRUSTED_GOV_SUFFIXES)


NCR_TERMS = ("delhi", "ncr", "noida", "gurugram", "gurgaon", "ghaziabad", "faridabad", "dwarka", "igi airport")


def _is_ncr(item: Dict[str, Any]) -> bool:
    text = f"{item.get('title', '')} {item.get('snippet', '')}".lower()
    return any(t in text for t in NCR_TERMS)


def _classify(prompt: str) -> str:
    p = prompt.lower()
    if any(w in p for w in ("dgca", "rule", "permission", "green zone", "yellow zone", "red zone", "licen", "npnt", "digitalsky", "regulat")):
        return "DGCA_REGULATORY"
    if any(w in p for w in ("weather", "wind", "rain", "fog", "visibility", "storm", "temperature", "imd")):
        return "METEOROLOGICAL_ADVISORY"
    if any(w in p for w in ("traffic", "notam", "congestion", "no-fly", "no fly", "restriction", "airport")):
        return "AIRSPACE_TRAFFIC"
    return "GENERAL_AIRSPACE"


BASELINE_ANSWERS = {
    "DGCA_REGULATORY": (
        "Under DGCA Drone Rules 2021 (amended 2023), Green Zone flights up to 400 ft (120 m) need no prior DigitalSky "
        "permission for micro and small drones. Yellow Zones (8-12 km from an operational airport such as IGI or Hindon) "
        "need ATC authorisation, and Red Zones need Central Government approval.",
        ["DGCA Drone Rules 2021/2023", "DigitalSky Airspace Map v2"],
    ),
    "METEOROLOGICAL_ADVISORY": (
        "Baseline IMD guidance for Delhi NCR: hold a 25% battery reserve when surface gusts exceed 30 km/h, and keep "
        "lightweight payload flights below 80 m AGL where wind shear is lower.",
        ["IMD Safdarjung Meteorological Station", "VIDP METAR"],
    ),
    "AIRSPACE_TRAFFIC": (
        "The Central Vista / Rashtrapati Bhavan envelope is a permanent Red Zone. AeroSentinel drones should stay on "
        "authorised sub-120 m corridor waypoints and avoid the IGI approach path during departure banks.",
        ["AAI NOTAM Bulletin", "Delhi NCR UAV Traffic Grid"],
    ),
    "GENERAL_AIRSPACE": (
        "AeroSentinel is monitoring 4 Delhi NCR depots with DigitalSky geofences. Every flight must keep the mandatory "
        "20% battery reserve before cross-depot transit.",
        ["AeroSentinel Telemetry Core", "DGCA CAR Series X"],
    ),
}

SEARCH_PROFILES = {
    "DGCA_REGULATORY": {"suffix": "DGCA drone rules India"},
    "METEOROLOGICAL_ADVISORY": {"suffix": "Delhi NCR weather IMD", "domain_type": "news", "recency_minutes": 2880},
    "AIRSPACE_TRAFFIC": {"suffix": "Delhi drone airspace restriction", "domain_type": "news", "recency_minutes": 20160},
    "GENERAL_AIRSPACE": {"suffix": "drone operations Delhi NCR"},
}


# ---------------------------------------------------------------- live weather parsing
WEATHER_SOURCES = {
    "wttr.in": "https://wttr.in/Delhi?format=j1",
    "Open-Meteo": ("https://api.open-meteo.com/v1/forecast?latitude=28.61&longitude=77.21"
                   "&current=temperature_2m,wind_speed_10m,wind_direction_10m,wind_gusts_10m,"
                   "visibility,relative_humidity_2m"),
    "timeanddate.com": "https://www.timeanddate.com/weather/india/new-delhi",
}
WEATHER_BASELINE = {"temperature_c": 24.0, "wind_speed_kmh": 8.0, "wind_dir_deg": 300.0, "gust_kmh": 14.0,
                    "visibility_km": 6.0, "humidity_pct": 60.0, "condition": "Baseline (offline)"}


def _json_in(text: str) -> Dict[str, Any]:
    t = text.replace("\\_", "_").replace("```json", "").replace("```", "")
    start, end = t.find("{"), t.rfind("}")
    return json.loads(t[start:end + 1]) if start >= 0 and end > start else {}


def _f(v: Any) -> Optional[float]:
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _parse_wttr(text: str) -> Dict[str, Any]:
    cur = (_json_in(text).get("current_condition") or [{}])[0]
    desc = (cur.get("weatherDesc") or [{}])[0].get("value")
    out = {"temperature_c": _f(cur.get("temp_C")), "wind_speed_kmh": _f(cur.get("windspeedKmph")),
           "wind_dir_deg": _f(cur.get("winddirDegree")), "visibility_km": _f(cur.get("visibility")),
           "humidity_pct": _f(cur.get("humidity")), "condition": desc}
    return {k: v for k, v in out.items() if v is not None}


def _parse_open_meteo(text: str) -> Dict[str, Any]:
    cur = _json_in(text).get("current") or {}
    vis = _f(cur.get("visibility"))
    out = {"temperature_c": _f(cur.get("temperature_2m")), "wind_speed_kmh": _f(cur.get("wind_speed_10m")),
           "wind_dir_deg": _f(cur.get("wind_direction_10m")), "gust_kmh": _f(cur.get("wind_gusts_10m")),
           "visibility_km": round(vis / 1000.0, 2) if vis is not None else None,
           "humidity_pct": _f(cur.get("relative_humidity_2m"))}
    return {k: v for k, v in out.items() if v is not None}


def _parse_timeanddate(text: str) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    m = re.search(r"(-?\d+)\s*°\s*([CF])", text)
    if m:
        t = float(m.group(1))
        out["temperature_c"] = round((t - 32) * 5 / 9, 1) if m.group(2) == "F" else t
    m = re.search(r"°[CF][\s|]*([A-Z][A-Za-z ,-]{2,40}?)\.", text)
    if m:
        out["condition"] = m.group(1).strip()
    m = re.search(r"Wind:\s*(No wind|(\d+)\s*(mph|km/h))", text)
    if m:
        if m.group(1) == "No wind":
            out["wind_speed_kmh"] = 0.0
        else:
            v = float(m.group(2))
            out["wind_speed_kmh"] = round(v * 1.609, 1) if m.group(3) == "mph" else v
    m = re.search(r"Visibility:[\s|]*([\d.]+)\s*(mi|km)", text)
    if m:
        v = float(m.group(1))
        out["visibility_km"] = round(v * 1.609, 1) if m.group(2) == "mi" else v
    m = re.search(r"Humidity:[\s|]*(\d+)\s*%", text)
    if m:
        out["humidity_pct"] = float(m.group(1))
    return out


_WX_PARSERS = {"wttr.in": _parse_wttr, "Open-Meteo": _parse_open_meteo, "timeanddate.com": _parse_timeanddate}


class TinyFishError(Exception):
    pass


class TinyFishService:
    """Client for TinyFish Search + Fetch with caching and graceful fallback.

    The API key is only sent in the X-API-Key header to TinyFish hosts. It is never
    returned by any endpoint or written to logs.
    """

    def __init__(self):
        self.api_key = settings.TINYFISH_API_KEY.strip()
        self.search_url = settings.TINYFISH_SEARCH_URL
        self.fetch_url = settings.TINYFISH_FETCH_URL
        self.ttl = settings.TINYFISH_CACHE_TTL_SECONDS
        self.timeout = settings.TINYFISH_TIMEOUT_SECONDS
        self._cache: Dict[str, Tuple[float, Any]] = {}
        self.stats: Dict[str, Any] = {"live_calls": 0, "cache_hits": 0, "failures": 0, "last_success_at": None, "last_error": None}

    # ------------------------------------------------------------------ helpers
    @property
    def live(self) -> bool:
        return bool(self.api_key)

    def set_api_key(self, key: str) -> None:
        self.api_key = key.strip()
        self._cache.clear()

    def clear_cache(self) -> None:
        self._cache.clear()

    def _cache_get(self, k: str) -> Optional[Any]:
        hit = self._cache.get(k)
        if hit and time.time() - hit[0] < self.ttl:
            self.stats["cache_hits"] += 1
            return hit[1]
        return None

    def _record_error(self, msg: str) -> None:
        self.stats["failures"] += 1
        self.stats["last_error"] = msg
        logger.warning("TinyFish call failed: %s", msg)

    async def _request(self, method: str, url: str, **kwargs) -> Any:
        if not self.live:
            raise TinyFishError("No Web Intelligence API key configured")
        headers = {"X-API-Key": self.api_key, "Accept": "application/json"}
        timeout = kwargs.pop("timeout", None) or self.timeout
        try:
            async with httpx.AsyncClient(timeout=timeout) as client:
                resp = await client.request(method, url, headers=headers, **kwargs)
        except httpx.HTTPError as e:
            self._record_error(f"network error: {type(e).__name__}")
            raise TinyFishError("Web Intelligence service unreachable") from None
        if resp.status_code != 200:
            code: Any = resp.status_code
            try:
                code = resp.json().get("error", {}).get("code") or code
            except Exception:
                pass
            self._record_error(f"HTTP {resp.status_code} ({code})")
            raise TinyFishError(f"Web Intelligence service returned HTTP {resp.status_code}")
        self.stats["live_calls"] += 1
        self.stats["last_success_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
        self.stats["last_error"] = None
        return resp.json()

    async def search(self, query: str, purpose: Optional[str] = None, include_domains: Optional[str] = None,
                     domain_type: Optional[str] = None, recency_minutes: Optional[int] = None) -> List[Dict[str, Any]]:
        params: Dict[str, Any] = {"query": query[:2000], "location": "IN", "language": "en"}
        if purpose:
            params["purpose"] = purpose[:2000]
        if include_domains:
            params["include_domains"] = include_domains
        if domain_type:
            params["domain_type"] = domain_type
        if recency_minutes:
            params["recency_minutes"] = recency_minutes
        key = "search:" + repr(sorted(params.items()))
        cached = self._cache_get(key)
        if cached is not None:
            return cached
        data = await self._request("GET", self.search_url, params=params)
        results = data.get("results", []) or []
        self._cache[key] = (time.time(), results)
        return results

    async def fetch(self, urls: List[str], purpose: Optional[str] = None,
                    timeout: Optional[float] = None) -> List[Dict[str, Any]]:
        body: Dict[str, Any] = {"urls": urls[:10], "format": "markdown", "per_url_timeout_ms": 12000}
        if purpose:
            body["purpose"] = purpose[:2000]
        key = "fetch:" + repr(body)
        cached = self._cache_get(key)
        if cached is not None:
            return cached
        data = await self._request("POST", self.fetch_url, json=body, timeout=timeout)
        results = data.get("results", []) or []
        self._cache[key] = (time.time(), results)
        return results

    @staticmethod
    def _source(item: Dict[str, Any]) -> Dict[str, Any]:
        url = item.get("url", "")
        return {
            "title": item.get("title") or item.get("site_name") or url,
            "url": url,
            "site_name": item.get("site_name") or _host(url),
            "date": item.get("date"),
            "verified_gov": _is_trusted(url),
        }

    # ------------------------------------------------------------------ live weather -> ML features
    async def get_live_weather(self) -> Dict[str, Any]:
        """TinyFish Fetch reads three independent Delhi weather pages in ONE call, parses
        each one, and fuses them (median for wind/temperature, worst case for visibility).
        The fused values become live input features for the ML models."""
        cached = self._cache_get("live_weather")
        if cached is not None:
            return cached
        sources: List[Dict[str, Any]] = []
        fetch_ms: Optional[int] = None
        if self.live:
            try:
                started = time.time()
                items = await self.fetch(
                    list(WEATHER_SOURCES.values()),
                    purpose="Read current Delhi weather: wind speed, wind direction, gusts, temperature, visibility",
                    timeout=25.0,
                )
                fetch_ms = int((time.time() - started) * 1000)
                for name, url in WEATHER_SOURCES.items():
                    host = _host(url)
                    it = next((x for x in items if x.get("url") == url), None) or \
                        next((x for x in items if _host(x.get("url") or "") == host), None)
                    text = (it or {}).get("text") or ""
                    try:
                        values = _WX_PARSERS[name](text) if text else {}
                    except Exception:
                        values = {}
                    sources.append({"name": name, "url": url, "ok": bool(values), "values": values,
                                    "chars_read": len(text), "latency_ms": (it or {}).get("latency_ms")})
            except TinyFishError:
                sources = []

        # 4th source: official airport METAR read by the TinyFish Agent (when a fresh one exists)
        from app.services.tinyfish_agent_service import tinyfish_agent_service
        airport = tinyfish_agent_service.weather_source()
        if airport:
            sources.append(airport)

        ok = [src["values"] for src in sources if src["ok"]]

        def _med(key: str) -> Optional[float]:
            vals = [v[key] for v in ok if v.get(key) is not None]
            return round(statistics.median(vals), 1) if vals else None

        wind = _med("wind_speed_kmh")
        fused: Dict[str, Any] = {
            "temperature_c": _med("temperature_c"),
            "wind_speed_kmh": wind,
            "wind_dir_deg": next((v["wind_dir_deg"] for v in ok if v.get("wind_dir_deg") is not None), None),
            "gust_kmh": _med("gust_kmh"),
            "visibility_km": min((v["visibility_km"] for v in ok if v.get("visibility_km") is not None), default=None),
            "humidity_pct": _med("humidity_pct"),
            "condition": next((v["condition"] for v in ok if v.get("condition")), None),
        }
        if fused["gust_kmh"] is None and wind is not None:
            fused["gust_kmh"] = round(wind * 1.5 + 3, 1)
        if fused["gust_kmh"] is not None and wind is not None:
            fused["gust_kmh"] = max(fused["gust_kmh"], wind)
        live = bool(ok)
        for k, v in WEATHER_BASELINE.items():
            if fused.get(k) is None:
                fused[k] = v
        result = {
            "live": live,
            "mode": "LIVE_WEB" if live else "OFFLINE_BASELINE",
            "observed_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "fused": fused,
            "fusion_rule": "Median of sources for wind / temperature / humidity; worst-case (minimum) visibility"
                           + ("; includes the official IGI + Safdarjung airport METAR read by the Web Agent" if airport else ""),
            "sources": sources,
            "sources_ok": len(ok),
            "fetch_ms": fetch_ms,
        }
        if live:
            self._cache["live_weather"] = (time.time(), result)
        return result

    def cached_weather(self) -> Optional[Dict[str, Any]]:
        """Last live weather reading without making a network call (for sync code paths)."""
        hit = self._cache.get("live_weather")
        return hit[1] if hit and time.time() - hit[0] < self.ttl else None

    # ------------------------------------------------------------------ feeds
    async def get_dgca_rules(self) -> List[Dict[str, Any]]:
        live_rules: List[Dict[str, Any]] = []
        if self.live:
            try:
                results = await self.search(
                    "DGCA drone rules amendment airspace map India",
                    purpose="Find current official Indian drone regulations for a drone fleet operator",
                    include_domains=DGCA_DOMAINS,
                )
                # Source validation: only government domains count as regulatory data
                trusted = [r for r in results if _is_trusted(r.get("url", ""))][:4]
                for idx, item in enumerate(trusted):
                    live_rules.append({
                        "id": f"TF-DGCA-{idx + 1}",
                        "title": item.get("title", "DGCA Circular"),
                        "category": "DGCA_LIVE",
                        "status": "ACTIVE",
                        "summary": item.get("snippet", ""),
                        "effective_date": item.get("date") or "Live Web",
                        "source": item.get("url", ""),
                        "max_altitude_m": 120,
                        "impact_level": "HIGH",
                        "is_live": True,
                    })
            except TinyFishError:
                pass
        return live_rules + FALLBACK_DGCA_RULES

    async def get_weather_advisories(self) -> List[Dict[str, Any]]:
        live: List[Dict[str, Any]] = []
        if self.live:
            try:
                results = await self.search(
                    "Delhi NCR weather today wind gust visibility IMD alert",
                    purpose="Current weather hazards affecting drone flights in Delhi NCR",
                    domain_type="news",
                    recency_minutes=2880,
                )
                # Delhi NCR items first; only NCR items can raise a WARNING
                results = sorted(results, key=lambda r: not _is_ncr(r))
                for idx, item in enumerate(results[:3]):
                    text = f"{item.get('title', '')} {item.get('snippet', '')}".lower()
                    warning = _is_ncr(item) and any(t in text for t in WARNING_TERMS)
                    live.append({
                        "id": f"TF-WX-{idx + 1}",
                        "station": item.get("site_name") or _host(item.get("url", "")),
                        "severity": "WARNING" if warning else "INFO",
                        "alert_type": "LIVE_WEB_ADVISORY",
                        "headline": item.get("title", "Weather update"),
                        "details": item.get("snippet", ""),
                        "recommended_action": (
                            "Raise battery reserve to 25% and hold lightweight payload flights until conditions are confirmed."
                            if warning else "No flight change needed; keep monitoring."
                        ),
                        "valid_until": item.get("date") or "Last 48 h",
                        "grounding_recommended": False,
                        "source": item.get("url", ""),
                        "is_live": True,
                    })
            except TinyFishError:
                pass
        return live + FALLBACK_WEATHER_ADVISORIES

    async def get_airspace_traffic_analysis(self) -> Dict[str, Any]:
        analysis: Dict[str, Any] = {
            **FALLBACK_TRAFFIC_ANALYSIS,
            "notam_alerts": list(FALLBACK_TRAFFIC_ANALYSIS["notam_alerts"]),
            "is_live": False,
        }
        if self.live:
            try:
                results = await self.search(
                    "Delhi drone ban no-fly zone restriction order",
                    purpose="Recent drone flight restrictions or no-fly orders in Delhi NCR",
                    domain_type="news",
                    recency_minutes=43200,
                )
                live_alerts = []
                # Only Delhi NCR restrictions are relevant to this fleet
                drone_terms = ("drone", "uav", "no-fly", "no fly", "airspace", "paraglid", "unmanned")
                relevant = [
                    r for r in results
                    if _is_ncr(r) and any(t in f"{r.get('title', '')} {r.get('snippet', '')}".lower() for t in drone_terms)
                ]
                for idx, item in enumerate(relevant[:3]):
                    text = f"{item.get('title', '')} {item.get('snippet', '')}".lower()
                    live_alerts.append({
                        "code": f"TF-LIVE-{idx + 1}",
                        "corridor": item.get("title", "Delhi NCR"),
                        "restriction": item.get("snippet", ""),
                        "status": "RESTRICTED" if any(t in text for t in RESTRICTION_TERMS) else "CAUTION",
                        "source": item.get("url", ""),
                    })
                if live_alerts:
                    analysis["notam_alerts"] = live_alerts + analysis["notam_alerts"]
                    analysis["is_live"] = True
                    if any(a["status"] == "RESTRICTED" for a in live_alerts):
                        analysis["airspace_status"] = "ELEVATED_RESTRICTIONS"
            except TinyFishError:
                pass
        return analysis

    # ------------------------------------------------------------------ agent
    async def query_agent(self, prompt: str, deep: bool = False) -> Dict[str, Any]:
        category = _classify(prompt)
        baseline, citations = BASELINE_ANSWERS[category]
        sources: List[Dict[str, Any]] = []
        live_used = False
        error: Optional[str] = None
        answer = baseline

        if self.live:
            profile = SEARCH_PROFILES[category]
            try:
                results = await self.search(
                    f"{prompt} {profile['suffix']}",
                    purpose=f"Answer a drone operator question about Delhi NCR airspace: {prompt}",
                    domain_type=profile.get("domain_type"),
                    recency_minutes=profile.get("recency_minutes"),
                )
                if not results and (profile.get("domain_type") or profile.get("recency_minutes")):
                    # Filtered news search was empty: retry once as a broad web search
                    results = await self.search(
                        f"{prompt} {profile['suffix']}",
                        purpose=f"Answer a drone operator question about Delhi NCR airspace: {prompt}",
                    )
                # Official government sources first, then search rank
                results = sorted(results, key=lambda r: (not _is_trusted(r.get("url", "")), r.get("position", 99)))[:4]
                if results:
                    live_used = True
                    sources = [self._source(r) for r in results]
                    findings = "\n".join(
                        f"• {r.get('title', '').strip()}: {r.get('snippet', '').strip()}" for r in results[:3]
                    )
                    answer = f"{baseline}\n\nLive web findings:\n{findings}"

                    if deep:
                        top = results[0].get("url")
                        try:
                            pages = await self.fetch([top], purpose=prompt)
                            if pages and pages[0].get("text"):
                                excerpt = " ".join(pages[0]["text"].split())[:700]
                                answer += f"\n\nExcerpt from {_host(top)}:\n{excerpt}…"
                        except TinyFishError:
                            pass
            except TinyFishError as e:
                error = str(e)

        return {
            "query": prompt,
            "answer": answer,
            "category": category,
            "citations": [s["title"] for s in sources] or citations,
            "sources": sources,
            "is_live_tinyfish": live_used,
            "error": error,
            "status": "SUCCESS",
        }


tinyfish_service = TinyFishService()
