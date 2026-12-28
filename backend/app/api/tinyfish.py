from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field
from app.services.tinyfish_service import tinyfish_service
from app.services.tinyfish_agent_service import tinyfish_agent_service

router = APIRouter(prefix="/tinyfish", tags=["Web Intelligence"])

LOCAL_CLIENTS = {"127.0.0.1", "::1", "localhost"}


class QueryRequest(BaseModel):
    prompt: str = Field(..., max_length=500)
    deep: bool = False  # also read the top source page via TinyFish Fetch


class UpdateKeyRequest(BaseModel):
    api_key: str = Field(..., max_length=200)


def _mode() -> str:
    return "LIVE_AGENT" if tinyfish_service.live else "VERIFIED_DGCA_FEED"


@router.get("/status")
async def get_tinyfish_status():
    """TinyFish readiness. Never returns any part of the API key."""
    return {
        "status": "ONLINE",
        "service": "AeroSentinel Airspace & Regulatory Web Intelligence Engine",
        "has_live_key": tinyfish_service.live,
        "api_key_masked": "CONFIGURED (server-side)" if tinyfish_service.live else "NOT_SET",
        "mode": _mode(),
        "coverage": "Delhi NCR (Indira Gandhi Intl Airspace Envelope)",
        "capabilities": ["search", "fetch", "agent", "browser", "dgca_rules", "weather", "airspace_traffic", "agent_query"],
        "stats": tinyfish_service.stats,
    }


@router.post("/api-key")
async def set_api_key(req: UpdateKeyRequest, request: Request):
    """Set the key for this server process only (not persisted). Local clients only."""
    client = request.client.host if request.client else ""
    if client not in LOCAL_CLIENTS:
        raise HTTPException(status_code=403, detail="API key can only be changed from the local machine.")
    tinyfish_service.set_api_key(req.api_key)
    return {
        "status": "SUCCESS",
        "message": "Web Intelligence API key updated for this session. Store it in backend/.env to persist.",
        "has_live_key": tinyfish_service.live,
        "mode": _mode(),
    }


@router.post("/cache/clear")
async def clear_cache():
    """Force the next requests to pull fresh data from TinyFish."""
    tinyfish_service.clear_cache()
    return {"status": "SUCCESS"}


@router.get("/dgca-rules")
async def get_dgca_rules():
    """DGCA drone rules: live gov.in results from TinyFish Search plus the verified baseline."""
    rules = await tinyfish_service.get_dgca_rules()
    return {
        "count": len(rules),
        "live_count": sum(1 for r in rules if r.get("is_live")),
        "source": "DGCA DigitalSky & Live Web Search",
        "rules": rules,
    }


@router.get("/weather-advisories")
async def get_weather_advisories():
    """Delhi NCR weather advisories: last 48 h of live news plus the IMD baseline."""
    advisories = await tinyfish_service.get_weather_advisories()
    return {
        "count": len(advisories),
        "live_count": sum(1 for a in advisories if a.get("is_live")),
        "region": "Delhi NCR",
        "advisories": advisories,
    }


@router.get("/traffic-analysis")
async def get_traffic_analysis():
    """Airspace congestion and restriction alerts, including live no-fly news from the last 14 days."""
    return await tinyfish_service.get_airspace_traffic_analysis()


@router.post("/agent/airport-weather")
async def start_airport_weather_agent(force: bool = False):
    """TinyFish Agent: a goal-driven web agent reads the official IGI + Safdarjung METARs.
    Returns at once with the run; poll GET /tinyfish/agent/airport-weather for progress and the live view."""
    out = await tinyfish_agent_service.start_airport_agent(force=force)
    if out.get("error") and not out.get("run"):
        raise HTTPException(status_code=502, detail=out["error"])
    return out


@router.get("/agent/airport-weather")
async def get_airport_weather_agent():
    """Latest agent run (status, steps, live-view URL, result) and the verified airport observation feeding the ML."""
    return tinyfish_agent_service.public_run()


@router.post("/browser/metar-evidence")
async def capture_metar_evidence(force: bool = False):
    """TinyFish Browser: our Playwright script drives a cloud browser over CDP, captures the official
    METAR page as pre-flight evidence and cross-checks the agent's reports."""
    out = await tinyfish_agent_service.capture_evidence(force=force)
    if out.get("error"):
        raise HTTPException(status_code=502, detail=out["error"])
    return out


@router.get("/browser/metar-evidence")
async def get_metar_evidence():
    return tinyfish_agent_service.public_evidence()


@router.post("/query")
async def query_tinyfish(req: QueryRequest):
    """Natural-language assistant for compliance, weather and routing questions, backed by live web search."""
    prompt = req.prompt.strip()
    if not prompt:
        raise HTTPException(status_code=400, detail="Query prompt cannot be empty.")
    return await tinyfish_service.query_agent(prompt, deep=req.deep)
