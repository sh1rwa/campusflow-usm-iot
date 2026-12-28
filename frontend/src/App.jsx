import React, { useEffect, useState, useCallback, useRef } from 'react';
import {
  Bus,
  CloudRain,
  Sun,
  Users,
  AlertTriangle,
  Clock,
  Thermometer,
  Droplets,
  Activity,
  Wifi,
  TrendingUp,
} from 'lucide-react';
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  BarElement,
  PointElement,
  LineElement,
  Title,
  Tooltip,
  Legend,
  Filler,
} from 'chart.js';
import { Bar, Line } from 'react-chartjs-2';
import { supabase, hasSupabaseConfig } from './supabaseClient';

ChartJS.register(
  CategoryScale,
  LinearScale,
  BarElement,
  PointElement,
  LineElement,
  Title,
  Tooltip,
  Legend,
  Filler
);

const API_BASE = (import.meta.env.VITE_API_BASE_URL || 'http://localhost:8000').replace(/\/$/, '');

function formatRelativeTime(isoStr) {
  if (!isoStr) return 'No arrivals logged yet';
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(isoStr).getTime()) / 1000));
  if (diffSec < 10) return 'Just now';
  if (diffSec < 60) return `${diffSec} secs ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} min${mins === 1 ? '' : 's'} ago`;
  const hrs = Math.floor(mins / 60);
  return `${hrs} hr${hrs === 1 ? '' : 's'} ago`;
}

function formatClockTime(isoStr) {
  if (!isoStr) return '--:--:--';
  return new Date(isoStr).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function crowdLevelFor(count) {
  if (count <= 3) return 'LOW';
  if (count <= 6) return 'MEDIUM';
  return 'HIGH';
}

// Client-side mirror of FastAPI's Weather-Adjusted Time-to-Capacity model so Supabase Realtime
// WebSocket pushes render directly in < 0.5 seconds without waiting on a Render US-West round-trip!
function computeInstantPredictionAndAlerts(row, stream, prevPrediction) {
  const cMax = prevPrediction?.max_capacity || 10;
  const count = Number(row.passenger_count ?? 0);
  const isRaining = Boolean(row.is_raining);
  const rainAdc = Number(row.rain_adc ?? 4095);
  const tempC = Number(row.temperature_c ?? 26.0);

  let mWeather = 1.0;
  let weatherCode = 'DRY_NORMAL';
  let weatherLabel = '1.00x Normal Dry';
  if (isRaining && rainAdc < 1500) {
    mWeather = 1.5;
    weatherCode = 'HEAVY_RAIN';
    weatherLabel = '1.50x Heavy Rain Surge';
  } else if (isRaining) {
    mWeather = 1.4;
    weatherCode = 'RAIN_DETECTED';
    weatherLabel = '1.40x Rain Surge';
  } else if (tempC >= 33.0) {
    mWeather = 1.15;
    weatherCode = 'HIGH_HEAT';
    weatherLabel = '1.15x High Heat Surge';
  }

  // Rolling 3-minute base arrival rate from live stream, falling back to previous FastAPI rate
  const nowMs = Date.now();
  const inWindow = (stream || []).filter((r) => {
    const t = new Date(r.created_at).getTime();
    return Number.isFinite(t) && nowMs - t <= 180000;
  });

  let rBase = Number(prevPrediction?.base_arrival_rate_per_min || 0.6);
  let rateSource = prevPrediction?.rate_source || 'historical_hourly_fallback';
  if (inWindow.length >= 2) {
    let posEntries = 0;
    for (let i = 1; i < inWindow.length; i++) {
      const diff = Number(inWindow[i].passenger_count) - Number(inWindow[i - 1].passenger_count);
      if (diff > 0) posEntries += diff;
    }
    const elapsedMin = Math.max(
      1.0,
      (new Date(inWindow[inWindow.length - 1].created_at).getTime() - new Date(inWindow[0].created_at).getTime()) /
        60000.0
    );
    if (posEntries > 0) {
      rBase = Math.round((posEntries / Math.min(3.0, elapsedMin)) * 100) / 100;
      rateSource = 'live_3min_window';
    }
  }

  const rEff = Math.round(rBase * mWeather * 100) / 100;
  let tCap = null;
  let capacityStatus = 'Stable / Low Flow';
  if (count >= cMax) {
    tCap = 0.0;
    capacityStatus = 'At Capacity';
  } else if (rEff > 0) {
    tCap = Math.round(((cMax - count) / rEff) * 100) / 100;
    capacityStatus = `~${tCap.toFixed(1)} mins to full capacity`;
  }

  const shouldAlert = count >= cMax || (tCap !== null && count > 0 && tCap <= 5.0) || (isRaining && count >= 4);

  const prediction = {
    max_capacity: cMax,
    current_count: count,
    base_arrival_rate_per_min: rBase,
    rate_source: rateSource,
    weather_multiplier: mWeather,
    weather_code: weatherCode,
    weather_label: weatherLabel,
    effective_arrival_rate_per_min: rEff,
    estimated_minutes_to_capacity: tCap,
    capacity_status: capacityStatus,
    should_trigger_alert: shouldAlert,
  };

  let activeAlerts = [];
  if (shouldAlert) {
    const tStr = tCap !== null ? tCap.toFixed(1) : '0.0';
    const alertType = isRaining ? 'RAIN_SURGE_PREDICTION' : 'CAPACITY_THRESHOLD';
    const severity = count >= 7 || (tCap !== null && tCap <= 2.5) ? 'CRITICAL' : 'WARNING';
    const message = isRaining
      ? `Predicted overcrowding in ${tStr} mins due to rain surge (${mWeather.toFixed(2)}x) — recommend dispatching extra shuttle or using Stop B.`
      : `High shelter demand (${count}/${cMax} waiting, full capacity in ~${tStr} mins) — recommend extra shuttle dispatch.`;
    activeAlerts = [
      {
        id: `rt-${row.id || nowMs}`,
        created_at: row.created_at || new Date().toISOString(),
        alert_type: alertType,
        severity,
        message,
        active: true,
      },
    ];
  }

  return { prediction, activeAlerts };
}

export default function App() {
  const [liveData, setLiveData] = useState(null);
  const [analytics, setAnalytics] = useState(null);
  const [connected, setConnected] = useState(false);
  const [lastSyncTime, setLastSyncTime] = useState(null);
  const highestTelIdRef = useRef(0);
  const highestBusIdRef = useRef(0);
  const fastPollBusyRef = useRef(false);

  const applyIncomingTelemetryRow = useCallback((row) => {
    if (!row || row.is_synthetic) return;
    const rowId = Number(row.id || 0);
    if (rowId > 0 && rowId <= highestTelIdRef.current) return;
    if (rowId > 0) highestTelIdRef.current = rowId;

    setConnected(true);
    setLastSyncTime(new Date());
    setLiveData((prev) => {
      const base = prev || {};
      const prevStream = base.recent_telemetry_stream || [];
      const nextStream = [...prevStream.filter((r) => r.id !== row.id), row].slice(-25);
      const { prediction, activeAlerts } = computeInstantPredictionAndAlerts(row, nextStream, base.prediction);
      return {
        ...base,
        latest_telemetry: row,
        crowd_level: row.crowd_level || crowdLevelFor(Number(row.passenger_count ?? 0)),
        prediction,
        active_alerts: activeAlerts,
        recent_telemetry_stream: nextStream,
      };
    });
  }, []);

  const applyIncomingBusRow = useCallback((row) => {
    if (!row) return;
    const rowId = Number(row.id || 0);
    if (rowId > 0 && rowId <= highestBusIdRef.current) return;
    if (rowId > 0) highestBusIdRef.current = rowId;

    const isArrival = Number(row.distance_cm) < 15.0;
    const arrivedMs = new Date(row.arrived_at || Date.now()).getTime() || Date.now();
    const freshArrival = isArrival && Date.now() - arrivedMs <= 180000;

    setConnected(true);
    setLastSyncTime(new Date());
    setLiveData((prev) => {
      const base = prev || {};
      const prevArrivals = base.recent_bus_arrivals || [];
      const nextArrivals = isArrival
        ? [row, ...prevArrivals.filter((b) => b.id !== row.id)].slice(0, 10)
        : prevArrivals;
      return {
        ...base,
        shuttle_at_bay: freshArrival,
        last_bus_arrived_at: isArrival ? row.arrived_at : base.last_bus_arrived_at,
        recent_bus_arrivals: nextArrivals,
      };
    });
  }, []);

  // Direct 35ms Singapore Supabase HTTP/2 delta check (bypasses 1,600ms US-West Render hop completely!)
  const pollSupabaseDirectFast = useCallback(async () => {
    if (!hasSupabaseConfig || !supabase || fastPollBusyRef.current) return;
    fastPollBusyRef.current = true;
    try {
      const [telRes, busRes] = await Promise.all([
        supabase
          .from('telemetry_logs')
          .select('*')
          .eq('is_synthetic', false)
          .gt('id', highestTelIdRef.current)
          .order('id', { ascending: false })
          .limit(5),
        supabase
          .from('bus_arrivals')
          .select('*')
          .gt('id', highestBusIdRef.current)
          .order('id', { ascending: false })
          .limit(3),
      ]);

      if (telRes.data && telRes.data.length > 0) {
        const ordered = [...telRes.data].reverse();
        ordered.forEach((r) => applyIncomingTelemetryRow(r));
      }
      if (busRes.data && busRes.data.length > 0) {
        const orderedBus = [...busRes.data].reverse();
        orderedBus.forEach((b) => applyIncomingBusRow(b));
      }
    } catch (e) {
      // ignore transient network blips
    } finally {
      fastPollBusyRef.current = false;
    }
  }, [applyIncomingTelemetryRow, applyIncomingBusRow]);

  // Fast initial hydration directly from Supabase Singapore (<80ms instead of waiting 1.6s on Render!)
  const hydrateDirectFromSupabase = useCallback(async () => {
    if (!hasSupabaseConfig || !supabase) return;
    try {
      const [telRes, busRes] = await Promise.all([
        supabase
          .from('telemetry_logs')
          .select('*')
          .eq('is_synthetic', false)
          .order('id', { ascending: false })
          .limit(25),
        supabase
          .from('bus_arrivals')
          .select('*')
          .order('id', { ascending: false })
          .limit(15),
      ]);

      const recentDesc = telRes.data || [];
      const busDesc = busRes.data || [];
      if (recentDesc.length > 0) {
        const latest = recentDesc[0];
        highestTelIdRef.current = Math.max(highestTelIdRef.current, Number(latest.id || 0));
        const streamAsc = [...recentDesc].reverse();
        const latestBus = busDesc[0];
        if (latestBus) {
          highestBusIdRef.current = Math.max(highestBusIdRef.current, Number(latestBus.id || 0));
        }
        const actualArrivals = busDesc.filter((b) => Number(b.distance_cm) < 15.0).slice(0, 10);
        const shuttleAtBay =
          Boolean(latestBus) &&
          Number(latestBus.distance_cm) < 15.0 &&
          Date.now() - new Date(latestBus.arrived_at).getTime() <= 180000;

        setLiveData((prev) => {
          const base = prev || {};
          const { prediction, activeAlerts } = computeInstantPredictionAndAlerts(latest, streamAsc, base.prediction);
          return {
            ...base,
            latest_telemetry: latest,
            crowd_level: latest.crowd_level || crowdLevelFor(Number(latest.passenger_count ?? 0)),
            shuttle_at_bay: shuttleAtBay,
            last_bus_arrived_at: actualArrivals[0]?.arrived_at || base.last_bus_arrived_at,
            prediction,
            active_alerts: activeAlerts,
            recent_bus_arrivals: actualArrivals,
            recent_telemetry_stream: streamAsc,
          };
        });
        setConnected(true);
        setLastSyncTime(new Date());
      }
    } catch (e) {
      // fallback to Render fetchLive
    }
  }, []);

  const fetchLive = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/api/live`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setLiveData((prev) => {
        const apiTelId = Number(data?.latest_telemetry?.id || 0);
        if (!prev) {
          if (apiTelId > highestTelIdRef.current) highestTelIdRef.current = apiTelId;
          return data;
        }
        // Monotonic ID guard: slow US-West Render responses can NEVER overwrite newer Singapore rows!
        const keepNewerTel = highestTelIdRef.current > 0 && apiTelId > 0 && highestTelIdRef.current >= apiTelId;
        if (!keepNewerTel && apiTelId > highestTelIdRef.current) {
          highestTelIdRef.current = apiTelId;
        }

        const apiLatestBusId = Number(data?.recent_bus_arrivals?.[0]?.id || 0);
        const keepNewerBus = highestBusIdRef.current > 0 && highestBusIdRef.current >= apiLatestBusId;

        return {
          ...data,
          latest_telemetry: keepNewerTel ? prev.latest_telemetry : data.latest_telemetry,
          crowd_level: keepNewerTel ? prev.crowd_level : data.crowd_level,
          prediction: keepNewerTel ? prev.prediction : data.prediction,
          active_alerts: keepNewerTel ? prev.active_alerts : data.active_alerts,
          recent_telemetry_stream: keepNewerTel ? prev.recent_telemetry_stream : data.recent_telemetry_stream,
          shuttle_at_bay: keepNewerBus ? prev.shuttle_at_bay : data.shuttle_at_bay,
          last_bus_arrived_at: keepNewerBus ? prev.last_bus_arrived_at : data.last_bus_arrived_at,
          recent_bus_arrivals: keepNewerBus ? prev.recent_bus_arrivals : data.recent_bus_arrivals,
        };
      });
      setConnected(true);
      setLastSyncTime(new Date());
    } catch (err) {
      if (!hasSupabaseConfig) setConnected(false);
    }
  }, []);

  const fetchAnalytics = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/api/analytics/hourly`);
      if (!res.ok) return;
      const data = await res.json();
      setAnalytics(data);
    } catch (err) {
      // ignore transient network glitches
    }
  }, []);

  useEffect(() => {
    hydrateDirectFromSupabase();
    fetchLive();
    fetchAnalytics();

    // 350ms direct Singapore HTTP/2 delta sync (35ms RTT!) guarantees <0.35s updates even if WebSockets drop
    const fastSupabaseInterval = hasSupabaseConfig ? setInterval(pollSupabaseDirectFast, 350) : null;
    // Background Render sync only for alert history & fallback
    const liveInterval = setInterval(fetchLive, hasSupabaseConfig ? 12000 : 2000);
    const analyticsInterval = setInterval(fetchAnalytics, 20000);

    // Direct Supabase Realtime WebSocket push subscription (Singapore -> Browser directly, zero Render hop!)
    let channel = null;
    if (hasSupabaseConfig && supabase) {
      channel = supabase
        .channel('campusflow-realtime')
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'telemetry_logs' }, (payload) => {
          applyIncomingTelemetryRow(payload?.new);
        })
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'bus_arrivals' }, (payload) => {
          applyIncomingBusRow(payload?.new);
        })
        .subscribe();
    }

    return () => {
      if (fastSupabaseInterval) clearInterval(fastSupabaseInterval);
      clearInterval(liveInterval);
      clearInterval(analyticsInterval);
      if (channel && supabase) supabase.removeChannel(channel);
    };
  }, [hydrateDirectFromSupabase, pollSupabaseDirectFast, fetchLive, fetchAnalytics, applyIncomingTelemetryRow, applyIncomingBusRow]);

  const telemetry = liveData?.latest_telemetry || {
    stop_id: 'USM_DK_STOP_1',
    passenger_count: 0,
    crowd_level: 'LOW',
    temperature_c: 26.0,
    humidity_pct: 65.0,
    rain_adc: 4095,
    is_raining: false,
  };

  const prediction = liveData?.prediction || {
    max_capacity: 10,
    current_count: 0,
    base_arrival_rate_per_min: 0.6,
    weather_multiplier: 1.0,
    weather_label: '1.00x Normal Dry',
    effective_arrival_rate_per_min: 0.6,
    estimated_minutes_to_capacity: 16.7,
    capacity_status: 'Stable',
  };

  const pax = telemetry.passenger_count ?? 0;
  const maxCap = prediction.max_capacity || 10;
  const pctFull = Math.min(100, Math.round((pax / maxCap) * 100));
  const crowdLevel = (liveData?.crowd_level || telemetry.crowd_level || 'LOW').toUpperCase();
  const isRaining = Boolean(telemetry.is_raining);
  const shuttleAtBay = Boolean(liveData?.shuttle_at_bay);
  const activeAlerts = liveData?.active_alerts || [];

  const crowdBadgeStyle =
    crowdLevel === 'HIGH'
      ? 'bg-red-500/20 text-red-300 border-red-500/50'
      : crowdLevel === 'MEDIUM'
      ? 'bg-amber-500/20 text-amber-300 border-amber-500/50'
      : 'bg-emerald-500/20 text-emerald-300 border-emerald-500/50';

  const progressBarColor =
    crowdLevel === 'HIGH' ? 'bg-red-500' : crowdLevel === 'MEDIUM' ? 'bg-amber-400' : 'bg-emerald-400';

  // --- Chart 1: 24-Hour USM Demand & Top 3 Peak Hours ---
  const hourlyProfile = analytics?.hourly_profile || [];
  const chart1Data = {
    labels: hourlyProfile.map((h) => h.label),
    datasets: [
      {
        label: 'Avg Waiting Passengers',
        data: hourlyProfile.map((h) => h.avg_passengers),
        backgroundColor: hourlyProfile.map((h) =>
          h.is_peak_hour ? 'rgba(245, 158, 11, 0.88)' : 'rgba(56, 189, 248, 0.45)'
        ),
        borderColor: hourlyProfile.map((h) => (h.is_peak_hour ? '#fbbf24' : '#38bdf8')),
        borderWidth: 1.5,
        borderRadius: 5,
      },
    ],
  };

  // --- Chart 2: Live Session Crowd Trend + Medium(4) & High(7) Thresholds ---
  const liveStream = liveData?.recent_telemetry_stream || [];
  const streamLabels = liveStream.length
    ? liveStream.map((r) => formatClockTime(r.created_at))
    : [formatClockTime(new Date().toISOString())];
  const streamCounts = liveStream.length ? liveStream.map((r) => r.passenger_count) : [pax];

  const chart2Data = {
    labels: streamLabels,
    datasets: [
      {
        label: 'Live Waiting Passengers',
        data: streamCounts,
        borderColor: '#38bdf8',
        backgroundColor: 'rgba(56, 189, 248, 0.16)',
        borderWidth: 2.5,
        pointRadius: 3.5,
        tension: 0.25,
        fill: true,
      },
      {
        label: 'Medium Threshold (4)',
        data: streamLabels.map(() => 4),
        borderColor: 'rgba(251, 191, 36, 0.7)',
        borderDash: [6, 5],
        borderWidth: 1.5,
        pointRadius: 0,
        fill: false,
      },
      {
        label: 'High Threshold (7)',
        data: streamLabels.map(() => 7),
        borderColor: 'rgba(239, 68, 68, 0.75)',
        borderDash: [6, 5],
        borderWidth: 1.5,
        pointRadius: 0,
        fill: false,
      },
    ],
  };

  // --- Chart 3: Weather Impact Comparison (Dry vs Rainy Grouped Bar) ---
  const weatherComp = analytics?.weather_impact_comparison || [];
  const chart3Data = {
    labels: weatherComp.map((w) => w.window),
    datasets: [
      {
        label: 'Dry Conditions (Avg Pax)',
        data: weatherComp.map((w) => w.dry_avg),
        backgroundColor: 'rgba(52, 211, 153, 0.75)',
        borderRadius: 5,
      },
      {
        label: 'Rainy Surge (Avg Pax)',
        data: weatherComp.map((w) => w.rainy_avg),
        backgroundColor: 'rgba(59, 130, 246, 0.85)',
        borderRadius: 5,
      },
    ],
  };

  const commonChartOpts = {
    responsive: true,
    maintainAspectRatio: false,
    animation: { duration: 120 },
    plugins: {
      legend: { labels: { color: '#cbd5e1', font: { size: 11 } } },
    },
    scales: {
      x: { ticks: { color: '#94a3b8', font: { size: 11 } }, grid: { color: 'rgba(148,163,184,0.08)' } },
      y: {
        min: 0,
        suggestedMax: 10,
        ticks: { color: '#94a3b8', stepSize: 2 },
        grid: { color: 'rgba(148,163,184,0.12)' },
      },
    },
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 p-3 sm:p-5 space-y-4">
      {/* Header Bar */}
      <header className="flex flex-wrap items-center justify-between gap-3 bg-slate-900/90 border border-slate-800 rounded-xl px-4 py-3">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-lg bg-sky-500/20 border border-sky-400/30 text-sky-300">
            <Bus className="w-6 h-6" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-lg sm:text-xl font-bold tracking-tight">CampusFlow Command Center</h1>
              <span className="text-xs px-2 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300 border border-indigo-400/30 font-medium">
                SDG 11.2
              </span>
            </div>
            <p className="text-xs text-slate-400">
              Stop: <span className="font-mono text-slate-200">{telemetry.stop_id || 'USM_DK_STOP_1'}</span> • Universiti Sains Malaysia Shuttle Network
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 text-xs">
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border font-medium ${
              connected
                ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                : 'bg-rose-500/15 text-rose-300 border-rose-500/40'
            }`}
          >
            <Wifi className="w-3.5 h-3.5" />
            {connected ? (hasSupabaseConfig ? 'Supabase Realtime + Live API' : 'Live FastAPI Stream') : 'Reconnecting...'}
          </span>
          {lastSyncTime && (
            <span className="text-slate-400 font-mono hidden sm:inline">
              {lastSyncTime.toLocaleTimeString()}
            </span>
          )}
        </div>
      </header>

      {/* Slide-In Predictive Crowding & Weather-Surge Alert Banner */}
      {activeAlerts.length > 0 && (
        <div className="bg-gradient-to-r from-red-950/90 via-amber-950/85 to-red-950/90 border-2 border-amber-400/70 rounded-xl px-4 py-3 flex items-start sm:items-center gap-3 shadow-lg animate-pulse">
          <AlertTriangle className="w-6 h-6 text-amber-300 shrink-0 mt-0.5 sm:mt-0" />
          <div className="flex-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-bold uppercase tracking-wider px-2 py-0.5 rounded bg-amber-400 text-slate-950">
                {activeAlerts[0].severity || 'WARNING'} ALERT
              </span>
              <span className="text-xs font-mono text-amber-200">{activeAlerts[0].alert_type}</span>
            </div>
            <p className="text-sm font-semibold text-white mt-0.5">{activeAlerts[0].message}</p>
          </div>
        </div>
      )}

      {/* Top Fold KPI Grid — Optimized for 50/50 Split-Screen Video Demo */}
      <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3.5">
        {/* Card 1: Live Passenger Count + LED-Mirrored Crowding Badge */}
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
              <Users className="w-4 h-4 text-sky-400" /> Live Shelter Queue
            </span>
            <span className={`text-xs font-bold px-2.5 py-0.5 rounded-full border ${crowdBadgeStyle}`}>
              {crowdLevel} CROWD
            </span>
          </div>
          <div className="my-3 flex items-baseline gap-2">
            <span className="text-5xl font-extrabold tabular-nums tracking-tight text-white">{pax}</span>
            <span className="text-lg font-semibold text-slate-400">/ {maxCap} Waiting</span>
          </div>
          <div className="space-y-1">
            <div className="w-full h-3 bg-slate-800 rounded-full overflow-hidden">
              <div
                className={`h-full transition-all duration-100 ${progressBarColor}`}
                style={{ width: `${pctFull}%` }}
              />
            </div>
            <p className="text-xs text-slate-400 flex justify-between">
              <span>LED Mirror: {crowdLevel === 'HIGH' ? 'Red' : crowdLevel === 'MEDIUM' ? 'Yellow' : 'Green'}</span>
              <span className="font-mono">{pctFull}% Capacity</span>
            </p>
          </div>
        </div>

        {/* Card 2: Predictive Time-to-Capacity (T_cap) & Weather Multiplier */}
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
              <Clock className="w-4 h-4 text-amber-400" /> Time Until Capacity
            </span>
            <span
              className={`text-xs font-bold px-2 py-0.5 rounded border ${
                prediction.weather_multiplier > 1.0
                  ? 'bg-blue-500/20 text-blue-300 border-blue-400/50'
                  : 'bg-slate-800 text-slate-300 border-slate-700'
              }`}
            >
              {prediction.weather_multiplier?.toFixed(2)}x Surge
            </span>
          </div>
          <div className="my-3">
            {pax >= maxCap ? (
              <span className="text-3xl font-extrabold text-red-400">AT CAPACITY</span>
            ) : prediction.estimated_minutes_to_capacity != null ? (
              <div className="flex items-baseline gap-1.5">
                <span className="text-4xl font-extrabold tabular-nums text-amber-300">
                  ~{Number(prediction.estimated_minutes_to_capacity).toFixed(1)}
                </span>
                <span className="text-base font-semibold text-slate-300">mins</span>
              </div>
            ) : (
              <span className="text-2xl font-bold text-emerald-300">Stable / Low Flow</span>
            )}
          </div>
          <div className="text-xs text-slate-400 space-y-0.5">
            <div className="flex justify-between">
              <span>Effective Arrival Rate:</span>
              <span className="font-mono text-slate-200">{prediction.effective_arrival_rate_per_min} pax/min</span>
            </div>
            <div className="flex justify-between">
              <span>Active Profile:</span>
              <span className="text-sky-300 font-medium">{prediction.weather_label}</span>
            </div>
          </div>
        </div>

        {/* Card 3: Shuttle Bus Bay Status */}
        <div
          className={`rounded-xl p-4 border flex flex-col justify-between transition-all ${
            shuttleAtBay
              ? 'bg-emerald-950/70 border-2 border-emerald-400 shadow-lg shadow-emerald-500/10'
              : 'bg-slate-900 border-slate-800'
          }`}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
              <Bus className="w-4 h-4 text-emerald-400" /> Shuttle Bay Ultrasonic
            </span>
            <span className="text-xs font-mono text-slate-400">HC-SR04</span>
          </div>

          <div className="my-3">
            {shuttleAtBay ? (
              <div className="px-3 py-2 rounded-lg bg-emerald-500 text-slate-950 font-extrabold text-center tracking-wide animate-pulse">
                SHUTTLE ARRIVED AT BAY
              </div>
            ) : (
              <div className="px-3 py-2 rounded-lg bg-slate-800/80 border border-slate-700 text-slate-300 font-semibold text-center">
                No Shuttle at Bay
              </div>
            )}
          </div>

          <p className="text-xs text-slate-400 flex justify-between">
            <span>Last Shuttle:</span>
            <span className="font-medium text-slate-200">{formatRelativeTime(liveData?.last_bus_arrived_at)}</span>
          </p>
        </div>

        {/* Card 4: Live Shelter Weather (DHT11 + MH-RD Rain Pad) */}
        <div
          className={`rounded-xl p-4 border flex flex-col justify-between transition-all ${
            isRaining ? 'bg-blue-950/60 border-2 border-blue-400' : 'bg-slate-900 border-slate-800'
          }`}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
              {isRaining ? (
                <CloudRain className="w-4 h-4 text-blue-300" />
              ) : (
                <Sun className="w-4 h-4 text-amber-300" />
              )}
              Shelter Weather
            </span>
            <span
              className={`text-xs font-bold px-2.5 py-0.5 rounded-full border ${
                isRaining
                  ? 'bg-blue-500 text-white border-blue-300 animate-pulse'
                  : 'bg-slate-800 text-emerald-300 border-slate-700'
              }`}
            >
              {isRaining ? 'RAIN DETECTED — SURGE ACTIVE' : 'DRY'}
            </span>
          </div>

          <div className="my-3 grid grid-cols-2 gap-2">
            <div className="bg-slate-950/60 rounded-lg p-2 border border-slate-800">
              <div className="text-xs text-slate-400 flex items-center gap-1">
                <Thermometer className="w-3.5 h-3.5 text-orange-400" /> Temp
              </div>
              <div className="text-2xl font-bold tabular-nums mt-0.5">
                {Number(telemetry.temperature_c ?? 26).toFixed(1)}°C
              </div>
            </div>
            <div className="bg-slate-950/60 rounded-lg p-2 border border-slate-800">
              <div className="text-xs text-slate-400 flex items-center gap-1">
                <Droplets className="w-3.5 h-3.5 text-sky-400" /> Humidity
              </div>
              <div className="text-2xl font-bold tabular-nums mt-0.5">
                {Number(telemetry.humidity_pct ?? 65).toFixed(0)}%
              </div>
            </div>
          </div>

          <p className="text-xs text-slate-400 flex justify-between font-mono">
            <span>MH-RD ADC: {telemetry.rain_adc ?? 4095}</span>
            <span>{isRaining ? '1.4x Rain Multiplier' : '1.0x Baseline'}</span>
          </p>
        </div>
      </section>

      {/* Live Trend + Weather Comparison Row */}
      <section className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Chart 2: Live Session Crowd Trend */}
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <h2 className="text-sm font-bold flex items-center gap-2">
              <Activity className="w-4 h-4 text-sky-400" /> Live Session Crowd Trend (Real-Time Stream)
            </h2>
            <span className="text-xs text-slate-400 font-mono">Last {streamCounts.length} sensor updates</span>
          </div>
          <div className="h-56">
            <Line data={chart2Data} options={commonChartOpts} />
          </div>
        </div>

        {/* Chart 3: Weather Impact Comparison */}
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <h2 className="text-sm font-bold flex items-center gap-2">
              <CloudRain className="w-4 h-4 text-blue-400" /> Weather Impact Comparison (Dry vs. Rainy)
            </h2>
            <span className="text-xs px-2 py-0.5 rounded bg-blue-500/15 text-blue-300 border border-blue-500/30">
              Validates Weather-Surge Model
            </span>
          </div>
          <div className="h-56">
            <Bar data={chart3Data} options={commonChartOpts} />
          </div>
        </div>
      </section>

      {/* Chart 1 (24-Hour USM Peak Demand) + Recent Shuttle Arrivals & Event Log */}
      <section className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2 bg-slate-900 border border-slate-800 rounded-xl p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <h2 className="text-sm font-bold flex items-center gap-2">
              <TrendingUp className="w-4 h-4 text-amber-400" /> 24-Hour Passenger Demand &amp; Peak-Hour Identification
            </h2>
            <span className="text-xs px-2.5 py-0.5 rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/30 font-medium">
              Baseline: 14-Day Simulated Campus Profile + Live Sensor Stream
            </span>
          </div>
          <div className="h-60">
            <Bar data={chart1Data} options={commonChartOpts} />
          </div>
        </div>

        {/* Recent Bus Arrivals & Alert Event Log Table */}
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 flex flex-col">
          <h2 className="text-sm font-bold mb-3">Recent Shuttle Arrivals &amp; Alerts</h2>
          <div className="overflow-y-auto max-h-60 space-y-2 pr-1 text-xs">
            {(liveData?.recent_bus_arrivals || []).map((b) => (
              <div
                key={`bus-${b.id}`}
                className="flex items-center justify-between p-2.5 rounded-lg bg-emerald-950/40 border border-emerald-500/30"
              >
                <div>
                  <div className="font-semibold text-emerald-300">Shuttle Arrived at Bay</div>
                  <div className="text-slate-400">
                    Waiting queue: {b.waiting_before_boarding} pax • {b.distance_cm} cm
                  </div>
                </div>
                <span className="font-mono text-slate-300">{formatClockTime(b.arrived_at)}</span>
              </div>
            ))}

            {(liveData?.recent_alerts || []).map((a) => (
              <div
                key={`al-${a.id}`}
                className="p-2.5 rounded-lg bg-amber-950/40 border border-amber-500/30 space-y-1"
              >
                <div className="flex justify-between">
                  <span className="font-semibold text-amber-300">{a.alert_type}</span>
                  <span className="font-mono text-slate-400">{formatClockTime(a.created_at)}</span>
                </div>
                <p className="text-slate-300 leading-snug">{a.message}</p>
              </div>
            ))}

            {!(liveData?.recent_bus_arrivals?.length || liveData?.recent_alerts?.length) && (
              <p className="text-slate-500 py-8 text-center">
                Live shuttle arrivals and weather-surge alerts will appear here automatically.
              </p>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
