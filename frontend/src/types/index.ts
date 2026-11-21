export type DroneStatus = 'AVAILABLE' | 'IN_FLIGHT' | 'CHARGING' | 'MAINTENANCE' | 'OFFLINE';
export type StationStatus = 'AVAILABLE' | 'OCCUPIED' | 'CHARGING' | 'MAINTENANCE';
export type MissionStatus = 'PENDING' | 'IN_PROGRESS' | 'PAUSED' | 'COMPLETED' | 'CANCELLED';
export type SwarmStatus = 'IDLE' | 'ACTIVE' | 'SURVEYING' | 'RETURNING';
export type SeverityLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL' | 'INFO' | 'SUCCESS' | 'WARNING';
export type ObservationCategory = 'OBSTACLE' | 'BIRD_HOTSPOT' | 'RESTRICTED_ZONE' | 'WEATHER_ALERT';

export interface DockingStation {
  id: number;
  depot_id: number;
  station_code: string;
  bay_number: number;
  status: StationStatus;
  power_output_kw: number;
  current_drone_id?: number | null;
  last_service_date?: string;
  created_at: string;
  updated_at: string;
}

export interface Depot {
  id: number;
  code: string;
  name: string;
  latitude: float;
  longitude: float;
  address?: string;
  status: string;
  total_capacity: number;
  stations: DockingStation[];
  available_stations_count?: number;
  occupied_stations_count?: number;
  charging_stations_count?: number;
  created_at: string;
  updated_at: string;
}

type float = number;

export interface Drone {
  id: number;
  drone_code: string;
  model: string;
  serial_number: string;
  latitude: number;
  longitude: number;
  altitude_m: number;
  speed_kmh: number;
  heading_deg: number;
  battery_pct: number;
  health_pct: number;
  status: DroneStatus;
  max_range_km: number;
  battery_capacity_kwh: number;
  consumption_rate_kwh_per_km: number;
  max_payload_kg: number;
  current_depot_id?: number | null;
  current_station_id?: number | null;
  assigned_mission_id?: number | null;
  assigned_swarm_id?: number | null;
  last_telemetry_at: string;
  created_at: string;
  updated_at: string;
}

export interface SwarmTeam {
  id: number;
  name: string;
  code: string;
  status: SwarmStatus;
  survey_area: string;
  mission_objective: string;
  coverage_progress_pct: number;
  detected_obstacles_count: number;
  bird_observations_count: number;
  last_report_at: string;
  drones: Drone[];
}

export interface RouteFactor {
  category: string;
  description: string;
  severity: SeverityLevel;
  impact_pct: number;
}

export interface Mission {
  id: number;
  mission_code: string;
  name: string;
  drone_id?: number | null;
  origin_depot_id: number;
  destination_depot_id: number;
  status: MissionStatus;
  distance_km: number;
  estimated_duration_min: number;
  battery_required_pct: number;
  current_progress_pct: number;
  current_waypoint_index: number;
  risk_score: number;
  risk_level: string;
  risk_factors_json: string;
  route_geometry_geojson: string;
  started_at?: string | null;
  completed_at?: string | null;
  created_at: string;
  updated_at: string;
  drone_code?: string;
  origin_name?: string;
  destination_name?: string;
}

export interface AirspaceObservation {
  id: number;
  category: ObservationCategory;
  name: string;
  latitude: number;
  longitude: number;
  radius_m: number;
  altitude_min_m: number;
  altitude_max_m: number;
  severity: SeverityLevel;
  confidence_pct: number;
  verified: boolean;
  is_hard_constraint: boolean;
  details?: string;
  reported_by_swarm_id?: number | null;
  created_at: string;
  updated_at: string;
}

/** OpenStreetMap restriction layers used by the A* planner (GET /airspace/layers). */
export interface MetroSegment { line: string; colour: string; underground: boolean; coords: [number, number][] }
export interface TallBuilding { name: string; lat: number; lng: number; height_m: number; radius_m: number; height_source: string }
export interface AirspaceLayers {
  source: string | null;
  notes: string[];
  policy: { tower_margin_m: number; hub_takeoff_exempt_m: number; metro_half_width_m: number; metro_cost_multiplier: number; red_zone_margin_m: number };
  metro: { segments: MetroSegment[]; stations: { name: string; lat: number; lng: number }[] };
  towers: TallBuilding[];
}

export interface SystemEvent {
  id: number;
  event_type: string;
  severity: SeverityLevel;
  title: string;
  message: string;
  entity_id?: string | null;
  created_at: string;
}

export interface DashboardKPIs {
  total_drones: number;
  drones_flying: number;
  drones_available: number;
  drones_charging: number;
  drones_maintenance: number;
  active_missions: number;
  total_depots: number;
  total_stations: number;
  available_stations: number;
  airspace_risk_level: string;
  overall_fleet_health_avg: number;
  active_swarms: number;
}

export interface DashboardSummary {
  kpis: DashboardKPIs;
  recent_missions: Mission[];
  recent_events: SystemEvent[];
  risk_alerts: AirspaceObservation[];
}

export interface RoutePlanResponse {
  origin_depot_id: number;
  destination_depot_id: number;
  drone_id: number;
  distance_km: number;
  estimated_duration_min: number;
  battery_required_pct: number;
  current_drone_battery_pct: number;
  remaining_battery_pct: number;
  feasible: boolean;
  rejection_reason?: string | null;
  risk_score: number;
  risk_level: string;
  risk_factors: RouteFactor[];
  route_waypoints: [number, number][];
  routing?: RouteSearchStats | null;
  formula_battery_pct?: number;
  ml?: MLPrediction | null;
}

/** A* corridor search: what it avoided and how much work it did. */
export interface RouteSearchStats {
  algorithm: string;
  found: boolean;
  path_km: number;
  straight_line_km: number;
  detour_km: number;
  zones_avoided: string[];
  red_zones_considered: number;
  hazards_considered: number;
  towers_considered: number;
  towers_exempt_at_hubs: number;
  towers_on_straight_line: number;
  towers_on_route: number;
  tallest_tower_avoided_m: number | null;
  metro_segments_considered: number;
  metro_crossings: number;
  metro_crossings_straight_line: number;
  metro_km_on_route: number;
  metro_km_straight_line: number;
  grid_cells: number;
  nodes_expanded: number;
  compute_ms: number;
}

// ---------------------------------------------------------------- AI/ML Risk Engine
export interface MLDriver {
  feature: string;
  label: string;
  value: number;
  display: string;
  battery_delta_pct: number;
  risk_delta_pts: number;
}

export interface MLPrediction {
  model_version: string;
  inputs: Record<string, number>;
  battery_pct: number;
  battery_p90_pct: number;
  formula_battery_pct: number;
  disruption_probability: number;
  risk_score: number;
  risk_level: string;
  risk_drivers: MLDriver[];
  battery_drivers: MLDriver[];
  context?: {
    route_bearing_deg: number;
    weather_live: boolean;
    weather_condition?: string | null;
    bird_hotspots_near_route: string[];
    in_flight_drones_near_route: number;
  };
  battery_pct_this_drone?: number;
  battery_p90_pct_this_drone?: number;
  dispatch_basis?: 'ML_P90' | 'FORMULA';
  error?: string;
}

export interface MLFeatureSpec {
  name: string;
  label: string;
  unit: string;
  min: number;
  max: number;
  reference: number | null;
}

export interface MLImportance { feature: string; label: string; importance: number }

export interface MLModelCard {
  version: string;
  trained_at: string;
  train_seconds: number;
  samples: { total: number; train: number; test: number };
  dataset: string;
  features: MLFeatureSpec[];
  battery_model: {
    algorithm: string; target: string; r2: number; mae_pct: number;
    formula_mae_pct: number; formula_r2: number;
    underestimate_rate_pct: number; formula_underestimate_rate_pct: number;
    p90_underestimate_rate_pct: number; p90_coverage_pct: number; p90_algorithm: string;
    feature_importance: MLImportance[];
  };
  risk_model: {
    algorithm: string; target: string; roc_auc: number; brier: number; base_rate_pct: number;
    feature_importance: MLImportance[];
  };
  real_validation?: MLRealValidation;
}

/** Same battery pipeline, re-trained and cross-validated on real CMU delivery-drone flights. */
export interface MLRealValidation {
  dataset: string;
  flights: number;
  protocol: string;
  target: string;
  energy_pct_range: [number, number];
  energy_pct_mean: number;
  distance_km_range: [number, number];
  ml: { r2: number; mae_pct: number };
  linear: { r2: number; mae_pct: number };
  distance_rule: { r2: number; mae_pct: number; note: string };
  underbudget_pct: { ml_p90: number; formula_x1_2: number; distance_rule: number };
  p90_mean_margin_pct: number;
  formula_mean_margin_pct: number;
  feature_importance: MLImportance[];
}

export interface WeatherSourceReading {
  name: string;
  url: string;
  ok: boolean;
  values: Record<string, number | string>;
  chars_read: number;
  latency_ms?: number | null;
  via?: string;          // 'TinyFish Agent' for the airport METAR source
  steps?: number | null;
  age_min?: number;
}

export interface AirportObs {
  icao: string;
  name: string;
  raw_metar: string;
  obs_group?: string;
  wind_dir_deg?: number | null;
  wind_kt?: number | null;
  gust_kt?: number | null;
  visibility_m?: number | null;
  temperature_c?: number | null;
  weather?: string | null;
  agent_fields_consistent: boolean;
}

export interface AgentRunState {
  run: null | {
    run_id: string;
    status: 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
    streaming_url: string | null;
    steps: { action: string | null; duration: string | null; status?: string }[];
    num_of_steps: number | null;
    result: { airports: AirportObs[] } | null;
    error: string | null;
    goal: string;
    url: string;
    elapsed_s: number;
    est_cost_usd: number;
    attempt?: number;
  };
  airport: null | {
    airports: AirportObs[];
    values: Record<string, number | string>;
    run_id: string;
    age_min: number;
    feeds_ml: boolean;
  };
  note?: string;
}

export interface BrowserEvidenceState {
  evidence: null | {
    url: string;
    title: string;
    session_seconds: number;
    raw: Record<string, string>;
    screenshot: string;
    captured_at: string;
    age_min: number;
    est_cost_usd: number;
  };
  cross_check: {
    icao: string;
    verdict: 'IDENTICAL' | 'NEWER_REPORT_CONSISTENT' | 'MISMATCH' | 'NOT_ON_PAGE';
    agent_obs?: string; browser_obs?: string;
    agent_wind_kt?: number; browser_wind_kt?: number;
    agent_vis_m?: number; browser_vis_m?: number;
  }[];
}

export interface LiveWeather {
  live: boolean;
  mode: 'LIVE_WEB' | 'OFFLINE_BASELINE';
  observed_at: string;
  fused: {
    temperature_c: number; wind_speed_kmh: number; wind_dir_deg: number; gust_kmh: number;
    visibility_km: number; humidity_pct: number; condition: string | null;
  };
  fusion_rule: string;
  sources: WeatherSourceReading[];
  sources_ok: number;
  fetch_ms: number | null;
}

export interface MLLiveContext {
  weather: LiveWeather;
  route: { origin: string; destination: string; origin_depot_id: number; destination_depot_id: number; distance_km: number; drone_code: string };
  features: Record<string, number>;
  context: NonNullable<MLPrediction['context']>;
  prediction: MLPrediction;
}

export interface MLRouteBoardRow {
  origin: string; destination: string; origin_depot_id: number; destination_depot_id: number;
  distance_km: number; battery_pct: number; battery_p90_pct: number; formula_battery_pct: number;
  risk_score: number; risk_level: string; top_driver: string | null; wind_rel_angle_deg: number;
}

export interface AnalyticsSummary {
  fleet_distribution: { name: string; value: number; color: string }[];
  flight_trend: { day: string; flightHours: number; energyKwh: number; missions: number }[];
  depot_utilization: { name: string; utilizationPct: number; totalStations: number; occupiedStations: number }[];
  risk_breakdown: { category: string; count: number; color: string }[];
  battery_health_data: { drone: string; health: number; battery: number; model: string }[];
  total_missions_executed: number;
  total_fleet_size: number;
}

export interface DGCARule {
  id: string;
  title: string;
  category: string;
  status: string;
  summary: string;
  effective_date: string;
  source: string;
  max_altitude_m: number;
  impact_level: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
}

export interface WeatherAdvisory {
  id: string;
  station: string;
  severity: 'INFO' | 'WARNING' | 'CRITICAL';
  alert_type: string;
  headline: string;
  details: string;
  recommended_action: string;
  valid_until: string;
  grounding_recommended: boolean;
}

export interface AirspaceTrafficAnalysis {
  airspace_status: string;
  active_commercial_corridors: number;
  delhi_ncr_congestion_index: number;
  notam_alerts: {
    code: string;
    corridor: string;
    restriction: string;
    status: string;
  }[];
  recommendation: string;
}

export interface TinyFishStatus {
  status: string;
  service: string;
  has_live_key: boolean;
  api_key_masked?: string;
  mode: string;
  coverage: string;
}


export interface TinyFishQueryResponse {
  query: string;
  answer: string;
  category: string;
  citations: string[];
  sources?: TinyFishSource[];
  is_live_tinyfish: boolean;
  error?: string | null;
  status: string;
}

export interface TinyFishSource {
  title: string;
  url: string;
  site_name: string;
  date?: string | null;
  verified_gov: boolean;
}
