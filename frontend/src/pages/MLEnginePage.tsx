import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BrainCircuit, Globe2, Cpu, ShieldCheck, ArrowRight, RefreshCw, CheckCircle2,
  XCircle, Wind, Thermometer, Eye, Droplets, Battery, Gauge as GaugeIcon, Sparkles,
  ExternalLink, Route, FlaskConical
} from 'lucide-react';
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, Cell } from 'recharts';
import { api } from '../services/api';
import { useAppStore } from '../stores/useAppStore';
import { StatusBadge } from '../components/common/StatusBadge';
import { TinyFishAgentPanel } from '../components/common/TinyFishAgentPanel';
import {
  MLModelCard, MLLiveContext, MLPrediction, MLDriver, MLRouteBoardRow, MLFeatureSpec, MLRealValidation
} from '../types';

const STEP: Record<string, number> = {
  distance_km: 0.5, payload_kg: 0.1, wind_speed_kmh: 1, wind_rel_angle_deg: 5, gust_kmh: 1,
  temperature_c: 1, visibility_km: 0.1, bird_activity: 0.01, traffic_density: 1,
  hazard_proximity_km: 0.1, hour: 1, battery_health_pct: 1,
};

const PRESETS: { id: string; label: string; hint: string; patch: Record<string, number> }[] = [
  { id: 'calm', label: 'Calm afternoon', hint: 'Clear sky, light wind', patch: { wind_speed_kmh: 5, gust_kmh: 8, wind_rel_angle_deg: 90, visibility_km: 10, temperature_c: 26, hour: 14, bird_activity: 0.1, traffic_density: 10, payload_kg: 2, battery_health_pct: 98 } },
  { id: 'fog', label: 'Winter fog at dawn', hint: 'Delhi December, 400 m visibility', patch: { wind_speed_kmh: 3, gust_kmh: 6, visibility_km: 0.4, temperature_c: 7, hour: 6, bird_activity: 0.6 } },
  { id: 'andhi', label: 'Pre-monsoon dust storm', hint: 'Andhi: 38 km/h headwind, 62 km/h gusts', patch: { wind_speed_kmh: 38, gust_kmh: 62, wind_rel_angle_deg: 10, temperature_c: 42, visibility_km: 1.2, hour: 17 } },
  { id: 'heavy', label: 'Heavy load, old battery', hint: '4.8 kg payload, 68% pack health', patch: { payload_kg: 4.8, battery_health_pct: 68, distance_km: 32 } },
];

const levelColor = (level: string) =>
  level === 'CRITICAL' ? '#DC2626' : level === 'HIGH' ? '#EA580C' : level === 'MEDIUM' ? '#D97706' : '#15803D';

// ---------------------------------------------------------------- small pieces
const RiskGauge: React.FC<{ score: number; level: string; size?: number }> = ({ score, level, size = 150 }) => {
  const r = size / 2 - 12;
  const cx = size / 2, cy = size / 2 + 4;
  const arc = (v: number) => {
    const a = Math.PI * (1 - Math.min(Math.max(v, 0), 100) / 100);
    return [cx + r * Math.cos(a), cy - r * Math.sin(a)];
  };
  const [ex, ey] = arc(score);
  const large = 0;
  return (
    <svg width={size} height={size / 2 + 26} viewBox={`0 0 ${size} ${size / 2 + 26}`}>
      <path d={`M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${cx + r} ${cy}`} fill="none" stroke="#E2E8F0" strokeWidth={12} strokeLinecap="round" />
      {score > 0.5 && (
        <path d={`M ${cx - r} ${cy} A ${r} ${r} 0 ${large} 1 ${ex} ${ey}`} fill="none" stroke={levelColor(level)} strokeWidth={12} strokeLinecap="round" />
      )}
      <text x={cx} y={cy - 8} textAnchor="middle" className="font-mono" fontSize={26} fontWeight={700} fill="#17365D">{score.toFixed(1)}</text>
      <text x={cx} y={cy + 16} textAnchor="middle" fontSize={10} fontWeight={700} fill={levelColor(level)} letterSpacing={1}>{level} RISK</text>
    </svg>
  );
};

const DriverBars: React.FC<{ drivers: MLDriver[]; kind: 'risk' | 'battery' }> = ({ drivers, kind }) => {
  const val = (d: MLDriver) => (kind === 'risk' ? d.risk_delta_pts : d.battery_delta_pct);
  const max = Math.max(1, ...drivers.map((d) => Math.abs(val(d))));
  if (!drivers.length) return <p className="text-[11px] text-slate-400 italic">No condition moves this prediction meaningfully — calm-day profile.</p>;
  return (
    <div className="space-y-1.5">
      {drivers.map((d) => {
        const v = val(d);
        const w = (Math.abs(v) / max) * 50;
        return (
          <div key={d.feature} className="text-[11px]">
            <div className="flex items-baseline justify-between gap-2">
              <div className="min-w-0 truncate text-slate-600" title={`${d.label} · ${d.display}`}>
                <span className="font-semibold text-slate-700">{d.label}</span>
                <span className="text-slate-400"> · {d.display}</span>
              </div>
              <span className={`shrink-0 font-mono font-semibold ${v >= 0 ? 'text-orange-700' : 'text-teal-700'}`}>
                {v >= 0 ? '+' : ''}{v.toFixed(1)}{kind === 'risk' ? ' pt' : '%'}
              </span>
            </div>
            <div className="relative h-2 mt-0.5 bg-slate-100 rounded">
              <div className="absolute top-0 bottom-0 left-1/2 w-px bg-slate-300" />
              <div
                className="absolute top-0 bottom-0 rounded"
                style={{
                  left: v >= 0 ? '50%' : `${50 - w}%`,
                  width: `${w}%`,
                  background: v >= 0 ? (kind === 'risk' ? '#EA580C' : '#2563EB') : '#008C95',
                }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
};

const BatteryCompare: React.FC<{ p: MLPrediction }> = ({ p }) => {
  const rows = [
    { label: 'Old formula (distance × 1.2)', v: p.formula_battery_pct, c: '#94A3B8' },
    { label: 'ML expected drain', v: p.battery_pct, c: '#2563EB' },
    { label: 'ML P90 (used for dispatch)', v: p.battery_p90_pct, c: '#17365D' },
  ];
  const max = Math.max(...rows.map((r) => r.v), 1);
  return (
    <div className="space-y-2">
      {rows.map((r) => (
        <div key={r.label}>
          <div className="flex justify-between text-[11px] mb-0.5">
            <span className="text-slate-600">{r.label}</span>
            <span className="font-mono font-bold text-navy">{r.v.toFixed(1)}%</span>
          </div>
          <div className="h-2.5 bg-slate-100 rounded-full overflow-hidden">
            <div className="h-full rounded-full transition-all duration-500" style={{ width: `${(r.v / max) * 100}%`, background: r.c }} />
          </div>
        </div>
      ))}
      {p.battery_p90_pct > p.formula_battery_pct + 0.5 ? (
        <p className="text-[11px] text-orange-700 font-medium pt-1">
          The old formula would under-budget this flight by {(p.battery_p90_pct - p.formula_battery_pct).toFixed(1)}% battery.
        </p>
      ) : (
        <p className="text-[11px] text-emerald-700 font-medium pt-1">The formula budget covers this flight; the ML confirms it.</p>
      )}
    </div>
  );
};

const Metric: React.FC<{ label: string; ml: string; base?: string; note: string; good?: boolean }> = ({ label, ml, base, note, good = true }) => (
  <div className="p-4 rounded-xl border border-aeroborder bg-white">
    <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">{label}</div>
    <div className="flex items-baseline gap-2 mt-1">
      <span className={`text-2xl font-bold font-mono ${good ? 'text-navy' : 'text-red-600'}`}>{ml}</span>
      {base && <span className="text-xs font-mono text-slate-400 line-through">{base}</span>}
    </div>
    <div className="text-[11px] text-slate-500 mt-1 leading-snug">{note}</div>
  </div>
);

const Importance: React.FC<{ title: string; data: { label: string; importance: number }[]; color: string }> = ({ title, data, color }) => (
  <div className="p-4 rounded-xl border border-aeroborder bg-white">
    <h4 className="text-xs font-bold text-navy mb-2">{title}</h4>
    <div style={{ height: 250 }}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data.slice(0, 8).map((d) => ({ ...d, pct: +(d.importance * 100).toFixed(1) }))} layout="vertical" margin={{ left: 8, right: 24, top: 0, bottom: 0 }}>
          <XAxis type="number" hide domain={[0, 'dataMax']} />
          <YAxis type="category" dataKey="label" width={150} tick={{ fontSize: 10, fill: '#475569' }} axisLine={false} tickLine={false} />
          <Tooltip formatter={(v: any) => [`${v}%`, 'Share of model skill']} contentStyle={{ fontSize: 11 }} />
          <Bar dataKey="pct" radius={[0, 4, 4, 0]} isAnimationActive={false} label={{ position: 'right', fontSize: 10, fill: '#334155', formatter: (v: any) => `${v}%` }}>
            {data.slice(0, 8).map((_, i) => <Cell key={i} fill={color} fillOpacity={1 - i * 0.08} />)}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  </div>
);

const RealCheck: React.FC<{ rv: MLRealValidation }> = ({ rv }) => (
  <div className="mt-4 p-4 rounded-xl border-2 border-emerald-200 bg-emerald-50/40">
    <div className="flex items-center gap-2 flex-wrap">
      <CheckCircle2 className="w-4 h-4 text-emerald-600" />
      <h4 className="text-sm font-bold text-navy">Real-world check: {rv.flights} real delivery-drone flights</h4>
      <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded bg-emerald-600 text-white">Real data</span>
    </div>
    <p className="text-[11px] text-slate-600 mt-1 leading-snug">
      Carnegie Mellon University dataset (DJI Matrice 100, wind sensor + battery logs). The same battery pipeline was re-trained on these
      flights and tested with {rv.protocol}.
    </p>
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mt-3">
      <Metric label="Battery model (R²)" ml={rv.ml.r2.toFixed(2)} base={rv.distance_rule.r2.toFixed(2)}
        note={`Explains ${(rv.ml.r2 * 100).toFixed(0)}% of real battery use. Distance alone explains none.`} />
      <Metric label="Average error" ml={`${rv.ml.mae_pct.toFixed(1)} pts`} base={`${rv.distance_rule.mae_pct.toFixed(1)} pts`}
        note={`Battery points off per flight. Real flights used ${rv.energy_pct_range[0]}–${rv.energy_pct_range[1]}% of the pack.`} />
      <Metric label="Flights short of battery" ml={`${rv.underbudget_pct.ml_p90.toFixed(0)}%`} base={`${rv.underbudget_pct.formula_x1_2.toFixed(0)}%`}
        note="ML P90 budget vs the distance × 1.2 formula: plan short by more than 2 points." />
      <Metric label="Cost of the safety" ml={`+${rv.p90_mean_margin_pct.toFixed(1)} pts`} base={`+${rv.formula_mean_margin_pct.toFixed(1)} pts`}
        note="Average spare battery kept per flight. Safer and less wasteful than the formula." />
    </div>
    <p className="text-[10px] text-slate-500 mt-3 leading-snug">
      Honest limits: this checks our method on real flights, not the Delhi model itself. The flights were short
      ({rv.distance_km_range[0]}–{rv.distance_km_range[1]} km), so speed, altitude and payload drove battery use more than distance.
      Source: {rv.dataset}.
    </p>
  </div>
);

const PipeStep: React.FC<{ icon: React.ElementType; title: string; sub: string; value: string; tone: string }> = ({ icon: Icon, title, sub, value, tone }) => (
  <div className="flex-1 min-w-[180px] p-3.5 rounded-xl border border-white/15 bg-white/5 backdrop-blur">
    <div className="flex items-center gap-2">
      <div className={`w-7 h-7 rounded-lg flex items-center justify-center ${tone}`}><Icon className="w-4 h-4 text-white" /></div>
      <span className="text-xs font-bold text-white">{title}</span>
    </div>
    <div className="text-[10px] text-slate-300 mt-1.5 leading-snug">{sub}</div>
    <div className="text-sm font-mono font-bold text-tealaccent-light mt-1.5" style={{ color: '#5EEAD4' }}>{value}</div>
  </div>
);

// ---------------------------------------------------------------- page
export const MLEnginePage: React.FC = () => {
  const { depots } = useAppStore();
  const [card, setCard] = useState<MLModelCard | null>(null);
  const [live, setLive] = useState<MLLiveContext | null>(null);
  const [loadingLive, setLoadingLive] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [originId, setOriginId] = useState<number | null>(null);
  const [destId, setDestId] = useState<number | null>(null);
  const [payload, setPayload] = useState(2);
  const [whatIf, setWhatIf] = useState<Record<string, number> | null>(null);
  const [whatIfPred, setWhatIfPred] = useState<MLPrediction | null>(null);
  const [preset, setPreset] = useState<string>('live');
  const [board, setBoard] = useState<MLRouteBoardRow[] | null>(null);
  const debounce = useRef<number | undefined>(undefined);

  useEffect(() => {
    api.getMLStatus().then((r) => setCard(r.model_card)).catch((e) => setErr(e.message));
  }, []);

  const loadLive = useCallback(async () => {
    setLoadingLive(true);
    try {
      const ctx = await api.getMLLiveContext(originId, destId, payload);
      setLive(ctx);
      setOriginId(ctx.route.origin_depot_id);
      setDestId(ctx.route.destination_depot_id);
      setWhatIf((prev) => (prev && preset !== 'live' ? prev : { ...ctx.features }));
      setErr(null);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setLoadingLive(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [originId, destId, payload]);

  useEffect(() => { loadLive(); }, [loadLive]);

  useEffect(() => {
    api.getMLRouteBoard(payload).then((r) => setBoard(r.routes)).catch(() => setBoard([]));
  }, [payload, live?.weather.observed_at]);

  useEffect(() => {
    if (!whatIf) return;
    window.clearTimeout(debounce.current);
    debounce.current = window.setTimeout(() => {
      api.predictML(whatIf).then(setWhatIfPred).catch(() => undefined);
    }, 120);
  }, [whatIf]);

  const applyPreset = (id: string) => {
    setPreset(id);
    if (!live) return;
    if (id === 'live') { setWhatIf({ ...live.features }); return; }
    const p = PRESETS.find((x) => x.id === id)!;
    setWhatIf({ ...live.features, ...p.patch });
  };

  const specs: MLFeatureSpec[] = card?.features ?? [];
  const wx = live?.weather;
  const pred = live?.prediction;

  const pipeline = useMemo(() => ([
    { icon: Globe2, title: 'Live Web Fetch + Agent', sub: 'Fetch reads 3 Delhi weather sites; the Web Agent adds the official airport METAR', value: wx ? `${wx.sources_ok}/${Math.max(wx.sources.length, 3)} sources live` : 'reading…', tone: 'bg-sky-500' },
    { icon: Sparkles, title: 'Feature builder', sub: 'Weather + route bearing + birds + hazards + traffic + battery', value: '12 features', tone: 'bg-violet-500' },
    { icon: BrainCircuit, title: 'BatteryNet + RiskNet', sub: 'Gradient-boosted trees, trained on 60,000 flights', value: card ? `R² ${card.battery_model.r2} · AUC ${card.risk_model.roc_auc}` : '…', tone: 'bg-teal-600' },
    { icon: ShieldCheck, title: 'Dispatch decision', sub: 'Stricter of DGCA rule engine and ML — ML can never relax a hard rule', value: pred ? `${pred.risk_level} · ${pred.battery_p90_pct}% budget` : '…', tone: 'bg-emerald-600' },
  ]), [wx, card, pred]);

  return (
    <div className="space-y-6 max-w-[1500px]">
      {/* Hero + pipeline */}
      <div className="rounded-2xl p-6 text-white shadow-lg" style={{ background: 'linear-gradient(120deg,#0f243e 0%,#17365D 55%,#00646b 100%)' }}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-[10px] font-bold uppercase tracking-[0.2em] text-teal-200">
              <BrainCircuit className="w-4 h-4" /> AI/ML Risk Engine
            </div>
            <h2 className="text-2xl font-bold mt-1">Predictive battery & flight-risk intelligence</h2>
            <p className="text-sm text-slate-300 mt-1 max-w-3xl">
              Two trained machine-learning models predict how much battery a flight will really use and how likely it is to be disrupted —
              fed with <span className="text-white font-semibold">live web weather read from official sources right now</span>.
            </p>
          </div>
          <div className="flex flex-wrap gap-2 text-[10px] font-semibold">
            <span className="px-2.5 py-1 rounded-full bg-white/10 border border-white/20">scikit-learn · Gradient Boosting</span>
            <span className="px-2.5 py-1 rounded-full bg-white/10 border border-white/20">{card ? card.samples.total.toLocaleString() : '60,000'} training flights</span>
            <span className={`px-2.5 py-1 rounded-full border ${wx?.live ? 'bg-emerald-500/20 border-emerald-300/40 text-emerald-200' : 'bg-amber-500/20 border-amber-300/40 text-amber-100'}`}>
              {wx ? (wx.live ? '● LIVE WEB INPUTS' : 'OFFLINE BASELINE') : 'connecting…'}
            </span>
          </div>
        </div>
        <div className="mt-5 flex flex-wrap items-stretch gap-2">
          {pipeline.map((s, i) => (
            <React.Fragment key={s.title}>
              <PipeStep {...s} />
              {i < pipeline.length - 1 && <div className="hidden xl:flex items-center"><ArrowRight className="w-5 h-5 text-teal-300" /></div>}
            </React.Fragment>
          ))}
        </div>
      </div>

      {err && <div className="p-3 rounded-xl border border-red-200 bg-red-50 text-xs text-red-700">ML engine unreachable: {err}</div>}

      {/* Live: TinyFish feed + live prediction */}
      <div className="grid grid-cols-1 xl:grid-cols-5 gap-5">
        <div className="xl:col-span-2 p-5 rounded-2xl bg-white border border-aeroborder shadow-sm space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-navy flex items-center gap-2"><Globe2 className="w-4 h-4 text-sky-600" /> Live web weather feed</h3>
              <p className="text-[11px] text-slate-500">Automated web fetch opens 3 weather websites, reads them, and we parse + fuse the numbers.</p>
            </div>
            <button onClick={loadLive} disabled={loadingLive} className="p-2 rounded-lg border border-aeroborder hover:bg-slate-50 disabled:opacity-50" title="Re-read">
              <RefreshCw className={`w-4 h-4 text-navy ${loadingLive ? 'animate-spin' : ''}`} />
            </button>
          </div>

          {loadingLive && !wx ? (
            <div className="py-10 text-center text-xs text-slate-500">
              <RefreshCw className="w-5 h-5 animate-spin mx-auto mb-2 text-tealaccent" />
              Reading live weather from wttr.in, Open-Meteo and timeanddate.com…
            </div>
          ) : wx ? (
            <>
              <div className="space-y-2">
                {wx.sources.length === 0 && (
                  <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg p-2">Live weather feed offline — using the baseline Delhi profile.</p>
                )}
                {wx.sources.map((s) => (
                  <div key={s.name} className={`p-2.5 rounded-xl border ${s.via ? 'border-sky-300 bg-sky-50/70' : 'border-slate-200 bg-slate-50/60'}`}>
                    <div className="flex items-center justify-between text-[11px]">
                      <a href={s.url} target="_blank" rel="noreferrer" className="font-bold text-navy hover:underline flex items-center gap-1">
                        {s.name} <ExternalLink className="w-3 h-3 text-slate-400" />
                      </a>
                      <span className={`flex items-center gap-1 font-semibold ${s.ok ? 'text-emerald-700' : 'text-red-600'}`}>
                        {s.ok ? <CheckCircle2 className="w-3.5 h-3.5" /> : <XCircle className="w-3.5 h-3.5" />}
                        {s.via ? `${s.via} · ${s.steps ?? '?'} steps · ${s.age_min} min old` : s.ok ? `${s.chars_read.toLocaleString()} chars read` : 'unreadable'}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-1.5 mt-1.5">
                      {Object.entries(s.values).map(([k, v]) => (
                        <span key={k} className="px-1.5 py-0.5 rounded bg-white border border-slate-200 text-[10px] font-mono text-slate-600">
                          {k.replace(/_/g, ' ').replace(' kmh', ' km/h').replace(' pct', ' %').replace(' deg', ' °')}: <b className="text-navy">{String(v)}</b>
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
              <div className="rounded-xl border border-teal-200 bg-teal-50/60 p-3">
                <div className="text-[10px] font-bold uppercase tracking-wider text-teal-800 mb-2">Fused reading → ML input · {wx.fused.condition}</div>
                <div className="grid grid-cols-3 gap-2 text-center">
                  {[
                    { i: Wind, l: 'Wind', v: `${wx.fused.wind_speed_kmh} km/h` },
                    { i: Wind, l: 'Gusts', v: `${wx.fused.gust_kmh} km/h` },
                    { i: Thermometer, l: 'Temp', v: `${wx.fused.temperature_c} °C` },
                    { i: Eye, l: 'Visibility', v: `${wx.fused.visibility_km} km` },
                    { i: Droplets, l: 'Humidity', v: `${wx.fused.humidity_pct}%` },
                    { i: Route, l: 'From', v: `${Math.round(wx.fused.wind_dir_deg)}°` },
                  ].map((x) => (
                    <div key={x.l} className="p-1.5 rounded-lg bg-white border border-teal-100">
                      <x.i className="w-3.5 h-3.5 mx-auto text-teal-700" />
                      <div className="text-[9px] text-slate-500 uppercase">{x.l}</div>
                      <div className="text-xs font-mono font-bold text-navy">{x.v}</div>
                    </div>
                  ))}
                </div>
                <p className="text-[10px] text-teal-900/70 mt-2">{wx.fusion_rule}.{wx.fetch_ms ? ` Read in ${(wx.fetch_ms / 1000).toFixed(1)} s, cached 10 min.` : ''}</p>
              </div>
            </>
          ) : null}
        </div>

        <div className="xl:col-span-3 p-5 rounded-2xl bg-white border border-aeroborder shadow-sm space-y-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h3 className="text-sm font-bold text-navy flex items-center gap-2"><Cpu className="w-4 h-4 text-teal-700" /> Live ML assessment — real corridor, right now</h3>
              <p className="text-[11px] text-slate-500">
                {live ? `${live.route.distance_km} km · ${live.route.drone_code} · bearing ${live.context.route_bearing_deg}° → wind is a ${live.features.wind_rel_angle_deg < 60 ? 'headwind' : live.features.wind_rel_angle_deg > 120 ? 'tailwind' : 'crosswind'} on this route` : 'Loading…'}
              </p>
            </div>
            <div className="flex flex-wrap gap-2 text-xs">
              <select value={originId ?? ''} onChange={(e) => setOriginId(Number(e.target.value))} className="px-2 py-1.5 rounded-lg border border-aeroborder bg-white">
                {depots.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
              <ArrowRight className="w-4 h-4 self-center text-slate-400" />
              <select value={destId ?? ''} onChange={(e) => setDestId(Number(e.target.value))} className="px-2 py-1.5 rounded-lg border border-aeroborder bg-white">
                {depots.filter((d) => d.id !== originId).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
              <label className="flex items-center gap-1.5 px-2 py-1 rounded-lg border border-aeroborder">
                <span className="text-slate-500">Payload</span>
                <input type="range" min={0} max={5} step={0.5} value={payload} onChange={(e) => setPayload(Number(e.target.value))} className="w-20 accent-teal-700" />
                <span className="font-mono font-bold text-navy w-10">{payload} kg</span>
              </label>
            </div>
          </div>

          {pred ? (
            <div className={`grid grid-cols-1 md:grid-cols-2 2xl:grid-cols-3 gap-4 transition-opacity ${loadingLive ? 'opacity-50' : ''}`}>
              <div className="flex flex-col items-center justify-center p-3 rounded-xl bg-slate-50 border border-slate-200">
                <RiskGauge score={pred.risk_score} level={pred.risk_level} />
                <div className="text-[11px] text-slate-500 text-center">Disruption probability <b className="font-mono text-navy">{(pred.disruption_probability * 100).toFixed(1)}%</b></div>
                {live!.context.bird_hotspots_near_route.length > 0 && (
                  <div className="text-[10px] text-amber-700 mt-1 text-center">Birds near route: {live!.context.bird_hotspots_near_route.join(', ')}</div>
                )}
              </div>
              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-2 flex items-center gap-1"><Battery className="w-3.5 h-3.5" /> Battery budget</div>
                <BatteryCompare p={pred} />
              </div>
              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-2 flex items-center gap-1"><GaugeIcon className="w-3.5 h-3.5" /> Why? (explainable AI)</div>
                <DriverBars drivers={pred.risk_drivers.slice(0, 5)} kind="risk" />
              </div>
            </div>
          ) : (
            <div className="py-12 text-center text-xs text-slate-400">Waiting for live inputs…</div>
          )}
          <p className="text-[10px] text-slate-400">
            “Why?” bars are counterfactual attributions: each condition is reset to a calm-day value and the model is re-run; the difference is that condition's contribution.
          </p>
        </div>
      </div>

      {/* TinyFish Agent (official airport METAR -> ML) + Browser (evidence + cross-check) */}
      <TinyFishAgentPanel onAirportUpdate={loadLive} />

      {/* Model card */}
      {card && (
        <div className="space-y-3">
          <div className="flex items-end justify-between">
            <div>
              <h3 className="text-sm font-bold text-navy flex items-center gap-2"><FlaskConical className="w-4 h-4 text-violet-600" /> Model card — measured on {card.samples.test.toLocaleString()} held-out simulated flights</h3>
              <p className="text-[11px] text-slate-500">{card.dataset}. Trained in {card.train_seconds} s · v{card.version} · {card.trained_at}</p>
            </div>
          </div>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <Metric label="Battery accuracy (R²)" ml={card.battery_model.r2.toFixed(3)} base={card.battery_model.formula_r2.toFixed(2)} note={`Old distance formula explains only ${(card.battery_model.formula_r2 * 100).toFixed(0)}% of simulated drain.`} />
            <Metric label="Battery error (MAE)" ml={`${card.battery_model.mae_pct.toFixed(1)}%`} base={`${card.battery_model.formula_mae_pct.toFixed(1)}%`} note={`${(card.battery_model.formula_mae_pct / card.battery_model.mae_pct).toFixed(1)}× more accurate than the formula.`} />
            <Metric label="Dangerous under-budget" ml={`${card.battery_model.p90_underestimate_rate_pct.toFixed(1)}%`} base={`${card.battery_model.formula_underestimate_rate_pct.toFixed(0)}%`} note="Flights where the plan under-budgets battery by >2%. P90 quantile model vs formula." />
            <Metric label="Disruption model (ROC-AUC)" ml={card.risk_model.roc_auc.toFixed(3)} note={`Ranks risky vs safe flights correctly ${(card.risk_model.roc_auc * 100).toFixed(0)}% of the time. Brier ${card.risk_model.brier}.`} />
          </div>
          {card.real_validation && <RealCheck rv={card.real_validation} />}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <Importance title="What drives battery drain (permutation importance)" data={card.battery_model.feature_importance} color="#2563EB" />
            <Importance title="What drives flight disruption (permutation importance)" data={card.risk_model.feature_importance} color="#EA580C" />
          </div>
        </div>
      )}

      {/* What-if lab */}
      {whatIf && specs.length > 0 && (
        <div className="p-5 rounded-2xl bg-white border border-aeroborder shadow-sm">
          <div className="flex flex-wrap items-end justify-between gap-3 mb-4">
            <div>
              <h3 className="text-sm font-bold text-navy flex items-center gap-2"><Sparkles className="w-4 h-4 text-violet-600" /> What-if lab — move any condition, the model re-predicts instantly</h3>
              <p className="text-[11px] text-slate-500">Starts from the live web weather reading. Try a Delhi scenario:</p>
            </div>
            <div className="flex flex-wrap gap-1.5">
              <button onClick={() => applyPreset('live')} className={`px-3 py-1.5 rounded-lg text-[11px] font-semibold border ${preset === 'live' ? 'bg-navy text-white border-navy' : 'border-aeroborder hover:bg-slate-50'}`}>Live now</button>
              {PRESETS.map((p) => (
                <button key={p.id} title={p.hint} onClick={() => applyPreset(p.id)} className={`px-3 py-1.5 rounded-lg text-[11px] font-semibold border ${preset === p.id ? 'bg-navy text-white border-navy' : 'border-aeroborder hover:bg-slate-50'}`}>{p.label}</button>
              ))}
            </div>
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
            <div className="lg:col-span-2 grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3">
              {specs.map((s) => {
                const v = whatIf[s.name] ?? s.reference ?? s.min;
                return (
                  <label key={s.name} className="block">
                    <div className="flex justify-between text-[11px]">
                      <span className="text-slate-600 font-medium">{s.label}</span>
                      <span className="font-mono font-bold text-navy">{Number(v).toFixed(STEP[s.name] < 1 ? (STEP[s.name] < 0.1 ? 2 : 1) : 0)} {s.unit === '0-1' || s.unit === '0-150' ? '' : s.unit}</span>
                    </div>
                    <input
                      type="range" min={s.min} max={s.max} step={STEP[s.name] ?? 1} value={v}
                      onChange={(e) => { setPreset('custom'); setWhatIf({ ...whatIf, [s.name]: Number(e.target.value) }); }}
                      className="w-full accent-teal-700"
                    />
                  </label>
                );
              })}
            </div>
            <div className="space-y-3">
              {whatIfPred && (
                <>
                  <div className="flex flex-col items-center p-3 rounded-xl bg-slate-50 border border-slate-200">
                    <RiskGauge score={whatIfPred.risk_score} level={whatIfPred.risk_level} size={170} />
                    <StatusBadge status={whatIfPred.risk_score >= 60 ? 'CRITICAL' : whatIfPred.risk_score >= 35 ? 'HIGH' : whatIfPred.risk_score >= 15 ? 'MEDIUM' : 'LOW'} size="sm" />
                    <p className="text-[11px] text-slate-600 mt-2 text-center">
                      {whatIfPred.risk_score >= 60 ? 'Ground the flight — conditions exceed safe envelope.'
                        : whatIfPred.risk_score >= 35 ? 'Fly only with raised reserve and reroute away from drivers.'
                        : whatIfPred.risk_score >= 15 ? 'Fly with monitoring.' : 'Clear to dispatch.'}
                    </p>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-50 border border-slate-200"><BatteryCompare p={whatIfPred} /></div>
                  <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-2">Risk drivers</div>
                    <DriverBars drivers={whatIfPred.risk_drivers} kind="risk" />
                    <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-2 mt-3">Battery drivers</div>
                    <DriverBars drivers={whatIfPred.battery_drivers} kind="battery" />
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Route board */}
      <div className="p-5 rounded-2xl bg-white border border-aeroborder shadow-sm">
        <h3 className="text-sm font-bold text-navy flex items-center gap-2"><Route className="w-4 h-4 text-teal-700" /> ML dispatch board — every depot corridor scored with live weather</h3>
        <p className="text-[11px] text-slate-500 mb-3">Same wind hits each corridor differently (headwind vs tailwind), so the ML ranks routes, not just the city.</p>
        {!board ? (
          <div className="py-6 text-center text-xs text-slate-400">Scoring corridors…</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-[10px] uppercase tracking-wider text-slate-500 border-b border-aeroborder">
                  <th className="py-2 pr-3">Corridor</th><th className="py-2 pr-3">Distance</th><th className="py-2 pr-3">Wind</th>
                  <th className="py-2 pr-3">Formula</th><th className="py-2 pr-3">ML P90 battery</th><th className="py-2 pr-3">ML risk</th><th className="py-2">Top driver</th>
                </tr>
              </thead>
              <tbody>
                {board.slice(0, 12).map((r) => (
                  <tr key={`${r.origin_depot_id}-${r.destination_depot_id}`} className="border-b border-slate-100 hover:bg-slate-50 cursor-pointer"
                      onClick={() => { setOriginId(r.origin_depot_id); setDestId(r.destination_depot_id); window.scrollTo({ top: 0, behavior: 'smooth' }); }}>
                    <td className="py-2 pr-3 font-semibold text-navy">{r.origin} <span className="text-slate-400">→</span> {r.destination}</td>
                    <td className="py-2 pr-3 font-mono">{r.distance_km} km</td>
                    <td className="py-2 pr-3">{r.wind_rel_angle_deg < 60 ? 'headwind' : r.wind_rel_angle_deg > 120 ? 'tailwind' : 'crosswind'}</td>
                    <td className="py-2 pr-3 font-mono text-slate-400">{r.formula_battery_pct}%</td>
                    <td className="py-2 pr-3 font-mono font-bold text-navy">{r.battery_p90_pct}%</td>
                    <td className="py-2 pr-3"><span className="font-mono font-bold mr-1.5" style={{ color: levelColor(r.risk_level) }}>{r.risk_score}</span><StatusBadge status={r.risk_level} size="sm" showIcon={false} /></td>
                    <td className="py-2 text-slate-600">{r.top_driver ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};

export default MLEnginePage;
