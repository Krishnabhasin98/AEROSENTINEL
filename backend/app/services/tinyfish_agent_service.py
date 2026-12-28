"""
TinyFish Agent + Browser for AeroSentinel: official airport weather.

* Agent API  : a goal-driven web agent opens aviationweather.gov, types the ICAO codes of
               Delhi IGI (VIDP) and Safdarjung (VIDD), turns on decoded output and returns
               the METARs as structured JSON. We never script its clicks: the goal is plain English.
* Guard      : we do not trust the agent's numbers blindly. We re-parse the raw METAR text it
               returned with a deterministic parser and use those values.
* Browser API: our own Playwright script drives a TinyFish cloud browser over CDP, opens the
               same official page, saves a screenshot + raw text as pre-flight evidence and
               cross-checks the agent's reports.

The fresh airport observation becomes a 4th source in the live weather fusion that feeds the ML.
The API key is only sent in the X-API-Key header to TinyFish hosts; it is never returned or logged.
"""

import asyncio
import base64
import logging
import re
import time
from typing import Any, Dict, List, Optional

import httpx

from app.core.config import settings

logger = logging.getLogger("aerosentinel.tinyfish.agent")

AIRPORTS = {"VIDP": "Delhi IGI", "VIDD": "Delhi Safdarjung"}
METAR_PAGE = "https://aviationweather.gov/data/metar/"
EVIDENCE_URL = "https://aviationweather.gov/data/metar/?ids=VIDP,VIDD&decoded=1&hours=0&include_taf=0"
AIRPORT_OBS_MAX_AGE_S = 60 * 60      # METARs are issued every 30 min; older than 1 h is stale
AGENT_MIN_INTERVAL_S = 5 * 60        # cost guard: one agent run per 5 min unless forced
BROWSER_MIN_INTERVAL_S = 60
KT_TO_KMH = 1.852

AGENT_GOAL = (
    "Find the current METAR weather reports for the Delhi airports VIDP (IGI) and VIDD (Safdarjung). "
    "Step 1: type VIDP,VIDD into the airport IDs box. Step 2: make sure the Decoded option is on. "
    "Step 3: click Load (or press Enter). Step 4: wait until the page shows 'METAR for:' sections for both airports. "
    "Step 5: only then, for each airport, return the raw METAR text exactly as shown, observation time (UTC), "
    "wind direction in degrees, wind speed in knots, gust in knots (null if none), visibility in metres, "
    "temperature in C, and present weather (e.g. haze, mist, smoke, or null). Never return an empty list: "
    "if the results are not visible yet, wait and look again."
)
AGENT_MAX_ATTEMPTS = 2               # one automatic retry if the agent comes back empty-handed
_N = lambda t: {"type": t, "nullable": True}
AGENT_SCHEMA = {
    "type": "object",
    "properties": {"airports": {"type": "array", "items": {"type": "object", "properties": {
        "icao": {"type": "string"}, "raw_metar": {"type": "string"}, "observed_utc": {"type": "string"},
        "wind_dir_deg": _N("number"), "wind_kt": _N("number"), "gust_kt": _N("number"),
        "visibility_m": _N("number"), "temperature_c": _N("number"), "weather": _N("string"),
    }, "required": ["icao", "raw_metar"]}}},
    "required": ["airports"],
}

WX_CODES = [("TS", "Thunderstorm"), ("SQ", "Squall"), ("DS", "Dust storm"), ("SS", "Sand storm"), ("FG", "Fog"),
            ("BR", "Mist"), ("FU", "Smoke"), ("HZ", "Haze"), ("DU", "Dust"), ("SA", "Sand"), ("RA", "Rain"),
            ("DZ", "Drizzle")]


# ---------------------------------------------------------------- deterministic METAR parser
def parse_metar(raw: str) -> Dict[str, Any]:
    """Pull the drone-relevant numbers out of a raw METAR string. Missing groups are left out."""
    raw = " ".join((raw or "").split())
    body = raw.split(" BECMG ")[0].split(" TEMPO ")[0].split(" NOSIG")[0]   # current conditions only
    out: Dict[str, Any] = {}
    m = re.search(r"\b([A-Z]{4}) (\d{6})Z\b", body)
    if m:
        out["icao"], out["obs_group"] = m.group(1), m.group(2) + "Z"
    m = re.search(r"\b(\d{3}|VRB)(\d{2,3})(?:G(\d{2,3}))?(KT|MPS)\b", body)
    if m:
        f = 1.0 if m.group(4) == "KT" else 1.94384
        out["wind_dir_deg"] = None if m.group(1) == "VRB" else float(m.group(1))
        out["wind_kt"] = round(float(m.group(2)) * f, 1)
        out["gust_kt"] = round(float(m.group(3)) * f, 1) if m.group(3) else None
    if "CAVOK" in body:
        out["visibility_m"] = 10000.0
    else:
        m = re.search(r"(?:KT|MPS)(?: \d{3}V\d{3})? (\d{4})\b", body)
        if m:
            out["visibility_m"] = float(m.group(1)) if m.group(1) != "9999" else 10000.0
    m = re.search(r"\s(M?\d{2})/(M?\d{2})?\s", body + " ")
    if m:
        out["temperature_c"] = float(m.group(1).replace("M", "-"))
    tokens = body.split()
    names = [name for code, name in WX_CODES if any(re.fullmatch(rf"[-+]?(VC)?[A-Z]*{code}[A-Z]*", t) for t in tokens[3:])]
    out["weather"] = ", ".join(dict.fromkeys(names)) or None
    return out


def metar_to_source_values(obs: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Combine the airport reports into one weather source (same keys as the web weather parsers).
    Wind/temperature: mean of the airports. Gusts: highest. Visibility: worst (lowest)."""
    def vals(k):
        return [o[k] for o in obs if o.get(k) is not None]
    out: Dict[str, Any] = {}
    if vals("wind_kt"):
        out["wind_speed_kmh"] = round(sum(vals("wind_kt")) / len(vals("wind_kt")) * KT_TO_KMH, 1)
    if vals("gust_kt"):
        out["gust_kmh"] = round(max(vals("gust_kt")) * KT_TO_KMH, 1)
    if vals("visibility_m"):
        out["visibility_km"] = round(min(vals("visibility_m")) / 1000.0, 2)
    if vals("temperature_c"):
        out["temperature_c"] = round(sum(vals("temperature_c")) / len(vals("temperature_c")), 1)
    if vals("wind_dir_deg"):
        out["wind_dir_deg"] = vals("wind_dir_deg")[0]
    if vals("weather"):
        out["condition"] = vals("weather")[0]
    return out


def _agent_fields_match(agent: Dict[str, Any], parsed: Dict[str, Any]) -> bool:
    """True when the agent's structured fields agree with our own parse of the raw METAR it returned."""
    for k in ("wind_kt", "visibility_m", "temperature_c"):
        a, p = agent.get(k), parsed.get(k)
        if a is not None and p is not None and abs(float(a) - float(p)) > 0.6:
            return False
    return True


class TinyFishAgentService:
    def __init__(self):
        self.agent_url = settings.TINYFISH_AGENT_URL.rstrip("/")
        self.browser_url = settings.TINYFISH_BROWSER_URL.rstrip("/")
        self.run: Optional[Dict[str, Any]] = None           # latest agent run, as shown in the UI
        self.airport: Optional[Dict[str, Any]] = None       # latest verified airport observation
        self.evidence: Optional[Dict[str, Any]] = None      # latest browser evidence capture
        self._evidence_lock = asyncio.Lock()

    # ------------------------------------------------------------------ helpers
    @staticmethod
    def _key() -> str:
        from app.services.tinyfish_service import tinyfish_service   # single source of the key
        return tinyfish_service.api_key

    def _headers(self) -> Dict[str, str]:
        return {"X-API-Key": self._key(), "Content-Type": "application/json"}

    @property
    def live(self) -> bool:
        return bool(self._key())

    def fresh_airport_obs(self) -> Optional[Dict[str, Any]]:
        if self.airport and time.time() - self.airport["at"] < AIRPORT_OBS_MAX_AGE_S:
            return self.airport
        return None

    def weather_source(self) -> Optional[Dict[str, Any]]:
        """The airport observation in the same shape as the other live weather sources."""
        a = self.fresh_airport_obs()
        if not a or not a["values"]:
            return None
        return {
            "name": "IGI + Safdarjung METAR",
            "url": EVIDENCE_URL,
            "ok": True,
            "values": a["values"],
            "chars_read": sum(len(o.get("raw_metar", "")) for o in a["airports"]),
            "latency_ms": None,
            "via": "Web Agent",
            "steps": a.get("steps"),
            "age_min": round((time.time() - a["at"]) / 60, 1),
        }

    # ------------------------------------------------------------------ Agent API
    async def start_airport_agent(self, force: bool = False) -> Dict[str, Any]:
        if not self.live:
            return {"error": "No Web Intelligence API key configured on the server."}
        if self.run and self.run["status"] in ("PENDING", "RUNNING"):
            return self.public_run()
        if not force and self.run and self.run.get("finished_at") and time.time() - self.run["finished_at"] < AGENT_MIN_INTERVAL_S \
                and self.run["status"] == "COMPLETED":
            return {**self.public_run(), "note": "Recent result reused (cost guard: one run per 5 min)."}
        err = await self._launch(attempt=1)
        return {"error": err} if err else self.public_run()

    async def _launch(self, attempt: int) -> Optional[str]:
        """Start one agent run; returns an error message or None."""
        body = {"url": METAR_PAGE, "goal": AGENT_GOAL, "browser_profile": "lite",
                "agent_config": {"max_duration_seconds": 180}, "output_schema": AGENT_SCHEMA}
        try:
            async with httpx.AsyncClient(timeout=60) as c:
                r = await c.post(f"{self.agent_url}/automation/run-async", headers=self._headers(), json=body)
            data = r.json()
        except (httpx.HTTPError, ValueError):
            return "Autonomous Web Agent unreachable."
        if r.status_code != 200 or not data.get("run_id"):
            msg = (data.get("error") or {}).get("message") if isinstance(data.get("error"), dict) else None
            logger.warning("Agent start failed: HTTP %s", r.status_code)
            return msg or f"Autonomous Web Agent returned HTTP {r.status_code}"
        prev_steps = (self.run or {}).get("total_steps", 0) if attempt > 1 else 0
        self.run = {"run_id": data["run_id"], "status": "PENDING", "started_at": (self.run or {}).get("started_at", time.time()) if attempt > 1 else time.time(),
                    "finished_at": None, "streaming_url": None, "steps": [], "num_of_steps": None, "result": None,
                    "error": None, "goal": AGENT_GOAL, "url": METAR_PAGE, "attempt": attempt, "total_steps": prev_steps}
        asyncio.create_task(self._poll(data["run_id"]))
        return None

    async def _poll(self, run_id: str) -> None:
        deadline = time.time() + 240
        async with httpx.AsyncClient(timeout=30) as c:
            while time.time() < deadline:
                await asyncio.sleep(3)
                if not self.run or self.run["run_id"] != run_id:
                    return
                try:
                    r = await c.get(f"{self.agent_url}/runs/{run_id}", headers=self._headers(),
                                    params={"screenshots": "none", "html": "none"})
                    g = r.json()
                except (httpx.HTTPError, ValueError):
                    continue
                if r.status_code != 200:
                    continue
                self.run.update({
                    "status": g.get("status", self.run["status"]),
                    "streaming_url": g.get("streaming_url") or self.run["streaming_url"],
                    "num_of_steps": g.get("num_of_steps"),
                    "steps": [{"action": s.get("action") if isinstance(s.get("action"), str) else None,
                               "duration": s.get("duration"), "status": s.get("status")}
                              for s in (g.get("steps") or [])],
                })
                if g.get("status") in ("COMPLETED", "FAILED", "CANCELLED"):
                    self.run["total_steps"] = self.run.get("total_steps", 0) + (g.get("num_of_steps") or 0)
                    err = g.get("error")
                    self.run["error"] = (err.get("message") if isinstance(err, dict) else err) or None
                    if g.get("status") == "COMPLETED":
                        self._accept_result(g.get("result") or {})
                    if not (self.run.get("result") or {}).get("airports") and self.run.get("attempt", 1) < AGENT_MAX_ATTEMPTS \
                            and g.get("status") != "CANCELLED":
                        logger.info("Agent returned no valid METAR; retrying once")
                        self.run["status"] = "RUNNING"
                        if await self._launch(attempt=self.run.get("attempt", 1) + 1) is None:
                            return
                        self.run["status"] = g.get("status")
                    self.run["finished_at"] = time.time()
                    if g.get("status") == "COMPLETED" and not (self.run.get("result") or {}).get("airports"):
                        self.run["status"] = "FAILED"
                    return
        if self.run and self.run["run_id"] == run_id and self.run["status"] in ("PENDING", "RUNNING"):
            self.run.update({"status": "FAILED", "error": "Timed out waiting for the agent", "finished_at": time.time()})

    def _accept_result(self, result: Dict[str, Any]) -> None:
        airports = []
        for a in (result.get("airports") or []):
            raw = str(a.get("raw_metar") or "")
            parsed = parse_metar(raw)
            icao = parsed.get("icao") or str(a.get("icao") or "").upper()
            if icao not in AIRPORTS or "obs_group" not in parsed:
                continue                                   # not a real METAR for our airports: reject
            row = {**{k: a.get(k) for k in ("wind_dir_deg", "wind_kt", "gust_kt", "visibility_m", "temperature_c", "weather")},
                   **{k: v for k, v in parsed.items() if v is not None},
                   "icao": icao, "name": AIRPORTS[icao], "raw_metar": raw,
                   "agent_fields_consistent": _agent_fields_match(a, parsed)}
            if "wind_kt" in parsed:                        # our parse decides gusts and weather too
                row["gust_kt"], row["weather"] = parsed.get("gust_kt"), parsed.get("weather")
            airports.append(row)
        self.run["result"] = {"airports": airports}
        if not airports:
            self.run["error"] = "Agent finished but returned no valid METAR"
            return
        self.airport = {"at": time.time(), "run_id": self.run["run_id"], "steps": self.run.get("num_of_steps"),
                        "airports": airports, "values": metar_to_source_values(airports)}
        from app.services.tinyfish_service import tinyfish_service
        tinyfish_service._cache.pop("live_weather", None)    # re-fuse with the new 4th source

    def public_run(self) -> Dict[str, Any]:
        if not self.run:
            return {"run": None, "airport": self.public_airport()}
        r = self.run
        billed = r.get("total_steps", 0) + (0 if r["finished_at"] else (r["num_of_steps"] or len(r["steps"])))
        return {"run": {**{k: r[k] for k in ("run_id", "status", "streaming_url", "steps", "num_of_steps", "result", "error", "goal", "url")},
                        "attempt": r.get("attempt", 1),
                        "elapsed_s": round((r["finished_at"] or time.time()) - r["started_at"], 1),
                        "est_cost_usd": round(billed * 0.016, 3)},
                "airport": self.public_airport()}

    def public_airport(self) -> Optional[Dict[str, Any]]:
        a = self.fresh_airport_obs()
        if not a:
            return None
        return {"airports": a["airports"], "values": a["values"], "run_id": a["run_id"],
                "age_min": round((time.time() - a["at"]) / 60, 1), "feeds_ml": True}

    # ------------------------------------------------------------------ Browser API
    async def capture_evidence(self, force: bool = False) -> Dict[str, Any]:
        if not self.live:
            return {"error": "No Web Intelligence API key configured on the server."}
        async with self._evidence_lock:
            if not force and self.evidence and time.time() - self.evidence["at"] < BROWSER_MIN_INTERVAL_S:
                return self.public_evidence()
            try:
                from playwright.async_api import async_playwright
            except ImportError:
                return {"error": "Playwright is not installed in the backend (pip install playwright)."}
            t0 = time.time()
            try:
                async with httpx.AsyncClient(timeout=90) as c:
                    r = await c.post(self.browser_url, headers=self._headers(), json={"timeout_seconds": 90})
                if r.status_code != 201:
                    return {"error": f"Cloud Browser returned HTTP {r.status_code}"}
                s = r.json()
            except (httpx.HTTPError, ValueError):
                return {"error": "Cloud Browser unreachable."}
            sid = s["session_id"]
            try:
                async with async_playwright() as p:
                    browser = await p.chromium.connect_over_cdp(s["cdp_url"])
                    ctx = browser.contexts[0] if browser.contexts else await browser.new_context()
                    page = ctx.pages[0] if ctx.pages else await ctx.new_page()
                    await page.set_viewport_size({"width": 1280, "height": 860})
                    await page.goto(EVIDENCE_URL, wait_until="domcontentloaded", timeout=45000)
                    await page.get_by_text("METAR for:").first.wait_for(timeout=25000)
                    await asyncio.sleep(1.0)
                    shot = await page.screenshot(type="jpeg", quality=70)
                    text = await page.evaluate("document.body.innerText")
                    page_title = await page.title()
            except Exception as e:                                     # page or CDP failure
                logger.warning("Browser evidence failed: %s", type(e).__name__)
                return {"error": f"Browser capture failed ({type(e).__name__})"}
            finally:
                try:
                    async with httpx.AsyncClient(timeout=20) as c:
                        await c.delete(f"{self.browser_url}/{sid}", headers=self._headers())
                except httpx.HTTPError:
                    pass
            raws = {m.group(1): m.group(0) for m in re.finditer(r"METAR (VI[A-Z]{2}) \d{6}Z[^\n]*", text)}
            self.evidence = {
                "at": time.time(), "url": EVIDENCE_URL, "title": page_title,
                "session_seconds": round(time.time() - t0, 1),
                "raw": {k: " ".join(v.split()) for k, v in raws.items() if k in AIRPORTS},
                "screenshot": "data:image/jpeg;base64," + base64.b64encode(shot).decode(),
            }
            return self.public_evidence()

    def cross_check(self) -> List[Dict[str, Any]]:
        """Compare the agent's airport reports with what our own browser script read on the official page."""
        if not self.evidence or not self.airport:
            return []
        rows = []
        for a in self.airport["airports"]:
            b_raw = self.evidence["raw"].get(a["icao"])
            if not b_raw:
                rows.append({"icao": a["icao"], "verdict": "NOT_ON_PAGE"})
                continue
            b = parse_metar(b_raw)
            same = b.get("obs_group") == a.get("obs_group")
            wind_ok = b.get("wind_kt") is not None and a.get("wind_kt") is not None and abs(b["wind_kt"] - a["wind_kt"]) <= 5
            vis_ok = b.get("visibility_m") is not None and a.get("visibility_m") is not None and \
                abs(b["visibility_m"] - a["visibility_m"]) <= max(1000, 0.3 * b["visibility_m"])
            if wind_ok and vis_ok:
                verdict = "IDENTICAL" if same else "NEWER_REPORT_CONSISTENT"   # METARs are re-issued every 30 min
            else:
                verdict = "MISMATCH"
            rows.append({"icao": a["icao"], "agent_obs": a.get("obs_group"), "browser_obs": b.get("obs_group"),
                         "agent_wind_kt": a.get("wind_kt"), "browser_wind_kt": b.get("wind_kt"),
                         "agent_vis_m": a.get("visibility_m"), "browser_vis_m": b.get("visibility_m"), "verdict": verdict})
        return rows

    def public_evidence(self) -> Dict[str, Any]:
        e = self.evidence
        if not e:
            return {"evidence": None, "cross_check": []}
        return {"evidence": {**{k: e[k] for k in ("url", "title", "session_seconds", "raw", "screenshot")},
                             "captured_at": time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(e["at"])),
                             "age_min": round((time.time() - e["at"]) / 60, 1),
                             "est_cost_usd": round(e["session_seconds"] / 60 * 0.002, 4)},
                "cross_check": self.cross_check()}


tinyfish_agent_service = TinyFishAgentService()
