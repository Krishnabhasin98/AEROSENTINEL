import React, { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import {
  LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid, Legend,
} from 'recharts';
import {
  Radar, Bird, Play, Pause, RotateCcw, FlaskConical, ShieldCheck, Layers, Activity,
  Crosshair, Timer, Plane, MousePointerClick, X, Sparkles, Network, TrendingDown, Zap,
} from 'lucide-react';
import { useAppStore } from '../stores/useAppStore';
import {
  SwarmEngine, Mode, SimStats, SimEvent, StressPoint, runScenario, toLatLng, toXY,
  DEFAULT_HUBS, DEFAULT_HAZARDS, HubDef, HazardDef, LEVELS, LANE_OFFSETS, SEP_H, SEP_V,
} from '../swarm/engine';

// Eastbound levels in cool colours, westbound in warm colours
const PALETTE = ['#22d3ee', '#60a5fa', '#a78bfa', '#2dd4bf', '#fbbf24', '#fb923c', '#f472b6', '#a3e635'];
const NAIVE_COLOR = '#e2e8f0';
const CONFLICT = '#ff2d55';
const SPEEDS = [15, 30, 60, 120];
const STRESS_COUNTS = [1000, 2500, 5000, 7500, 10000];

const fmt = (n: number) => Math.round(n).toLocaleString('en-IN');

interface Affine { ox: number; oy: number; ax: number; ay: number; bx: number; by: number; mpp: number }

function getAffine(map: L.Map): Affine {
  const p0 = map.latLngToContainerPoint(toLatLng(0, 0));
  const pE = map.latLngToContainerPoint(toLatLng(10000, 0));
  const pN = map.latLngToContainerPoint(toLatLng(0, 10000));
  const ax = (pE.x - p0.x) / 1e4, ay = (pE.y - p0.y) / 1e4;
  const bx = (pN.x - p0.x) / 1e4, by = (pN.y - p0.y) / 1e4;
  return { ox: p0.x, oy: p0.y, ax, ay, bx, by, mpp: Math.hypot(ax, ay) };
}

function drawFrame(
  e: SwarmEngine,
  map: L.Map,
  ctxs: { base: CanvasRenderingContext2D; trail: CanvasRenderingContext2D; top: CanvasRenderingContext2D },
  size: { w: number; h: number },
  now: number,
  clearTrails: boolean,
) {
  const A = getAffine(map);
  const X = (x: number, y: number) => A.ox + x * A.ax + y * A.bx;
  const Y = (x: number, y: number) => A.oy + x * A.ay + y * A.by;
  const swarm = e.mode === 'swarm';
  const { base, trail, top } = ctxs;
  const zoom = map.getZoom();

  // ---------------- base layer: hazards, corridors, hubs
  base.clearRect(0, 0, size.w, size.h);
  for (const h of e.hazards) {
    const cx = X(h.x, h.y), cy = Y(h.x, h.y), r = h.r * A.mpp;
    let fill = 'rgba(52,211,153,0.10)', stroke = 'rgba(52,211,153,0.55)';
    if (h.kind === 'RED') { fill = 'rgba(255,45,85,0.13)'; stroke = 'rgba(255,45,85,0.85)'; }
    if (h.kind === 'OBSTACLE') { fill = 'rgba(251,146,60,0.14)'; stroke = 'rgba(251,146,60,0.8)'; }
    if (h.kind === 'FLOCK') {
      const pulse = 0.5 + 0.5 * Math.sin(now / 300);
      fill = h.known ? `rgba(251,191,36,${0.12 + pulse * 0.08})` : `rgba(192,132,252,${0.12 + pulse * 0.1})`;
      stroke = h.known ? 'rgba(251,191,36,0.95)' : 'rgba(192,132,252,0.9)';
    }
    const g = base.createRadialGradient(cx, cy, 0, cx, cy, Math.max(r, 1));
    g.addColorStop(0, fill.replace(/[\d.]+\)$/, '0.02)'));
    g.addColorStop(1, fill);
    base.fillStyle = g;
    base.beginPath();
    base.arc(cx, cy, Math.max(r, 2), 0, Math.PI * 2);
    base.fill();
    base.setLineDash(h.kind === 'RED' ? [6, 4] : []);
    base.strokeStyle = stroke;
    base.lineWidth = h.kind === 'RED' ? 1.6 : 1.1;
    base.stroke();
    base.setLineDash([]);
    if (zoom >= 11 || h.kind === 'FLOCK') {
      base.font = '600 10px Inter, system-ui, sans-serif';
      base.textAlign = 'center';
      base.fillStyle = stroke;
      const label = h.kind === 'FLOCK' ? (h.known ? `${h.name} · SHARED BY SWARM` : `${h.name} · UNDETECTED`) : h.name;
      base.fillText(label.toUpperCase(), cx, cy - r - 6);
    }
  }

  // corridors
  base.lineWidth = swarm ? 0.8 : 1.2;
  for (const t of e.tracks) {
    base.strokeStyle = swarm ? PALETTE[t.colorIdx] : NAIVE_COLOR;
    base.globalAlpha = swarm ? 0.16 : 0.18;
    base.beginPath();
    for (let k = 0; k < t.pts.length; k += 2) {
      const px = X(t.pts[k], t.pts[k + 1]), py = Y(t.pts[k], t.pts[k + 1]);
      if (k === 0) base.moveTo(px, py); else base.lineTo(px, py);
    }
    base.stroke();
  }
  base.globalAlpha = 1;

  // hubs
  for (const hub of e.hubs) {
    const cx = X(hub.x, hub.y), cy = Y(hub.x, hub.y);
    const ring = 12 + ((now / 40) % 26);
    base.strokeStyle = `rgba(45,212,191,${1 - (ring - 12) / 26})`;
    base.lineWidth = 2;
    base.beginPath(); base.arc(cx, cy, ring, 0, Math.PI * 2); base.stroke();
    const g = base.createRadialGradient(cx, cy, 0, cx, cy, 14);
    g.addColorStop(0, 'rgba(255,255,255,0.95)');
    g.addColorStop(0.4, 'rgba(45,212,191,0.9)');
    g.addColorStop(1, 'rgba(45,212,191,0)');
    base.fillStyle = g;
    base.beginPath(); base.arc(cx, cy, 14, 0, Math.PI * 2); base.fill();
    base.font = '700 11px Inter, system-ui, sans-serif';
    base.textAlign = 'left';
    base.fillStyle = '#ffffff';
    base.fillText(hub.short, cx + 16, cy - 2);
    base.font = '500 9px Inter, system-ui, sans-serif';
    base.fillStyle = 'rgba(148,163,184,0.95)';
    base.fillText('VERTIPORT', cx + 16, cy + 9);
  }

  // ---------------- trail layer: glowing drones
  if (clearTrails) {
    trail.clearRect(0, 0, size.w, size.h);
  } else {
    trail.globalCompositeOperation = 'destination-out';
    trail.fillStyle = 'rgba(0,0,0,0.32)';
    trail.fillRect(0, 0, size.w, size.h);
  }
  trail.globalCompositeOperation = 'lighter';
  trail.globalAlpha = zoom <= 11 ? 0.5 : 0.8;
  const sz = zoom <= 10 ? 1.3 : zoom === 11 ? 1.6 : zoom === 12 ? 2.2 : 3;
  const half = sz / 2;
  const N = e.N;
  const colorOf = new Uint8Array(N);
  for (let i = 0; i < N; i++) colorOf[i] = e.st[i] === 1 ? e.tracks[e.trk[i]].colorIdx : 255;
  const passes = swarm ? PALETTE.length : 1;
  for (let c = 0; c < passes; c++) {
    trail.fillStyle = swarm ? PALETTE[c] : NAIVE_COLOR;
    for (let i = 0; i < N; i++) {
      if (colorOf[i] === 255 || (swarm && colorOf[i] !== c)) continue;
      const px = X(e.x[i], e.y[i]), py = Y(e.x[i], e.y[i]);
      if (px < -4 || py < -4 || px > size.w + 4 || py > size.h + 4) continue;
      trail.fillRect(px - half, py - half, sz, sz);
    }
  }
  trail.globalCompositeOperation = 'source-over';
  trail.globalAlpha = 1;

  // ---------------- top layer: conflicts, broadcast pulses, flock birds
  top.clearRect(0, 0, size.w, size.h);
  top.strokeStyle = CONFLICT;
  top.fillStyle = 'rgba(255,45,85,0.85)';
  top.lineWidth = 1.2;
  top.beginPath();
  const cr = 3.5 + Math.sin(now / 120) * 1.2;
  for (let i = 0; i < N; i++) {
    if (!e.cf[i]) continue;
    const px = X(e.x[i], e.y[i]), py = Y(e.x[i], e.y[i]);
    if (px < -6 || py < -6 || px > size.w + 6 || py > size.h + 6) continue;
    top.moveTo(px + cr, py);
    top.arc(px, py, cr, 0, Math.PI * 2);
  }
  top.globalAlpha = 0.9;
  top.stroke();
  top.globalAlpha = 1;

  for (const h of e.hazards) {
    if (h.kind !== 'FLOCK') continue;
    const cx = X(h.x, h.y), cy = Y(h.x, h.y), r = h.r * A.mpp;
    top.fillStyle = h.known ? '#fde68a' : '#e9d5ff';
    for (let k = 0; k < 42; k++) {
      const ang = (k / 42) * Math.PI * 2 + (now / 1000) * (0.5 + (k % 5) * 0.12) * (k % 2 ? 1 : -1);
      const rad = r * (0.2 + 0.7 * (((k * 37) % 100) / 100));
      const bx = cx + Math.cos(ang) * rad, by = cy + Math.sin(ang) * rad;
      top.beginPath();
      top.moveTo(bx - 3, by - 1.5); top.lineTo(bx, by + 0.5); top.lineTo(bx + 3, by - 1.5);
      top.strokeStyle = top.fillStyle as string;
      top.lineWidth = 1;
      top.stroke();
    }
  }

  const maxR = Math.hypot(size.w, size.h);
  e.pulses = e.pulses.filter((p) => now - p.born < 2600);
  for (const p of e.pulses) {
    const k = (now - p.born) / 2600;
    const px = X(p.x, p.y), py = Y(p.x, p.y);
    for (let w = 0; w < 3; w++) {
      const kk = Math.max(0, k - w * 0.12);
      if (kk <= 0) continue;
      top.strokeStyle = `rgba(251,191,36,${(1 - kk) * (0.9 - w * 0.25)})`;
      top.lineWidth = 3 - w;
      top.beginPath(); top.arc(px, py, kk * maxR, 0, Math.PI * 2); top.stroke();
    }
    top.fillStyle = `rgba(251,191,36,${1 - k})`;
    top.font = '800 12px Inter, system-ui, sans-serif';
    top.textAlign = 'center';
    top.fillText('HAZARD BROADCAST → ALL DRONES', px, py - 14);
    top.beginPath(); top.arc(px, py, 5, 0, Math.PI * 2); top.fill();
  }
}

// ----------------------------------------------------------------------------- UI pieces
const StatTile: React.FC<{
  icon: React.ElementType; label: string; value: string; sub?: string; tone?: 'ok' | 'bad' | 'warn' | 'info';
}> = ({ icon: Icon, label, value, sub, tone = 'info' }) => {
  const toneCls = {
    ok: 'text-emerald-300', bad: 'text-rose-400', warn: 'text-amber-300', info: 'text-cyan-200',
  }[tone];
  return (
    <div className="rounded-xl border border-white/10 bg-slate-950/70 backdrop-blur-md px-3 py-2 min-w-[150px]">
      <div className="flex items-center gap-1.5 text-[9px] font-bold tracking-[0.14em] text-slate-400 uppercase">
        <Icon className="w-3 h-3" /> {label}
      </div>
      <div className={`font-mono text-xl font-bold leading-tight tabular-nums ${toneCls}`}>{value}</div>
      {sub && <div className="text-[9px] text-slate-500 leading-tight">{sub}</div>}
    </div>
  );
};

const Gauge: React.FC<{ pct: number }> = ({ pct }) => {
  const r = 46, c = 2 * Math.PI * r;
  const color = pct >= 99 ? '#34d399' : pct >= 90 ? '#fbbf24' : '#ff2d55';
  return (
    <div className="relative w-[124px] h-[124px]">
      <svg viewBox="0 0 120 120" className="w-full h-full -rotate-90">
        <circle cx="60" cy="60" r={r} stroke="rgba(255,255,255,0.08)" strokeWidth="10" fill="none" />
        <circle
          cx="60" cy="60" r={r} stroke={color} strokeWidth="10" fill="none" strokeLinecap="round"
          strokeDasharray={c} strokeDashoffset={c * (1 - Math.max(0, Math.min(100, pct)) / 100)}
          style={{ transition: 'stroke-dashoffset 0.4s, stroke 0.4s', filter: `drop-shadow(0 0 6px ${color})` }}
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <span className="font-mono text-2xl font-black text-white tabular-nums">{pct.toFixed(pct >= 99.9 ? 2 : 1)}%</span>
        <span className="text-[8px] font-bold tracking-[0.16em] text-slate-400">SEPARATION</span>
      </div>
    </div>
  );
};

const Sparkline: React.FC<{ data: number[]; color: string }> = ({ data, color }) => {
  if (data.length < 2) return <div className="h-10" />;
  const max = Math.max(1, ...data);
  const pts = data.map((v, i) => `${(i / (data.length - 1)) * 200},${40 - (v / max) * 36}`).join(' ');
  return (
    <svg viewBox="0 0 200 40" className="w-full h-10" preserveAspectRatio="none">
      <polyline points={`0,40 ${pts} 200,40`} fill={color} opacity="0.15" />
      <polyline points={pts} fill="none" stroke={color} strokeWidth="1.5" />
    </svg>
  );
};

// ----------------------------------------------------------------------------- page
export const SwarmLabPage: React.FC = () => {
  const depots = useAppStore((s) => s.depots);
  const observations = useAppStore((s) => s.observations);

  // Hubs and hazards come from the live AeroSentinel registry when available
  const hubs: HubDef[] = useMemo(
    () => DEFAULT_HUBS.map((h) => {
      const d = depots.find((x) => x.code === h.code);
      return d ? { ...h, lat: d.latitude, lng: d.longitude, name: d.name } : h;
    }),
    [depots],
  );
  const hazards: HazardDef[] = useMemo(() => {
    const mapped: HazardDef[] = observations
      .filter((o) => o.category === 'RESTRICTED_ZONE' || o.category === 'OBSTACLE' || o.category === 'BIRD_HOTSPOT')
      .map((o) => ({
        name: o.name,
        kind: o.category === 'RESTRICTED_ZONE' ? 'RED' : o.category === 'OBSTACLE' ? 'OBSTACLE' : 'BIRD',
        lat: o.latitude,
        lng: o.longitude,
        r: o.radius_m,
      }));
    return mapped.length ? mapped : DEFAULT_HAZARDS;
  }, [observations]);
  const worldKey = JSON.stringify([hubs, hazards]);
  const liveRegistry = observations.length > 0;

  const [mode, setMode] = useState<Mode>('swarm');
  const [draftCount, setDraftCount] = useState(10000);
  const [count, setCount] = useState(10000);
  const [speed, setSpeed] = useState(30);
  const [running, setRunning] = useState(true);
  const [seed, setSeed] = useState(1);
  const [stats, setStats] = useState<SimStats | null>(null);
  const [history, setHistory] = useState<number[]>([]);
  const [events, setEvents] = useState<SimEvent[]>([]);
  const [fps, setFps] = useState(0);

  const [stressOpen, setStressOpen] = useState(false);
  const [stressRunning, setStressRunning] = useState(false);
  const [stressProgress, setStressProgress] = useState(0);
  const [stressStage, setStressStage] = useState('');
  const [stressResults, setStressResults] = useState<StressPoint[]>([]);

  const wrapRef = useRef<HTMLDivElement>(null);
  const mapDivRef = useRef<HTMLDivElement>(null);
  const baseRef = useRef<HTMLCanvasElement>(null);
  const trailRef = useRef<HTMLCanvasElement>(null);
  const topRef = useRef<HTMLCanvasElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const engineRef = useRef<SwarmEngine | null>(null);
  const sizeRef = useRef({ w: 0, h: 0 });
  const runningRef = useRef(running);
  const speedRef = useRef(speed);
  const pauseRef = useRef(false);
  const clearRef = useRef(true);
  const movingRef = useRef(false);
  const fpsRef = useRef(0);

  runningRef.current = running;
  speedRef.current = speed;
  pauseRef.current = stressRunning;

  // Debounce the drone-count slider so dragging does not rebuild the swarm every tick
  useEffect(() => {
    const t = setTimeout(() => setCount(draftCount), 350);
    return () => clearTimeout(t);
  }, [draftCount]);

  // (Re)build the engine
  useEffect(() => {
    engineRef.current = new SwarmEngine({ N: count, mode, hubs, hazards, seed });
    clearRef.current = true;
    setHistory([]);
    setEvents([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [count, mode, seed, worldKey]);

  // Map + canvases
  useEffect(() => {
    if (!mapDivRef.current || mapRef.current) return;
    const map = L.map(mapDivRef.current, {
      center: [28.585, 77.2],
      zoom: 11,
      minZoom: 10,
      maxZoom: 15,
      zoomControl: false,
      attributionControl: true,
    });
    // Free OpenStreetMap tiles, turned into a dark "night ops" map with a CSS filter
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap contributors',
      maxZoom: 19,
    }).addTo(map);
    L.control.zoom({ position: 'bottomright' }).addTo(map);
    map.on('movestart zoomstart', () => { movingRef.current = true; });
    map.on('moveend zoomend', () => { movingRef.current = false; clearRef.current = true; });
    map.on('click', (ev: L.LeafletMouseEvent) => {
      const e = engineRef.current;
      if (!e) return;
      const [x, y] = toXY(ev.latlng.lat, ev.latlng.lng);
      e.addFlock(x, y);
    });
    mapRef.current = map;

    const resize = () => {
      const el = wrapRef.current;
      if (!el) return;
      const w = el.clientWidth, h = el.clientHeight;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      sizeRef.current = { w, h };
      for (const c of [baseRef.current, trailRef.current, topRef.current]) {
        if (!c) continue;
        c.width = Math.floor(w * dpr);
        c.height = Math.floor(h * dpr);
        c.style.width = `${w}px`;
        c.style.height = `${h}px`;
        c.getContext('2d')?.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
      map.invalidateSize();
      clearRef.current = true;
    };
    const ro = new ResizeObserver(resize);
    if (wrapRef.current) ro.observe(wrapRef.current);
    resize();

    return () => {
      ro.disconnect();
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Animation loop
  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    let acc = 0;
    let frames = 0, fpsT = last;
    const frame = (now: number) => {
      const e = engineRef.current, map = mapRef.current;
      const realDt = Math.min(0.1, (now - last) / 1000);
      last = now;
      if (e && runningRef.current && !pauseRef.current) {
        acc += realDt * speedRef.current;
        let n = 0;
        while (acc >= 1 && n < 3) { e.step(1); acc -= 1; n++; }
        if (n === 3) acc = Math.min(acc, 1);
      }
      const b = baseRef.current?.getContext('2d'), t = trailRef.current?.getContext('2d'), tp = topRef.current?.getContext('2d');
      if (e && map && b && t && tp && sizeRef.current.w > 0) {
        drawFrame(e, map, { base: b, trail: t, top: tp }, sizeRef.current, now, clearRef.current || movingRef.current);
        clearRef.current = false;
      }
      frames++;
      if (now - fpsT > 1000) { fpsRef.current = Math.round((frames * 1000) / (now - fpsT)); frames = 0; fpsT = now; }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, []);

  // HUD refresh
  useEffect(() => {
    const id = setInterval(() => {
      const e = engineRef.current;
      if (!e) return;
      const s = e.stats();
      setStats(s);
      setHistory((h) => [...h.slice(-89), s.conflictsNow]);
      setEvents(e.events.slice(0, 7));
      setFps(fpsRef.current);
    }, 300);
    return () => clearInterval(id);
  }, []);

  const releaseFlock = () => engineRef.current?.addFlock();
  const clearFlocks = () => engineRef.current?.clearFlocks();

  const runStress = async () => {
    setStressOpen(true);
    setStressRunning(true);
    setStressResults([]);
    setStressProgress(0);
    const out: StressPoint[] = [];
    const total = STRESS_COUNTS.length * 2;
    let done = 0;
    for (const N of STRESS_COUNTS) {
      setStressStage(`Without swarm · ${fmt(N)} drones`);
      const nv = await runScenario('naive', N, 90, hubs, hazards);
      setStressProgress(++done / total);
      setStressStage(`With swarm · ${fmt(N)} drones`);
      const sw = await runScenario('swarm', N, 90, hubs, hazards);
      setStressProgress(++done / total);
      out.push({
        drones: N,
        naiveConflicts: Math.round(nv.conflicts),
        swarmConflicts: Math.round(sw.conflicts * 10) / 10,
        naiveSeparation: Math.round(nv.separation * 10) / 10,
        swarmSeparation: Math.round(sw.separation * 100) / 100,
        naiveRedIncursions: nv.redIncursions,
        swarmRedIncursions: sw.redIncursions,
      });
      setStressResults([...out]);
    }
    setStressStage('Complete');
    setStressRunning(false);
  };

  // Capacity maths for the explainer
  const capacity = useMemo(() => {
    const e = new SwarmEngine({ N: 12, mode: 'swarm', hubs, hazards });
    const lens = e.basePaths.map((p) => {
      let s = 0;
      for (let i = 0; i < p.length / 2 - 1; i++) s += Math.hypot(p[i * 2 + 2] - p[i * 2], p[i * 2 + 3] - p[i * 2 + 1]);
      return s;
    });
    const avgKm = lens.reduce((a, b) => a + b, 0) / lens.length / 1000;
    const perRoute = count / lens.length;
    const single = (avgKm * 1000) / perRoute;
    return { routes: lens.length, avgKm, perRoute, single, swarm: single * LANE_OFFSETS.length };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [worldKey, count]);

  const swarmOn = mode === 'swarm';
  const s = stats;
  const last = stressResults[stressResults.length - 1];

  return (
    <div className="space-y-5">
      {/* ======================= LIVE LAB ======================= */}
      <div
        ref={wrapRef}
        className="relative rounded-2xl overflow-hidden border border-slate-800 bg-[#05070d] shadow-2xl h-[calc(100vh-8.5rem)] min-h-[600px]"
      >
        <div ref={mapDivRef} className="absolute inset-0 z-0 swarm-lab-map" />
        <canvas ref={baseRef} className="absolute inset-0 z-[400] pointer-events-none" />
        <canvas ref={trailRef} className="absolute inset-0 z-[401] pointer-events-none" />
        <canvas ref={topRef} className="absolute inset-0 z-[402] pointer-events-none" />
        <div className="absolute inset-0 z-[403] pointer-events-none bg-[radial-gradient(ellipse_at_center,transparent_55%,rgba(2,6,23,0.75))]" />

        {/* Title */}
        <div className="absolute top-4 left-4 z-[500] pointer-events-none">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-cyan-400 to-violet-500 flex items-center justify-center shadow-[0_0_24px_rgba(34,211,238,0.6)]">
              <Network className="w-4.5 h-4.5 text-white" />
            </div>
            <div>
              <h1 className="text-white font-black tracking-[0.18em] text-lg leading-none">SWARM TRAFFIC LAB</h1>
              <p className="text-[10px] text-slate-400 tracking-wider mt-1">
                {fmt(count)} autonomous drones · 4 Delhi NCR vertiports · {capacity.routes} routes
              </p>
            </div>
          </div>
          <div className="mt-2 flex items-center gap-2">
            <span className={`px-2 py-0.5 rounded-md text-[10px] font-black tracking-widest border ${
              swarmOn ? 'text-cyan-200 border-cyan-400/50 bg-cyan-500/15' : 'text-rose-300 border-rose-400/50 bg-rose-500/15'
            }`}>
              {swarmOn ? '● SWARM INTELLIGENCE ACTIVE' : '● NO COORDINATION (SINGLE LINE)'}
            </span>
            <span className="px-2 py-0.5 rounded-md text-[10px] font-bold text-slate-300 border border-white/10 bg-white/5">
              {liveRegistry ? 'Hazards: live AeroSentinel registry' : 'Hazards: built-in registry'}
            </span>
          </div>
        </div>

        {/* Gauge */}
        <div className="absolute top-4 right-4 z-[500] flex items-start gap-3">
          <div className="rounded-2xl border border-white/10 bg-slate-950/70 backdrop-blur-md p-2 flex flex-col items-center">
            <Gauge pct={s?.separationPct ?? 100} />
            <span className="text-[9px] text-slate-500 mt-0.5">of airborne drones keep {SEP_H} m / {SEP_V} m</span>
          </div>
        </div>

        {/* Left stats */}
        <div className="absolute left-4 top-[108px] z-[500] grid grid-cols-1 gap-2">
          <StatTile icon={Plane} label="Airborne" value={fmt(s?.airborne ?? 0)} sub={`${fmt(s?.queued ?? 0)} waiting for a slot`} />
          <StatTile
            icon={Crosshair}
            label="Live conflicts"
            value={fmt(s?.conflictsNow ?? 0)}
            sub={`drone pairs closer than ${SEP_H} m`}
            tone={(s?.conflictsNow ?? 0) === 0 ? 'ok' : (s?.conflictsNow ?? 0) < 20 ? 'warn' : 'bad'}
          />
          <StatTile
            icon={ShieldCheck}
            label="Red-zone breaches"
            value={fmt(s?.redIncursions ?? 0)}
            sub="IGI, Central Vista, Safdarjung, Hindon"
            tone={(s?.redIncursions ?? 0) === 0 ? 'ok' : 'bad'}
          />
          <StatTile icon={Bird} label="Rerouting now" value={fmt(s?.rerouting ?? 0)} sub={(s?.holding ?? 0) > 0 ? `${fmt(s?.holding ?? 0)} holding short (red zone blocks detour)` : "around shared bird flocks"} tone="warn" />
          <StatTile icon={Zap} label="Deliveries / hr" value={fmt(s?.deliveriesPerHour ?? 0)} sub={`${fmt(s?.deliveries ?? 0)} completed`} tone="ok" />
          <StatTile
            icon={Timer}
            label="Sim clock"
            value={`${Math.floor((s?.simTime ?? 0) / 60)}m ${String(Math.floor((s?.simTime ?? 0) % 60)).padStart(2, '0')}s`}
            sub={`${speed}× real time · ${fps} fps · ${(s?.stepMs ?? 0).toFixed(1)} ms/step`}
          />
        </div>

        {/* Right: conflicts sparkline + event feed */}
        <div className="absolute right-4 top-[180px] z-[500] w-[290px] space-y-2">
          <div className="rounded-xl border border-white/10 bg-slate-950/70 backdrop-blur-md p-3">
            <div className="flex items-center justify-between text-[9px] font-bold tracking-[0.14em] text-slate-400 uppercase">
              <span className="flex items-center gap-1.5"><Activity className="w-3 h-3" /> Live conflicts</span>
              <span className="font-mono text-slate-300">{fmt(s?.conflictsNow ?? 0)}</span>
            </div>
            <Sparkline data={history} color={(s?.conflictsNow ?? 0) > 20 ? CONFLICT : '#34d399'} />
          </div>
          <div className="rounded-xl border border-white/10 bg-slate-950/70 backdrop-blur-md p-3">
            <div className="flex items-center gap-1.5 text-[9px] font-bold tracking-[0.14em] text-slate-400 uppercase mb-2">
              <Radar className="w-3 h-3" /> Swarm event feed
            </div>
            <div className="space-y-1.5 max-h-[180px] overflow-hidden">
              {events.length === 0 && (
                <p className="text-[10px] text-slate-500">Click anywhere on the map to release a bird flock into the corridors.</p>
              )}
              {events.map((ev, i) => (
                <div key={`${ev.t}-${i}`} className="flex gap-2 text-[10px] leading-snug">
                  <span className="font-mono text-slate-500 shrink-0">T+{Math.floor(ev.t)}s</span>
                  <span className={
                    ev.kind === 'DETECT' ? 'text-amber-300' : ev.kind === 'REDZONE' ? 'text-rose-400' : ev.kind === 'FLOCK' ? 'text-violet-300' : 'text-slate-300'
                  }>{ev.text}</span>
                </div>
              ))}
            </div>
          </div>
          {swarmOn && (
            <div className="rounded-xl border border-white/10 bg-slate-950/70 backdrop-blur-md p-3">
              <div className="flex items-center gap-1.5 text-[9px] font-bold tracking-[0.14em] text-slate-400 uppercase mb-2">
                <Layers className="w-3 h-3" /> Altitude layers
              </div>
              <div className="grid grid-cols-2 gap-x-3 gap-y-1">
                {LEVELS.map((lv, g) => lv.map((alt, k) => (
                  <div key={`${g}-${k}`} className="flex items-center gap-1.5 text-[10px] text-slate-300">
                    <span className="w-2 h-2 rounded-full" style={{ background: PALETTE[g * 4 + k], boxShadow: `0 0 6px ${PALETTE[g * 4 + k]}` }} />
                    {alt} m <span className="text-slate-500">{g === 0 ? 'east' : 'west'}</span>
                  </div>
                )))}
              </div>
            </div>
          )}
        </div>

        {/* Control bar */}
        <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-[500] w-[min(1120px,calc(100%-2rem))]">
          <div className="rounded-2xl border border-white/10 bg-slate-950/80 backdrop-blur-xl p-3 flex flex-wrap items-center gap-3 shadow-[0_10px_40px_rgba(0,0,0,0.6)]">
            <button
              onClick={() => setMode(swarmOn ? 'naive' : 'swarm')}
              className={`relative flex items-center gap-3 pl-2 pr-4 py-2 rounded-xl border transition-all ${
                swarmOn
                  ? 'border-cyan-400/60 bg-cyan-500/15 shadow-[0_0_24px_rgba(34,211,238,0.35)]'
                  : 'border-rose-400/60 bg-rose-500/15 shadow-[0_0_24px_rgba(255,45,85,0.3)]'
              }`}
            >
              <span className={`w-11 h-6 rounded-full relative transition-colors ${swarmOn ? 'bg-cyan-400' : 'bg-slate-600'}`}>
                <span className={`absolute top-0.5 w-5 h-5 rounded-full bg-white shadow transition-all ${swarmOn ? 'left-[22px]' : 'left-0.5'}`} />
              </span>
              <span className="text-left">
                <span className="block text-[9px] font-bold tracking-[0.14em] text-slate-400">SWARM INTELLIGENCE</span>
                <span className={`block text-sm font-black ${swarmOn ? 'text-cyan-200' : 'text-rose-300'}`}>{swarmOn ? 'ON' : 'OFF'}</span>
              </span>
            </button>

            <div className="flex-1 min-w-[150px]">
              <div className="flex items-center justify-between text-[9px] font-bold tracking-[0.14em] text-slate-400">
                <span>DRONES IN DELHI AIRSPACE</span>
                <span className="font-mono text-sm text-white">{fmt(draftCount)}</span>
              </div>
              <input
                type="range" min={500} max={15000} step={500} value={draftCount}
                onChange={(ev) => setDraftCount(Number(ev.target.value))}
                className="w-full accent-cyan-400"
              />
            </div>

            <div className="flex items-center gap-1 rounded-xl border border-white/10 p-1">
              {SPEEDS.map((sp) => (
                <button
                  key={sp}
                  onClick={() => setSpeed(sp)}
                  className={`px-2 py-1 rounded-lg text-[11px] font-bold font-mono ${speed === sp ? 'bg-white text-slate-900' : 'text-slate-300 hover:bg-white/10'}`}
                >
                  {sp}×
                </button>
              ))}
            </div>

            <button
              onClick={() => setRunning(!running)}
              className="w-9 h-9 rounded-xl border border-white/10 text-white flex items-center justify-center hover:bg-white/10"
              title={running ? 'Pause' : 'Play'}
            >
              {running ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
            </button>
            <button
              onClick={() => setSeed((x) => x + 1)}
              className="w-9 h-9 rounded-xl border border-white/10 text-white flex items-center justify-center hover:bg-white/10"
              title="Reset simulation"
            >
              <RotateCcw className="w-4 h-4" />
            </button>
            <button
              onClick={releaseFlock}
              onContextMenu={(ev) => { ev.preventDefault(); clearFlocks(); }}
              className="flex items-center gap-1.5 px-3 h-9 rounded-xl border border-violet-400/50 bg-violet-500/15 text-violet-200 text-xs font-bold hover:bg-violet-500/25"
              title="Release a bird flock on a random corridor (right-click to clear flocks)"
            >
              <Bird className="w-4 h-4" /> Bird flock
            </button>
            <button
              onClick={runStress}
              disabled={stressRunning}
              className="flex items-center gap-1.5 px-3 h-9 rounded-xl bg-gradient-to-r from-cyan-500 to-violet-500 text-white text-xs font-black tracking-wide shadow-[0_0_20px_rgba(139,92,246,0.45)] hover:brightness-110 disabled:opacity-60"
            >
              <FlaskConical className="w-4 h-4" /> 10K STRESS TEST
            </button>
          </div>
          <p className="mt-1.5 text-center text-[10px] text-slate-500 flex items-center justify-center gap-1">
            <MousePointerClick className="w-3 h-3" /> Click anywhere on the map to drop a bird flock · scroll to zoom into a corridor
          </p>
        </div>

        {/* Stress test overlay */}
        {stressOpen && (
          <div className="absolute inset-0 z-[600] bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-6">
            <div className="w-full max-w-4xl rounded-2xl border border-white/10 bg-[#070b14] p-5 shadow-2xl">
              <div className="flex items-start justify-between">
                <div>
                  <h2 className="text-white font-black tracking-[0.14em] flex items-center gap-2">
                    <FlaskConical className="w-5 h-5 text-violet-400" /> CAPACITY STRESS TEST
                  </h2>
                  <p className="text-[11px] text-slate-400 mt-1">
                    Each scenario flies 90 simulated seconds over Delhi NCR with a bird flock released halfway,
                    first with no coordination, then with swarm intelligence.
                  </p>
                </div>
                <button onClick={() => !stressRunning && setStressOpen(false)} className="text-slate-400 hover:text-white disabled:opacity-40" disabled={stressRunning}>
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="mt-4">
                <div className="flex justify-between text-[10px] text-slate-400 mb-1">
                  <span>{stressStage}</span>
                  <span className="font-mono">{Math.round(stressProgress * 100)}%</span>
                </div>
                <div className="h-1.5 rounded-full bg-white/10 overflow-hidden">
                  <div className="h-full bg-gradient-to-r from-cyan-400 to-violet-500 transition-all" style={{ width: `${stressProgress * 100}%` }} />
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-5">
                <div className="rounded-xl border border-white/10 p-3">
                  <p className="text-[10px] font-bold tracking-[0.14em] text-slate-400 mb-2">AVG LIVE CONFLICTS (drone pairs &lt; {SEP_H} m)</p>
                  <div className="h-56">
                    <ResponsiveContainer width="100%" height="100%">
                      <LineChart data={stressResults}>
                        <CartesianGrid stroke="rgba(255,255,255,0.06)" />
                        <XAxis dataKey="drones" tickFormatter={(v) => `${v / 1000}k`} stroke="#64748b" fontSize={10} />
                        <YAxis stroke="#64748b" fontSize={10} tickFormatter={(v) => (v >= 1000 ? `${Math.round(v / 1000)}k` : v)} />
                        <Tooltip contentStyle={{ background: '#0f172a', border: '1px solid #334155', fontSize: 11 }} formatter={(v: any) => fmt(Number(v))} />
                        <Legend wrapperStyle={{ fontSize: 10 }} />
                        <Line type="monotone" dataKey="naiveConflicts" name="Single line (no swarm)" stroke={CONFLICT} strokeWidth={2.5} dot isAnimationActive={false} />
                        <Line type="monotone" dataKey="swarmConflicts" name="Swarm intelligence" stroke="#22d3ee" strokeWidth={2.5} dot isAnimationActive={false} />
                      </LineChart>
                    </ResponsiveContainer>
                  </div>
                </div>
                <div className="rounded-xl border border-white/10 p-3">
                  <p className="text-[10px] font-bold tracking-[0.14em] text-slate-400 mb-2">SEPARATION COMPLIANCE (%)</p>
                  <div className="h-56">
                    <ResponsiveContainer width="100%" height="100%">
                      <LineChart data={stressResults}>
                        <CartesianGrid stroke="rgba(255,255,255,0.06)" />
                        <XAxis dataKey="drones" tickFormatter={(v) => `${v / 1000}k`} stroke="#64748b" fontSize={10} />
                        <YAxis domain={[0, 100]} stroke="#64748b" fontSize={10} />
                        <Tooltip contentStyle={{ background: '#0f172a', border: '1px solid #334155', fontSize: 11 }} />
                        <Legend wrapperStyle={{ fontSize: 10 }} />
                        <Line type="monotone" dataKey="naiveSeparation" name="Single line (no swarm)" stroke={CONFLICT} strokeWidth={2.5} dot isAnimationActive={false} />
                        <Line type="monotone" dataKey="swarmSeparation" name="Swarm intelligence" stroke="#22d3ee" strokeWidth={2.5} dot isAnimationActive={false} />
                      </LineChart>
                    </ResponsiveContainer>
                  </div>
                </div>
              </div>

              {last && (
                <div className="mt-4 grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div className="rounded-xl border border-cyan-400/30 bg-cyan-500/10 p-3">
                    <p className="text-[9px] font-bold tracking-[0.14em] text-cyan-300">AT {fmt(last.drones)} DRONES</p>
                    <p className="text-2xl font-black text-white font-mono">
                      −{last.naiveConflicts > 0 ? Math.min(99.99, (1 - last.swarmConflicts / last.naiveConflicts) * 100).toFixed(2) : '0'}%
                    </p>
                    <p className="text-[10px] text-slate-400">conflicts: {fmt(last.naiveConflicts)} → {last.swarmConflicts}</p>
                  </div>
                  <div className="rounded-xl border border-emerald-400/30 bg-emerald-500/10 p-3">
                    <p className="text-[9px] font-bold tracking-[0.14em] text-emerald-300">SEPARATION KEPT</p>
                    <p className="text-2xl font-black text-white font-mono">{last.swarmSeparation}%</p>
                    <p className="text-[10px] text-slate-400">vs {last.naiveSeparation}% flying a single line</p>
                  </div>
                  <div className="rounded-xl border border-rose-400/30 bg-rose-500/10 p-3">
                    <p className="text-[9px] font-bold tracking-[0.14em] text-rose-300">DGCA RED-ZONE BREACHES</p>
                    <p className="text-2xl font-black text-white font-mono">{fmt(last.naiveRedIncursions)} → {fmt(last.swarmRedIncursions)}</p>
                    <p className="text-[10px] text-slate-400">IGI Airport &amp; Central Vista protected by the planner</p>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* ======================= HOW IT WORKS ======================= */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        <div className="xl:col-span-2 rounded-2xl border border-aeroborder bg-surface p-5 shadow-card">
          <h3 className="text-sm font-bold text-navy flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-tealaccent" /> How the swarm keeps {fmt(count)} drones apart
          </h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mt-4">
            {[
              {
                n: '01', title: 'Corridor planner', icon: ShieldCheck,
                text: 'Every hub-to-hub corridor is bent around DGCA Red Zones (IGI Airport, Central Vista), towers and bird sanctuaries before any drone takes off.',
              },
              {
                n: '02', title: 'Lanes + altitude colouring', icon: Layers,
                text: `Each corridor has ${LANE_OFFSETS.length} parallel lanes. Eastbound and westbound traffic fly different heights, and routes that share airspace are given different levels (graph colouring).`,
              },
              {
                n: '03', title: 'Alignment & spacing', icon: Activity,
                text: 'Each drone watches the drone ahead flying the same way, on any route, and matches its speed to hold a safe gap. Departures wait for a free slot.',
              },
              {
                n: '04', title: 'Separation', icon: Crosshair,
                text: `Where corridors cross, drones closer than ${Math.round(SEP_H * 1.8)} m slide sideways and climb/descend apart; the lower-priority drone yields.`,
              },
              {
                n: '05', title: 'Shared hazard intelligence', icon: Radar,
                text: 'The first drone to spot a bird flock broadcasts it. Every corridor bundle behind it shifts sideways together, keeping all lanes intact.',
              },
              {
                n: '06', title: 'Measured, not claimed', icon: TrendingDown,
                text: 'Conflicts, separation %, red-zone breaches and throughput are measured every simulated second. The 10K stress test compares both modes head-to-head.',
              },
            ].map((c) => (
              <div key={c.n} className="rounded-xl border border-aeroborder p-3 bg-slate-50/60">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-[10px] font-bold text-tealaccent">{c.n}</span>
                  <c.icon className="w-3.5 h-3.5 text-navy" />
                  <span className="text-xs font-bold text-navy">{c.title}</span>
                </div>
                <p className="text-[11px] text-aerotext-secondary mt-1.5 leading-relaxed">{c.text}</p>
              </div>
            ))}
          </div>
        </div>

        <div className="rounded-2xl border border-aeroborder bg-surface p-5 shadow-card">
          <h3 className="text-sm font-bold text-navy flex items-center gap-2">
            <Network className="w-4 h-4 text-tealaccent" /> Why one line cannot work
          </h3>
          <div className="mt-4 space-y-3 text-xs">
            <div className="flex justify-between"><span className="text-aerotext-secondary">Drones in the air</span><span className="font-mono font-bold">{fmt(count)}</span></div>
            <div className="flex justify-between"><span className="text-aerotext-secondary">Hub-to-hub routes</span><span className="font-mono font-bold">{capacity.routes}</span></div>
            <div className="flex justify-between"><span className="text-aerotext-secondary">Average route length</span><span className="font-mono font-bold">{capacity.avgKm.toFixed(1)} km</span></div>
            <div className="flex justify-between"><span className="text-aerotext-secondary">Drones per route</span><span className="font-mono font-bold">{fmt(capacity.perRoute)}</span></div>
            <div className="h-px bg-aeroborder" />
            <div className="rounded-xl bg-rose-50 border border-rose-200 p-3">
              <p className="text-[10px] font-bold text-rose-700 tracking-wider">SINGLE LINE</p>
              <p className="text-xl font-black text-rose-700 font-mono">{capacity.single.toFixed(0)} m apart</p>
              <p className="text-[10px] text-rose-700/80">Below the {SEP_H} m safety minimum{capacity.single < SEP_H ? ': collisions guaranteed' : ' only on paper; overtaking and crossings break it'}</p>
            </div>
            <div className="rounded-xl bg-emerald-50 border border-emerald-200 p-3">
              <p className="text-[10px] font-bold text-emerald-700 tracking-wider">SWARM ({LANE_OFFSETS.length} LANES + OWN ALTITUDE)</p>
              <p className="text-xl font-black text-emerald-700 font-mono">{capacity.swarm.toFixed(0)} m apart</p>
              <p className="text-[10px] text-emerald-700/80">Plus live spacing, separation and hazard sharing in flight</p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default SwarmLabPage;
