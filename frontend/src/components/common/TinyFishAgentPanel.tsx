import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Bot, Camera, CheckCircle2, AlertTriangle, ExternalLink, Loader2, MonitorPlay, Plane, ShieldCheck, Play, XCircle
} from 'lucide-react';
import { api } from '../../services/api';
import { AgentRunState, AirportObs, BrowserEvidenceState } from '../../types';

const VERDICT: Record<string, { label: string; cls: string }> = {
  IDENTICAL: { label: 'Identical report', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  NEWER_REPORT_CONSISTENT: { label: 'Newer report, consistent', cls: 'bg-sky-50 text-sky-700 border-sky-200' },
  MISMATCH: { label: 'Mismatch: agent result rejected', cls: 'bg-red-50 text-red-700 border-red-200' },
  NOT_ON_PAGE: { label: 'Not on official page', cls: 'bg-amber-50 text-amber-700 border-amber-200' },
};

const kmh = (kt?: number | null) => (kt == null ? '—' : `${Math.round(kt * 1.852)} km/h`);

const AirportCard: React.FC<{ a: AirportObs }> = ({ a }) => (
  <div className="p-2.5 rounded-xl border border-slate-200 bg-slate-50/60">
    <div className="flex items-center justify-between text-[11px]">
      <span className="font-bold text-navy flex items-center gap-1"><Plane className="w-3.5 h-3.5 text-sky-600" /> {a.name} · {a.icao}</span>
      <span className={`px-1.5 py-0.5 rounded border text-[9px] font-bold ${a.agent_fields_consistent ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-amber-50 text-amber-700 border-amber-200'}`}>
        {a.agent_fields_consistent ? 'Agent numbers verified' : 'Corrected by our parser'}
      </span>
    </div>
    <div className="mt-1.5 font-mono text-[10px] text-slate-700 bg-white border border-slate-200 rounded px-1.5 py-1 break-all">{a.raw_metar}</div>
    <div className="grid grid-cols-5 gap-1 mt-1.5 text-center">
      {[
        ['Wind', kmh(a.wind_kt)], ['Gust', a.gust_kt ? kmh(a.gust_kt) : 'none'],
        ['Visibility', a.visibility_m != null ? `${(a.visibility_m / 1000).toFixed(1)} km` : '—'],
        ['Temp', a.temperature_c != null ? `${a.temperature_c} °C` : '—'], ['Weather', a.weather || 'clear'],
      ].map(([l, v]) => (
        <div key={l} className="p-1 rounded bg-white border border-slate-100">
          <div className="text-[8px] uppercase text-slate-400">{l}</div>
          <div className="text-[10px] font-bold font-mono text-navy">{v}</div>
        </div>
      ))}
    </div>
  </div>
);

export const TinyFishAgentPanel: React.FC<{ onAirportUpdate?: () => void }> = ({ onAirportUpdate }) => {
  const [agent, setAgent] = useState<AgentRunState | null>(null);
  const [ev, setEv] = useState<BrowserEvidenceState | null>(null);
  const [agentErr, setAgentErr] = useState<string | null>(null);
  const [evErr, setEvErr] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [starting, setStarting] = useState(false);
  const lastStatus = useRef<string | undefined>(undefined);

  useEffect(() => {
    api.getAirportAgent().then(setAgent).catch(() => undefined);
    api.getMetarEvidence().then(setEv).catch(() => undefined);
  }, []);

  const status = agent?.run?.status;
  const running = status === 'PENDING' || status === 'RUNNING';

  // Poll while the agent is browsing; refresh the ML inputs the moment it completes
  useEffect(() => {
    if (lastStatus.current && lastStatus.current !== 'COMPLETED' && status === 'COMPLETED') {
      onAirportUpdate?.();
      api.getMetarEvidence().then(setEv).catch(() => undefined);
    }
    lastStatus.current = status;
    if (!running) return;
    const t = window.setInterval(() => { api.getAirportAgent().then(setAgent).catch(() => undefined); }, 2500);
    return () => window.clearInterval(t);
  }, [status, running, onAirportUpdate]);

  const runAgent = useCallback(async (force: boolean) => {
    setStarting(true); setAgentErr(null);
    try { setAgent(await api.startAirportAgent(force)); } catch (e: any) { setAgentErr(e.message); } finally { setStarting(false); }
  }, []);

  const capture = useCallback(async () => {
    setCapturing(true); setEvErr(null);
    try { setEv(await api.captureMetarEvidence(true)); } catch (e: any) { setEvErr(e.message); } finally { setCapturing(false); }
  }, []);

  const run = agent?.run;
  const airports = agent?.airport?.airports ?? run?.result?.airports ?? [];

  return (
    <div className="p-5 rounded-2xl bg-white border border-aeroborder shadow-sm space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-navy flex items-center gap-2">
            <Bot className="w-4 h-4 text-sky-600" /> TinyFish Agent + Browser — official airport weather
          </h3>
          <p className="text-[11px] text-slate-500 max-w-3xl">
            The <b>Agent</b> gets a plain-English goal and browses aviationweather.gov by itself to read the official METAR of Delhi IGI and Safdarjung.
            We re-parse its raw METAR (no blind trust), then it becomes a <b>4th weather source for the ML</b>. The <b>Browser</b> runs our own Playwright
            script in a TinyFish cloud Chrome to capture the official page as pre-flight evidence and cross-check the agent.
          </p>
        </div>
        {agent?.airport && (
          <span className="px-2.5 py-1 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200 flex items-center gap-1">
            <CheckCircle2 className="w-3.5 h-3.5" /> Feeding the ML · {agent.airport.age_min} min old
          </span>
        )}
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-5 gap-5">
        {/* ---------------- Agent API ---------------- */}
        <div className="xl:col-span-3 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[10px] font-bold uppercase tracking-wider text-sky-700 flex items-center gap-1"><Bot className="w-3.5 h-3.5" /> Agent API</span>
            <button
              onClick={() => runAgent(!!run && !running)} disabled={running || starting}
              className="px-3 py-1.5 rounded-lg text-[11px] font-semibold bg-navy text-white hover:opacity-90 disabled:opacity-50 flex items-center gap-1.5"
            >
              {running || starting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
              {running ? 'Agent is browsing…' : run ? 'Run agent again' : 'Run agent'}
            </button>
            {run && (
              <span className="text-[10px] text-slate-500 font-mono">
                {run.status}{(run.attempt ?? 1) > 1 ? ' · auto-retry' : ''} · {run.elapsed_s}s · {run.num_of_steps ?? run.steps.length} steps · ≈${run.est_cost_usd.toFixed(2)}
              </span>
            )}
          </div>
          <div className="text-[10px] text-slate-500 bg-slate-50 border border-slate-200 rounded-lg px-2 py-1.5">
            <b className="text-slate-600">Goal given to the agent:</b> “{(run?.goal ?? 'Look up the current METAR observations for VIDP (Delhi IGI) and VIDD (Delhi Safdarjung) using the site’s search box with decoded output…').slice(0, 190)}…”
          </div>
          {agentErr && <p className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-lg p-2">{agentErr}</p>}
          {run?.error && <p className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-lg p-2">Agent: {run.error}</p>}

          {running && run?.streaming_url && (
            <div className="rounded-xl overflow-hidden border border-sky-200 bg-slate-900">
              <div className="flex items-center justify-between px-2 py-1 text-[10px] text-sky-100 bg-sky-900/80">
                <span className="flex items-center gap-1"><MonitorPlay className="w-3.5 h-3.5" /> Live view: the agent’s browser, right now</span>
                <a href={run.streaming_url} target="_blank" rel="noreferrer" className="flex items-center gap-1 hover:underline">open <ExternalLink className="w-3 h-3" /></a>
              </div>
              <iframe title="TinyFish agent live view" src={run.streaming_url} className="w-full h-[330px] bg-white" />
            </div>
          )}
          {running && !run?.streaming_url && (
            <div className="py-6 text-center text-[11px] text-slate-500"><Loader2 className="w-5 h-5 animate-spin mx-auto mb-1 text-sky-600" /> Starting a cloud browser for the agent…</div>
          )}

          {run && run.steps.length > 0 && (
            <ol className="space-y-1">
              {run.steps.filter((s) => s.action).map((s, i) => (
                <li key={i} className="flex items-center gap-2 text-[11px] text-slate-700">
                  <span className="w-4 h-4 rounded-full bg-sky-100 text-sky-700 text-[9px] font-bold flex items-center justify-center">{i + 1}</span>
                  <span className="flex-1">{s.action}</span>
                  {s.duration && <span className="font-mono text-[10px] text-slate-400">{s.duration}</span>}
                </li>
              ))}
            </ol>
          )}

          {airports.length > 0 ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">{airports.map((a) => <AirportCard key={a.icao} a={a} />)}</div>
          ) : !running && (
            <p className="text-[11px] text-slate-400">No airport reading yet. Run the agent (about 1 minute, about $0.10) to add the official METAR to the ML inputs.</p>
          )}
        </div>

        {/* ---------------- Browser API ---------------- */}
        <div className="xl:col-span-2 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[10px] font-bold uppercase tracking-wider text-violet-700 flex items-center gap-1"><MonitorPlay className="w-3.5 h-3.5" /> Browser API</span>
            <button
              onClick={capture} disabled={capturing}
              className="px-3 py-1.5 rounded-lg text-[11px] font-semibold border border-violet-300 text-violet-800 hover:bg-violet-50 disabled:opacity-50 flex items-center gap-1.5"
            >
              {capturing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Camera className="w-3.5 h-3.5" />}
              {capturing ? 'Cloud browser capturing…' : 'Capture pre-flight evidence'}
            </button>
          </div>
          <p className="text-[10px] text-slate-500">Playwright → <span className="font-mono">connect_over_cdp</span> → TinyFish cloud Chrome → official page → screenshot + raw text → session deleted.</p>
          {evErr && <p className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-lg p-2">{evErr}</p>}

          {ev?.evidence ? (
            <>
              <a href={ev.evidence.screenshot} target="_blank" rel="noreferrer" className="block rounded-xl overflow-hidden border border-slate-200 hover:border-violet-300">
                <img src={ev.evidence.screenshot} alt="Official METAR page captured by the TinyFish cloud browser" className="w-full" />
              </a>
              <div className="text-[10px] text-slate-500 font-mono">
                {ev.evidence.captured_at} · session {ev.evidence.session_seconds}s · ≈${ev.evidence.est_cost_usd.toFixed(3)}
              </div>
              <div className="space-y-1.5">
                <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 flex items-center gap-1"><ShieldCheck className="w-3.5 h-3.5" /> Agent vs browser cross-check</div>
                {ev.cross_check.length === 0 && <p className="text-[10px] text-slate-400">Run the agent too, to cross-check its reports.</p>}
                {ev.cross_check.map((c) => (
                  <div key={c.icao} className={`flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg border text-[10px] ${VERDICT[c.verdict].cls}`}>
                    <span className="font-bold flex items-center gap-1">
                      {c.verdict === 'MISMATCH' ? <XCircle className="w-3.5 h-3.5" /> : c.verdict === 'NOT_ON_PAGE' ? <AlertTriangle className="w-3.5 h-3.5" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
                      {c.icao} · {VERDICT[c.verdict].label}
                    </span>
                    {c.agent_obs && <span className="font-mono">agent {c.agent_obs} · page {c.browser_obs}</span>}
                  </div>
                ))}
              </div>
            </>
          ) : !capturing && (
            <p className="text-[11px] text-slate-400">No evidence captured yet (about 25 seconds of cloud browser time).</p>
          )}
          {capturing && !ev?.evidence && (
            <div className="py-8 text-center text-[11px] text-slate-500"><Loader2 className="w-5 h-5 animate-spin mx-auto mb-1 text-violet-600" /> Creating a TinyFish browser session…</div>
          )}
        </div>
      </div>
    </div>
  );
};
