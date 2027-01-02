import React, { useEffect, useState, useCallback, useRef, useMemo } from 'react';
import {
  Bus,
  CloudRain,
  Sun,
  Clock,
  Thermometer,
  Droplets,
  MapPin,
  ArrowUpRight,
  AlertCircle,
  DoorClosed,
  DoorOpen,
  Monitor,
  WifiOff,
  BarChart3,
  Radio,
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
import { summariseBoarding, serviceReport, isRealStop, SEND_ANOTHER_BUS_AT } from './boarding';
import { buildInsights } from './insights';
import { isStopOffline, isGateClosed } from './stopStatus';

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

const BOARDING_WINDOW_MS = 60 * 60 * 1000;
// Load a little more than we report, so a bus that arrived just before the hour keeps its riders
const BOARDING_FETCH_MS = BOARDING_WINDOW_MS + 10 * 60 * 1000;

function mergeById(oldRows, newRows, timeKey) {
  const byId = new Map(oldRows.map((r) => [r.id, r]));
  newRows.forEach((r) => byId.set(r.id, r));
  const oldest = Date.now() - BOARDING_FETCH_MS;
  return [...byId.values()].filter((r) => new Date(r[timeKey]).getTime() >= oldest);
}

const STOP_DISPLAY_NAMES = {
  USM_DK_STOP_1: 'Dewan Kuliah · Stop 1',
  USM_DK_STOP_2: 'Dewan Kuliah · Stop 2',
};

function getFriendlyStopName(rawId) {
  if (!rawId) return 'Dewan Kuliah · Stop 1';
  return STOP_DISPLAY_NAMES[rawId] || 'Dewan Kuliah · Stop 1';
}

function formatRelativeTime(isoStr) {
  if (!isoStr) return 'No recent arrivals';
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(isoStr).getTime()) / 1000));
  if (diffSec < 12) return 'Just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} min${mins === 1 ? '' : 's'} ago`;
  const hrs = Math.floor(mins / 60);
  return `${hrs} hr${hrs === 1 ? '' : 's'} ago`;
}

function formatClockTime(isoStr) {
  if (!isoStr) return '--:--';
  return new Date(isoStr).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatClockWithSeconds(isoStr) {
  if (!isoStr) return '--:--:--';
  return new Date(isoStr).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function crowdLevelFor(count) {
  if (count <= 3) return 'LOW';
  if (count <= 6) return 'MEDIUM';
  return 'HIGH';
}

function getWeatherSummary(isRaining, rainAdc, tempC) {
  if (isRaining && Number(rainAdc ?? 4095) < 1500) {
    return {
      condition: 'Heavy Rain',
      demandNote: '+50% heavy rain demand',
      multiplier: 1.5,
      isElevated: true,
    };
  }
  if (isRaining) {
    return {
      condition: 'Light Rain',
      demandNote: '+40% rain demand',
      multiplier: 1.4,
      isElevated: true,
    };
  }
  if (Number(tempC ?? 26) >= 33.0) {
    return {
      condition: 'High Heat',
      demandNote: '+15% heat demand',
      multiplier: 1.15,
      isElevated: true,
    };
  }
  return {
    condition: 'Clear & Dry',
    demandNote: 'Normal demand',
    multiplier: 1.0,
    isElevated: false,
  };
}

// Always compute live prediction & advisory directly from the latest telemetry row
// so advisory counts NEVER go stale (fixes stale "5/10" banner bug completely).
function computeLivePredictionAndAdvisory(row, stream, prevPrediction) {
  const cMax = prevPrediction?.max_capacity || 10;
  const count = Math.max(0, Number(row.passenger_count ?? 0));
  const isRaining = Boolean(row.is_raining);
  const rainAdc = Number(row.rain_adc ?? 4095);
  const tempC = Number(row.temperature_c ?? 26.5);

  const weather = getWeatherSummary(isRaining, rainAdc, tempC);
  const mWeather = weather.multiplier;

  const nowMs = Date.now();
  const inWindow = (stream || []).filter((r) => {
    const t = new Date(r.created_at).getTime();
    return Number.isFinite(t) && nowMs - t <= 180000;
  });

  let rBase = Number(prevPrediction?.base_arrival_rate_per_min || 0.6);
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
    }
  }

  const rEff = Math.round(rBase * mWeather * 100) / 100;
  let tCap = null;
  if (count >= cMax) {
    tCap = 0.0;
  } else if (rEff > 0) {
    tCap = Math.round(((cMax - count) / rEff) * 100) / 100;
  }

  const shouldAdvise = count >= cMax || (tCap !== null && count > 0 && tCap <= 5.0) || (isRaining && count >= 4);

  let advisory = null;
  if (shouldAdvise) {
    const tStr = tCap !== null ? tCap.toFixed(1) : '0.0';
    const isCritical = count >= 7 || (tCap !== null && tCap <= 2.5);
    if (count >= cMax) {
      advisory = {
        title: 'Stop at Capacity',
        severity: 'CRITICAL',
        message: `${count} riders are currently waiting. Extra shuttle dispatch recommended, or consider boarding at Stop 2.`,
      };
    } else if (isRaining) {
      advisory = {
        title: 'Rain Surge Advisory',
        severity: isCritical ? 'CRITICAL' : 'WARNING',
        message: `${count} of ${cMax} spots filled — rain is increasing arrivals, with full capacity expected in ~${tStr} mins.`,
      };
    } else {
      advisory = {
        title: 'Busy Stop Advisory',
        severity: isCritical ? 'CRITICAL' : 'WARNING',
        message: `${count} of ${cMax} spots filled — shelter expected to reach capacity in ~${tStr} mins.`,
      };
    }
  }

  return {
    prediction: {
      max_capacity: cMax,
      current_count: count,
      base_arrival_rate_per_min: rBase,
      weather_multiplier: mWeather,
      effective_arrival_rate_per_min: rEff,
      estimated_minutes_to_capacity: tCap,
      should_trigger_alert: shouldAdvise,
    },
    advisory,
  };
}

export default function App() {
  const initialTab = useMemo(() => {
    const params = new URLSearchParams(window.location.search);
    const mode = (params.get('mode') || '').toLowerCase();
    if (mode === 'signboard' || mode === 'kiosk') return 'signboard';
    if (mode === 'insights' || mode === 'analytics') return 'insights';
    return 'live';
  }, []);

  const [activeTab, setActiveTab] = useState(initialTab);
  const [liveData, setLiveData] = useState(null);
  const [analytics, setAnalytics] = useState(null);
  const [connected, setConnected] = useState(false);
  const [lastSyncTime, setLastSyncTime] = useState(null);
  const [, setClockTick] = useState(0);
  const [boardingLog, setBoardingLog] = useState({ tel: [], bus: [] });

  const highestTelIdRef = useRef(0);
  const highestBusIdRef = useRef(0);
  const fastPollBusyRef = useRef(false);

  const addToBoardingLog = useCallback((tel, bus) => {
    setBoardingLog((prev) => ({
      tel: tel.length ? mergeById(prev.tel, tel, 'created_at') : prev.tel,
      bus: bus.length ? mergeById(prev.bus, bus, 'arrived_at') : prev.bus,
    }));
  }, []);

  const applyIncomingTelemetryRow = useCallback((row) => {
    if (!row || row.is_synthetic) return;
    addToBoardingLog([row], []);
    const rowId = Number(row.id || 0);
    if (rowId > 0 && rowId <= highestTelIdRef.current) return;
    if (rowId > 0) highestTelIdRef.current = rowId;

    setConnected(true);
    setLastSyncTime(new Date());
    setLiveData((prev) => {
      const base = prev || {};
      const prevStream = base.recent_telemetry_stream || [];
      const nextStream = [...prevStream.filter((r) => r.id !== row.id), row].slice(-24);
      return {
        ...base,
        latest_telemetry: row,
        crowd_level: row.crowd_level || crowdLevelFor(Number(row.passenger_count ?? 0)),
        recent_telemetry_stream: nextStream,
      };
    });
  }, [addToBoardingLog]);

  const applyIncomingBusRow = useCallback((row) => {
    if (!row) return;
    addToBoardingLog([], [row]);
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
        ? [row, ...prevArrivals.filter((b) => b.id !== row.id)].slice(0, 8)
        : prevArrivals;
      return {
        ...base,
        shuttle_at_bay: freshArrival,
        last_bus_arrived_at: isArrival ? row.arrived_at : base.last_bus_arrived_at,
        recent_bus_arrivals: nextArrivals,
      };
    });
  }, [addToBoardingLog]);

  // Direct 35ms Singapore Supabase HTTP/2 delta check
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
          .limit(50),
        supabase
          .from('bus_arrivals')
          .select('*')
          .gt('id', highestBusIdRef.current)
          .order('id', { ascending: false })
          .limit(20),
      ]);

      if (telRes.data && telRes.data.length > 0) {
        [...telRes.data].reverse().forEach((r) => applyIncomingTelemetryRow(r));
      }
      if (busRes.data && busRes.data.length > 0) {
        [...busRes.data].reverse().forEach((b) => applyIncomingBusRow(b));
      }
    } catch (e) {
      // ignore transient network glitches
    } finally {
      fastPollBusyRef.current = false;
    }
  }, [applyIncomingTelemetryRow, applyIncomingBusRow]);

  // Fast initial hydration directly from Singapore Supabase
  const hydrateDirectFromSupabase = useCallback(async () => {
    if (!hasSupabaseConfig || !supabase) return;
    try {
      const [telRes, busRes] = await Promise.all([
        supabase
          .from('telemetry_logs')
          .select('*')
          .eq('is_synthetic', false)
          .order('id', { ascending: false })
          .limit(24),
        supabase
          .from('bus_arrivals')
          .select('*')
          .order('id', { ascending: false })
          .limit(15),
      ]);

      const since = new Date(Date.now() - BOARDING_FETCH_MS).toISOString();
      const [logTel, logBus] = await Promise.all([
        supabase
          .from('telemetry_logs')
          .select('id,created_at,passenger_count')
          .eq('is_synthetic', false)
          .gte('created_at', since)
          .order('id', { ascending: false })
          .limit(1000),
        supabase.from('bus_arrivals').select('*').gte('arrived_at', since).order('id', { ascending: false }).limit(200),
      ]);
      addToBoardingLog(logTel.data || [], logBus.data || []);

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
        const actualArrivals = busDesc.filter((b) => Number(b.distance_cm) < 15.0).slice(0, 8);
        const shuttleAtBay =
          Boolean(latestBus) &&
          Number(latestBus.distance_cm) < 15.0 &&
          Date.now() - new Date(latestBus.arrived_at).getTime() <= 180000;

        setLiveData((prev) => ({
          ...(prev || {}),
          latest_telemetry: latest,
          crowd_level: latest.crowd_level || crowdLevelFor(Number(latest.passenger_count ?? 0)),
          shuttle_at_bay: shuttleAtBay,
          last_bus_arrived_at: actualArrivals[0]?.arrived_at || prev?.last_bus_arrived_at,
          recent_bus_arrivals: actualArrivals,
          recent_telemetry_stream: streamAsc,
        }));
        setConnected(true);
        setLastSyncTime(new Date());
      }
    } catch (e) {
      // fallback to API
    }
  }, [addToBoardingLog]);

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
      if (hasSupabaseConfig && supabase) {
        const { data } = await supabase
          .from('telemetry_logs')
          .select('created_at,passenger_count,is_raining,is_synthetic')
          .eq('is_synthetic', true)
          .order('id', { ascending: false })
          .limit(1000);
        const built = buildInsights(data || []);
        if (built) {
          setAnalytics(built);
          return;
        }
      }
      const res = await fetch(`${API_BASE}/api/analytics/hourly`);
      if (res.ok) setAnalytics(await res.json());
    } catch (err) {
      // ignore transient glitches
    }
  }, []);

  useEffect(() => {
    hydrateDirectFromSupabase();
    fetchLive();
    fetchAnalytics();

    const fastSupabaseInterval = hasSupabaseConfig ? setInterval(pollSupabaseDirectFast, 350) : null;
    const liveInterval = setInterval(fetchLive, hasSupabaseConfig ? 15000 : 2000);
    const analyticsInterval = setInterval(fetchAnalytics, 25000);
    const relativeTimeTicker = setInterval(() => setClockTick((t) => t + 1), 5000);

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
      clearInterval(relativeTimeTicker);
      if (channel && supabase) supabase.removeChannel(channel);
    };
  }, [
    hydrateDirectFromSupabase,
    pollSupabaseDirectFast,
    fetchLive,
    fetchAnalytics,
    applyIncomingTelemetryRow,
    applyIncomingBusRow,
  ]);

  const telemetry = liveData?.latest_telemetry || {
    stop_id: 'USM_DK_STOP_1',
    passenger_count: 0,
    crowd_level: 'LOW',
    temperature_c: 26.8,
    humidity_pct: 74.0,
    rain_adc: 3400,
    is_raining: false,
  };

  const liveStream = liveData?.recent_telemetry_stream || [];
  const { prediction, advisory } = useMemo(
    () => computeLivePredictionAndAdvisory(telemetry, liveStream, liveData?.prediction),
    [telemetry, liveStream, liveData?.prediction]
  );

  const pax = Math.max(0, Number(telemetry.passenger_count ?? 0));
  const maxCap = prediction.max_capacity || 10;
  const filledSlots = Math.min(maxCap, pax);
  const crowdLevel = crowdLevelFor(pax);
  const isRaining = Boolean(telemetry.is_raining);
  const shuttleAtBay = Boolean(liveData?.shuttle_at_bay);
  const weatherInfo = getWeatherSummary(isRaining, telemetry.rain_adc, telemetry.temperature_c);
  const stopName = getFriendlyStopName(telemetry.stop_id);

  const boarding = useMemo(() => summariseBoarding(boardingLog.tel, boardingLog.bus), [boardingLog]);
  const visitById = new Map(boarding.visits.map((v) => [v.id, v]));
  const lastVisit = boarding.visits.find((v) => v.leftBehind !== null && isRealStop(v));
  const service = serviceReport(boarding, Date.now() - BOARDING_WINDOW_MS);
  const offline = isStopOffline(telemetry.created_at, Date.now());
  const gateClosed = isGateClosed(pax, maxCap);
  const GateIcon = gateClosed ? DoorClosed : DoorOpen;
  const boardedNow = boarding.current?.boarded ?? 0;
  const sendAnotherBus =
    !shuttleAtBay && Boolean(lastVisit) && lastVisit.leftBehind >= SEND_ANOTHER_BUS_AT && pax >= SEND_ANOTHER_BUS_AT;

  const crowdMeta =
    pax >= maxCap
      ? { label: 'At Capacity', pill: 'bg-rose-50 text-rose-700 ring-rose-200', bar: 'bg-rose-500', text: 'text-rose-600' }
      : crowdLevel === 'HIGH'
      ? { label: 'Busy', pill: 'bg-rose-50 text-rose-700 ring-rose-200', bar: 'bg-rose-500', text: 'text-rose-600' }
      : crowdLevel === 'MEDIUM'
      ? { label: 'Moderate', pill: 'bg-amber-50 text-amber-700 ring-amber-200', bar: 'bg-amber-500', text: 'text-amber-600' }
      : { label: 'Quiet', pill: 'bg-emerald-50 text-emerald-700 ring-emerald-200', bar: 'bg-emerald-500', text: 'text-emerald-600' };

  // --- Charts (Refined Minimalist Palette) ---
  const streamLabels = liveStream.length
    ? liveStream.map((r) => formatClockWithSeconds(r.created_at))
    : [formatClockWithSeconds(new Date().toISOString())];
  const streamCounts = liveStream.length ? liveStream.map((r) => r.passenger_count) : [pax];

  const liveTrendData = {
    labels: streamLabels,
    datasets: [
      {
        label: 'Waiting Riders',
        data: streamCounts,
        borderColor: '#4F46E5',
        backgroundColor: 'rgba(79, 70, 229, 0.08)',
        borderWidth: 2.5,
        pointRadius: 2.5,
        pointHoverRadius: 5,
        pointBackgroundColor: '#4F46E5',
        tension: 0.3,
        fill: true,
      },
    ],
  };

  const hourlyProfile = analytics?.hourly_profile || [];
  const hourlyChartData = {
    labels: hourlyProfile.map((h) => h.label),
    datasets: [
      {
        label: 'Average Waiting Riders',
        data: hourlyProfile.map((h) => h.avg_passengers),
        backgroundColor: hourlyProfile.map((h) => (h.is_peak_hour ? '#4F46E5' : '#CBD5E1')),
        borderRadius: 6,
        borderSkipped: false,
      },
    ],
  };

  const weatherComp = analytics?.weather_impact_comparison || [];
  const weatherChartData = {
    labels: weatherComp.map((w) => w.window),
    datasets: [
      {
        label: 'Dry Weather',
        data: weatherComp.map((w) => w.dry_avg),
        backgroundColor: '#94A3B8',
        borderRadius: 6,
        borderSkipped: false,
      },
      {
        label: 'Rainy Weather',
        data: weatherComp.map((w) => w.rainy_avg),
        backgroundColor: '#2563EB',
        borderRadius: 6,
        borderSkipped: false,
      },
    ],
  };

  const lightChartOpts = {
    responsive: true,
    maintainAspectRatio: false,
    animation: { duration: 120 },
    plugins: {
      legend: {
        display: false,
      },
      tooltip: {
        backgroundColor: '#18181B',
        titleColor: '#FAFAFA',
        bodyColor: '#E4E4E7',
        padding: 10,
        cornerRadius: 8,
        displayColors: false,
      },
    },
    scales: {
      x: {
        ticks: { color: '#71717A', font: { size: 11, family: 'Plus Jakarta Sans' }, maxTicksLimit: 6 },
        grid: { display: false },
        border: { display: false },
      },
      y: {
        min: 0,
        suggestedMax: 10,
        ticks: { color: '#71717A', stepSize: 2, font: { size: 11, family: 'JetBrains Mono' } },
        grid: { color: '#F1F5F9' },
        border: { display: false },
      },
    },
  };

  const serviceBuses = service.buses.slice(0, 8).reverse();
  const serviceChartData = {
    labels: serviceBuses.map((v) => formatClockTime(v.arrivedAt)),
    datasets: [
      { label: 'Boarded', data: serviceBuses.map((v) => v.boarded), backgroundColor: '#059669', borderRadius: 4, maxBarThickness: 56 },
      { label: 'Left behind', data: serviceBuses.map((v) => v.leftBehind ?? 0), backgroundColor: '#FB7185', borderRadius: 4, maxBarThickness: 56 },
    ],
  };

  const groupedChartOpts = {
    ...lightChartOpts,
    plugins: {
      ...lightChartOpts.plugins,
      legend: {
        display: true,
        position: 'top',
        align: 'end',
        labels: { color: '#52525B', boxWidth: 10, boxHeight: 10, usePointStyle: true, pointStyle: 'circle', font: { size: 11 } },
      },
    },
  };

  const serviceChartOpts = {
    ...groupedChartOpts,
    scales: {
      x: { ...lightChartOpts.scales.x, stacked: true, ticks: { ...lightChartOpts.scales.x.ticks, maxTicksLimit: 8 } },
      y: { ...lightChartOpts.scales.y, stacked: true },
    },
  };

  // ============================================================================
  // DEDICATED BUS-STOP SIGNBOARD VIEW (For Phone Mounted on Miniature Shelter)
  // ============================================================================
  if (activeTab === 'signboard') {
    return (
      <div className="min-h-screen bg-[#0B0D12] text-white p-5 sm:p-8 flex flex-col justify-between">
        {/* Top Transit Bar */}
        <div className="flex items-center justify-between border-b border-white/10 pb-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-indigo-500 flex items-center justify-center">
              <Bus className="w-5 h-5 text-white" />
            </div>
            <div>
              <div className="text-xs font-semibold uppercase tracking-[0.18em] text-zinc-400">USM Shuttle Network</div>
              <div className="text-xl sm:text-2xl font-extrabold tracking-tight">{stopName}</div>
            </div>
          </div>
          <div className="flex items-center gap-3">
            {offline ? (
              <span className="inline-flex items-center gap-2 text-xs font-semibold text-amber-300 bg-amber-500/10 border border-amber-400/30 px-3 py-1.5 rounded-full">
                <WifiOff className="w-3.5 h-3.5" /> Offline
              </span>
            ) : (
            <span className="inline-flex items-center gap-2 text-xs font-medium text-emerald-400 bg-emerald-500/10 border border-emerald-500/25 px-3 py-1.5 rounded-full">
              <span className="relative flex h-2 w-2">
                <span className="live-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400" />
                <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-400" />
              </span>
              Live
            </span>
            )}
            <button
              onClick={() => setActiveTab('live')}
              className="text-xs font-medium text-zinc-400 hover:text-white border border-white/15 px-3 py-1.5 rounded-lg transition"
            >
              Exit Signboard
            </button>
          </div>
        </div>

        {/* Main Giant Transit Readout */}
        <div className="my-auto py-8 space-y-6 max-w-4xl w-full mx-auto">
          {offline ? (
            <div className="rounded-xl bg-amber-500/15 border border-amber-400/40 px-5 py-3.5 flex items-center gap-3 text-amber-200">
              <WifiOff className="w-5 h-5 shrink-0" />
              <span className="text-sm sm:text-base font-semibold">
                Stop is offline. Numbers are from {formatRelativeTime(telemetry.created_at)}.
              </span>
            </div>
          ) : (
            gateClosed && (
              <div className="rounded-xl bg-rose-500 px-5 py-3.5 flex items-center gap-3 text-white">
                <DoorClosed className="w-6 h-6 shrink-0" />
                <span className="text-base sm:text-lg font-bold">Entrance closed: the stop is full</span>
              </div>
            )
          )}
          {shuttleAtBay ? (
            <div className="rounded-2xl bg-emerald-500 text-zinc-950 px-6 py-5 flex items-center justify-between shadow-2xl shadow-emerald-500/20">
              <div className="flex items-center gap-4">
                <Bus className="w-10 h-10 shrink-0" />
                <div>
                  <div className="text-xs font-bold uppercase tracking-[0.18em] opacity-80">Bay Status</div>
                  <div className="text-2xl sm:text-4xl font-extrabold tracking-tight">SHUTTLE AT BAY · BOARDING</div>
                </div>
              </div>
              <div className="text-right shrink-0">
                <div className="text-4xl font-extrabold font-mono-num">{boardedNow}</div>
                <div className="text-xs font-bold uppercase tracking-[0.14em] opacity-80">Boarded</div>
              </div>
            </div>
          ) : (
            <div className="rounded-2xl bg-white/[0.04] border border-white/10 px-6 py-4 flex items-center justify-between">
              <div className="flex items-center gap-3">
                <Bus className="w-6 h-6 text-zinc-400" />
                <span className="text-lg sm:text-xl font-semibold text-zinc-200">Next Shuttle En Route</span>
              </div>
              <div className="text-sm text-zinc-400 text-right">
                <div>Last arrival: {formatRelativeTime(liveData?.last_bus_arrived_at)}</div>
                {lastVisit && (
                  <div className="text-zinc-200 font-semibold">
                    {lastVisit.boarded} boarded · {lastVisit.leftBehind} left behind
                  </div>
                )}
              </div>
            </div>
          )}

          {sendAnotherBus && (
            <div className="rounded-xl bg-rose-500/15 border border-rose-400/40 px-5 py-3.5 flex items-center gap-3 text-rose-200">
              <Bus className="w-5 h-5 shrink-0" />
              <span className="text-sm sm:text-base font-semibold">
                Send another bus: {lastVisit.leftBehind} riders could not board the last one.
              </span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
            <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-6 flex flex-col justify-between">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-[0.16em] text-zinc-400">Waiting Now</span>
                <span
                  className={`text-xs font-bold px-2.5 py-1 rounded-full ${
                    crowdLevel === 'HIGH'
                      ? 'bg-rose-500/20 text-rose-300'
                      : crowdLevel === 'MEDIUM'
                      ? 'bg-amber-500/20 text-amber-300'
                      : 'bg-emerald-500/20 text-emerald-300'
                  }`}
                >
                  {crowdMeta.label}
                </span>
              </div>
              <div className="my-5 flex items-baseline gap-2.5">
                <span className="text-7xl font-extrabold font-mono-num tracking-tight">{pax}</span>
                <span className="text-2xl font-semibold text-zinc-500">/ {maxCap}</span>
              </div>
              <div className="grid grid-cols-10 gap-1.5">
                {Array.from({ length: maxCap }).map((_, idx) => (
                  <div
                    key={idx}
                    className={`h-3 rounded-sm transition-all duration-150 ${
                      idx < filledSlots ? crowdMeta.bar : 'bg-white/10'
                    }`}
                  />
                ))}
              </div>
            </div>

            <div className="rounded-2xl bg-white/[0.04] border border-white/10 p-6 flex flex-col justify-between gap-4">
              <div>
                <div className="text-xs font-semibold uppercase tracking-[0.16em] text-zinc-400">Estimated Fill Time</div>
                <div className="mt-2">
                  {pax >= maxCap ? (
                    <span className="text-4xl font-extrabold text-rose-400">At Capacity</span>
                  ) : prediction.estimated_minutes_to_capacity != null ? (
                    <div className="flex items-baseline gap-2">
                      <span className="text-5xl font-extrabold font-mono-num text-amber-300">
                        ~{Number(prediction.estimated_minutes_to_capacity).toFixed(1)}
                      </span>
                      <span className="text-xl text-zinc-400 font-semibold">mins</span>
                    </div>
                  ) : (
                    <span className="text-3xl font-bold text-emerald-300">Stable Flow</span>
                  )}
                </div>
              </div>

              <div className="border-t border-white/10 pt-4 flex items-center justify-between text-sm">
                <div className="flex items-center gap-2">
                  {isRaining ? <CloudRain className="w-5 h-5 text-sky-400" /> : <Sun className="w-5 h-5 text-amber-400" />}
                  <span className="font-semibold text-zinc-100">{weatherInfo.condition}</span>
                </div>
                <div className="font-mono-num text-zinc-300">
                  {Number(telemetry.temperature_c ?? 26.8).toFixed(1)}°C · {Number(telemetry.humidity_pct ?? 74).toFixed(0)}%
                </div>
              </div>
            </div>
          </div>

          {advisory && (
            <div className="rounded-xl bg-amber-500/15 border border-amber-400/40 px-5 py-3.5 flex items-center gap-3 text-amber-200">
              <AlertCircle className="w-5 h-5 shrink-0 text-amber-300" />
              <span className="text-sm sm:text-base font-medium">{advisory.message}</span>
            </div>
          )}
        </div>

        {/* Footer Clock */}
        <div className="border-t border-white/10 pt-4 flex items-center justify-between text-xs text-zinc-500">
          <span>CampusFlow Smart Transit Display</span>
          <span className="font-mono-num text-zinc-300">{formatClockWithSeconds(new Date().toISOString())}</span>
        </div>
      </div>
    );
  }

  // ============================================================================
  // MAIN END-USER TRANSIT WEB APP (Clean Light Architectural Design)
  // ============================================================================
  return (
    <div className="min-h-screen bg-[#F5F6F8] text-zinc-900">
      {/* Top Navigation Bar */}
      <nav className="sticky top-0 z-20 bg-white/85 backdrop-blur-md border-b border-zinc-200/80">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-zinc-900 text-white flex items-center justify-center shrink-0 shadow-sm">
              <Bus className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="font-extrabold text-[15px] tracking-tight text-zinc-900">CampusFlow</span>
                <span className="hidden lg:inline-flex items-center gap-1 text-xs font-medium text-zinc-500 bg-zinc-100 px-2 py-0.5 rounded-md">
                  <MapPin className="w-3 h-3 text-zinc-400" />
                  {stopName}
                </span>
              </div>
              <p className="text-[11px] text-zinc-500 truncate">USM Campus Shuttle Live</p>
            </div>
          </div>

          {/* Segmented View Switcher */}
          <div className="flex items-center gap-1 bg-zinc-100 p-1 rounded-xl border border-zinc-200/70 text-xs font-semibold whitespace-nowrap">
            <button
              onClick={() => setActiveTab('live')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg transition ${
                activeTab === 'live' ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-800'
              }`}
            >
              <Radio className="w-3.5 h-3.5" />
              Live Stop
            </button>
            <button
              onClick={() => setActiveTab('insights')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg transition ${
                activeTab === 'insights' ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-800'
              }`}
            >
              <BarChart3 className="w-3.5 h-3.5" />
              Insights
            </button>
            <button
              onClick={() => setActiveTab('signboard')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-zinc-500 hover:text-zinc-800 transition"
              title="Open full-screen bus stop signboard"
            >
              <Monitor className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Signboard</span>
            </button>
          </div>

          {/* Minimal Live Status */}
          <div className="hidden md:flex items-center gap-2 text-xs whitespace-nowrap">
            <span
              className={`inline-flex items-center gap-2 px-2.5 py-1 rounded-full font-medium ${
                offline
                  ? 'text-amber-800 bg-amber-50 ring-1 ring-amber-200'
                  : connected
                  ? 'text-emerald-700 bg-emerald-50 ring-1 ring-emerald-200/80'
                  : 'text-zinc-500 bg-zinc-100'
              }`}
            >
              <span className="relative flex h-2 w-2">
                {connected && !offline && <span className="live-ping absolute inline-flex h-full w-full rounded-full bg-emerald-500" />}
                <span className={`relative inline-flex rounded-full h-2 w-2 ${offline ? 'bg-amber-500' : connected ? 'bg-emerald-500' : 'bg-zinc-400'}`} />
              </span>
              {offline ? 'Offline' : connected ? 'Live' : 'Connecting'}
            </span>
            {lastSyncTime && <span className="text-zinc-400 font-mono-num">{formatClockTime(lastSyncTime.toISOString())}</span>}
          </div>
        </div>
      </nav>

      <main className="max-w-6xl mx-auto px-4 sm:px-6 py-6 space-y-5">
        {offline && (
          <div role="status" className="rounded-xl bg-amber-50 border border-amber-200 px-5 py-3 flex items-center gap-3 text-sm text-amber-900">
            <WifiOff className="w-4 h-4 shrink-0 text-amber-600" />
            <span>
              <span className="font-bold">The stop is offline.</span> Last reading: {formatRelativeTime(telemetry.created_at)}. The numbers below may be out of date.
            </span>
          </div>
        )}
        {activeTab === 'live' ? (
          <>
            {/* Asymmetric 7 : 5 Hero Bento */}
            <section className="grid grid-cols-1 lg:grid-cols-12 gap-5">
              {/* Left 7 Cols: Primary Stop Queue & Capacity Hero */}
              <div className="lg:col-span-7 bg-white rounded-2xl border border-zinc-200/80 shadow-[0_1px_2px_rgba(0,0,0,0.03)] flex flex-col justify-between overflow-hidden">
                <div className="p-6 space-y-6">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <p className="text-xs font-semibold text-zinc-400 uppercase tracking-wider">Current Stop Queue</p>
                      <h1 className="text-lg font-bold text-zinc-900 mt-0.5">{stopName}</h1>
                    </div>
                    <span className={`inline-flex items-center text-xs font-semibold px-3 py-1 rounded-full ring-1 ${crowdMeta.pill}`}>
                      {crowdMeta.label}
                    </span>
                  </div>

                  {/* Big Architectural Counter + Segmented 10-Slot Capacity Meter */}
                  <div className="space-y-4">
                    <div className="flex items-baseline justify-between flex-wrap gap-3">
                      <div className="flex items-baseline gap-2.5">
                        <span className="text-6xl font-extrabold font-mono-num tracking-tight text-zinc-950">{pax}</span>
                        <span className="text-lg font-medium text-zinc-400">of {maxCap} waiting</span>
                      </div>

                      <div className="text-right">
                        <div className="text-xs text-zinc-400 font-medium">Estimated Fill Time</div>
                        <div className="text-base font-bold text-zinc-900 flex items-center justify-end gap-1.5 mt-0.5">
                          <Clock className="w-4 h-4 text-indigo-500" />
                          {pax >= maxCap ? (
                            <span className="text-rose-600">At capacity now</span>
                          ) : prediction.estimated_minutes_to_capacity != null ? (
                            <span className="font-mono-num">~{Number(prediction.estimated_minutes_to_capacity).toFixed(1)} mins</span>
                          ) : (
                            <span className="text-emerald-600">Stable flow</span>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* 10 Individual Capacity Slots */}
                    <div className="grid grid-cols-10 gap-1.5" aria-label="Shelter capacity slots">
                      {Array.from({ length: maxCap }).map((_, idx) => (
                        <div
                          key={idx}
                          className={`h-2.5 rounded-full transition-colors duration-150 ${
                            idx < filledSlots ? crowdMeta.bar : 'bg-zinc-100'
                          }`}
                        />
                      ))}
                    </div>

                    {!offline && (
                      <div
                        className={`flex items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-sm font-semibold ${
                          gateClosed ? 'bg-rose-600 text-white' : 'bg-zinc-50 text-zinc-700 border border-zinc-100'
                        }`}
                      >
                        <GateIcon className="w-4 h-4 shrink-0" />
                        {gateClosed ? 'Entrance closed: the stop is full' : 'Entrance open'}
                      </div>
                    )}

                    <div className="flex items-center justify-between text-xs text-zinc-500 pt-1">
                      <span>Arrival pace: ~{prediction.effective_arrival_rate_per_min} riders/min</span>
                      <span className={weatherInfo.isElevated ? 'font-semibold text-blue-600' : 'text-zinc-500'}>
                        {weatherInfo.demandNote}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Integrated Live Advisory Strip (Always synced to exact live count — never stale!) */}
                {advisory ? (
                  <div
                    className={`px-6 py-3.5 border-t flex items-start gap-3 ${
                      advisory.severity === 'CRITICAL'
                        ? 'bg-rose-50/90 border-rose-100 text-rose-900'
                        : 'bg-amber-50/90 border-amber-100 text-amber-900'
                    }`}
                  >
                    <AlertCircle
                      className={`w-4 h-4 shrink-0 mt-0.5 ${
                        advisory.severity === 'CRITICAL' ? 'text-rose-600' : 'text-amber-600'
                      }`}
                    />
                    <div className="text-xs sm:text-[13px] leading-snug">
                      <span className="font-bold mr-1.5">{advisory.title}:</span>
                      <span>{advisory.message}</span>
                    </div>
                  </div>
                ) : (
                  <div className="px-6 py-3 border-t border-zinc-100 bg-zinc-50/60 flex items-center justify-between text-xs text-zinc-500">
                    <span>Shelter flow is comfortable — no crowding expected soon.</span>
                    <button
                      onClick={() => setActiveTab('insights')}
                      className="inline-flex items-center gap-1 font-semibold text-indigo-600 hover:text-indigo-700 shrink-0 ml-3"
                    >
                      Peak hours <ArrowUpRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </div>

              {/* Right 5 Cols: Stacked Shuttle Bay + Stop Weather */}
              <div className="lg:col-span-5 flex flex-col gap-5">
                {/* Shuttle Bay Card */}
                <div
                  className={`rounded-2xl p-6 border transition-colors flex-1 flex flex-col justify-between ${
                    shuttleAtBay
                      ? 'bg-emerald-600 text-white border-emerald-600 shadow-lg shadow-emerald-600/15'
                      : 'bg-white text-zinc-900 border-zinc-200/80 shadow-[0_1px_2px_rgba(0,0,0,0.03)]'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span
                      className={`text-xs font-semibold uppercase tracking-wider ${
                        shuttleAtBay ? 'text-emerald-100' : 'text-zinc-400'
                      }`}
                    >
                      Shuttle Bay
                    </span>
                    <div
                      className={`w-8 h-8 rounded-xl flex items-center justify-center ${
                        shuttleAtBay ? 'bg-white/15 text-white' : 'bg-zinc-100 text-zinc-600'
                      }`}
                    >
                      <Bus className="w-4 h-4" />
                    </div>
                  </div>

                  <div className="my-4">
                    {shuttleAtBay ? (
                      <>
                        <div className="inline-flex items-center gap-2 text-xs font-semibold bg-white/15 px-2.5 py-1 rounded-full mb-2">
                          <span className="relative flex h-2 w-2">
                            <span className="live-ping absolute inline-flex h-full w-full rounded-full bg-white" />
                            <span className="relative inline-flex rounded-full h-2 w-2 bg-white" />
                          </span>
                          Boarding Now
                        </div>
                        <div className="text-2xl font-extrabold tracking-tight">Shuttle Arrived at Bay</div>
                        <p className="text-sm text-emerald-50 mt-1">
                          <span className="font-bold font-mono-num">{boardedNow}</span> boarded,{' '}
                          <span className="font-bold font-mono-num">{pax}</span> still waiting
                        </p>
                      </>
                    ) : (
                      <>
                        <div className="text-2xl font-bold tracking-tight text-zinc-900">No Shuttle at Bay</div>
                        {lastVisit ? (
                          <p className="text-sm text-zinc-600 mt-1">
                            Last bus: <span className="font-bold text-zinc-900">{lastVisit.boarded} boarded</span>,{' '}
                            <span className="font-bold text-zinc-900">{lastVisit.leftBehind} left behind</span>
                          </p>
                        ) : (
                          <p className="text-xs text-zinc-500 mt-1">Updates immediately when a shuttle pulls in.</p>
                        )}
                        {sendAnotherBus && (
                          <p className="mt-3 inline-flex items-center gap-2 text-xs font-semibold text-rose-700 bg-rose-50 ring-1 ring-rose-200 px-2.5 py-1.5 rounded-lg">
                            <AlertCircle className="w-4 h-4 shrink-0" />
                            Send another bus: {lastVisit.leftBehind} riders could not board
                          </p>
                        )}
                      </>
                    )}
                  </div>

                  <div
                    className={`text-xs flex items-center justify-between pt-3 border-t ${
                      shuttleAtBay ? 'border-white/15 text-emerald-100' : 'border-zinc-100 text-zinc-500'
                    }`}
                  >
                    <span>Last shuttle arrival</span>
                    <span className={`font-semibold ${shuttleAtBay ? 'text-white' : 'text-zinc-800'}`}>
                      {formatRelativeTime(liveData?.last_bus_arrived_at)}
                    </span>
                  </div>
                  <div
                    className={`text-xs flex items-center justify-between pt-2 ${
                      shuttleAtBay ? 'text-emerald-100' : 'text-zinc-500'
                    }`}
                  >
                    <span>Left without a bus, last hour</span>
                    <span className={`font-semibold font-mono-num ${shuttleAtBay ? 'text-white' : 'text-zinc-800'}`}>
                      {service.gaveUp}
                    </span>
                  </div>
                </div>

                {/* Live Stop Weather Card */}
                <div
                  className={`rounded-2xl p-6 border transition-colors ${
                    isRaining
                      ? 'bg-blue-50/70 border-blue-200'
                      : 'bg-white border-zinc-200/80 shadow-[0_1px_2px_rgba(0,0,0,0.03)]'
                  }`}
                >
                  <div className="flex items-center justify-between mb-4">
                    <span className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Stop Weather</span>
                    <span
                      className={`inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-full ${
                        isRaining ? 'bg-blue-600 text-white' : 'bg-zinc-100 text-zinc-700'
                      }`}
                    >
                      {isRaining ? <CloudRain className="w-3.5 h-3.5" /> : <Sun className="w-3.5 h-3.5 text-amber-500" />}
                      {weatherInfo.condition}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div className="rounded-xl bg-white/90 border border-zinc-200/70 px-3.5 py-2.5">
                      <div className="text-[11px] font-medium text-zinc-400 flex items-center gap-1">
                        <Thermometer className="w-3.5 h-3.5 text-orange-500" /> Temperature
                      </div>
                      <div className="text-2xl font-extrabold font-mono-num text-zinc-900 mt-0.5">
                        {Number(telemetry.temperature_c ?? 26.8).toFixed(1)}°C
                      </div>
                    </div>

                    <div className="rounded-xl bg-white/90 border border-zinc-200/70 px-3.5 py-2.5">
                      <div className="text-[11px] font-medium text-zinc-400 flex items-center gap-1">
                        <Droplets className="w-3.5 h-3.5 text-sky-500" /> Humidity
                      </div>
                      <div className="text-2xl font-extrabold font-mono-num text-zinc-900 mt-0.5">
                        {Number(telemetry.humidity_pct ?? 74).toFixed(0)}%
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </section>

            {/* Lower 7 : 5 Live Activity + Recent Shuttle Arrivals */}
            <section className="grid grid-cols-1 lg:grid-cols-12 gap-5">
              {/* Live Queue Trend */}
              <div className="lg:col-span-7 bg-white rounded-2xl border border-zinc-200/80 shadow-[0_1px_2px_rgba(0,0,0,0.03)] p-6">
                <div className="flex items-center justify-between mb-4">
                  <div>
                    <h2 className="text-sm font-bold text-zinc-900">Live Queue Activity</h2>
                    <p className="text-xs text-zinc-400">Real-time waiting riders at this stop</p>
                  </div>
                  <span className="text-xs font-medium text-zinc-400">Capacity: {maxCap}</span>
                </div>
                <div className="h-56">
                  <Line data={liveTrendData} options={lightChartOpts} />
                </div>
              </div>

              {/* Recent Shuttle Arrivals */}
              <div className="lg:col-span-5 bg-white rounded-2xl border border-zinc-200/80 shadow-[0_1px_2px_rgba(0,0,0,0.03)] p-6 flex flex-col">
                <div className="flex items-center justify-between mb-4">
                  <div>
                    <h2 className="text-sm font-bold text-zinc-900">Recent Shuttles</h2>
                    <p className="text-xs text-zinc-400">Latest arrivals at {stopName}</p>
                  </div>
                </div>

                <div className="space-y-2.5 overflow-y-auto max-h-56 pr-1">
                  {(liveData?.recent_bus_arrivals || []).slice(0, 6).map((b) => (
                    <div
                      key={b.id}
                      className="flex items-center justify-between px-3.5 py-2.5 rounded-xl bg-zinc-50 border border-zinc-100"
                    >
                      <div className="flex items-center gap-3">
                        <div className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
                        <div>
                          <div className="text-xs font-semibold text-zinc-900">Shuttle Arrived</div>
                          <div className="text-[11px] text-zinc-500">
                            {b.waiting_before_boarding} waiting
                            {visitById.has(b.id) && ` · ${visitById.get(b.id).boarded} boarded`}
                            {visitById.get(b.id)?.leftBehind != null && ` · ${visitById.get(b.id).leftBehind} left behind`}
                          </div>
                        </div>
                      </div>
                      <span className="text-xs font-mono-num text-zinc-500">{formatClockTime(b.arrived_at)}</span>
                    </div>
                  ))}

                  {!(liveData?.recent_bus_arrivals || []).length && (
                    <div className="py-12 text-center text-xs text-zinc-400">
                      Shuttle arrivals will appear here as soon as a bus pulls into the bay.
                    </div>
                  )}
                </div>
              </div>
            </section>
          </>
        ) : (
          /* Insights Tab: Clean 24-Hour Peak Demand & Weather Impact */
          <section className="space-y-5">
            <div className="flex flex-wrap items-end justify-between gap-2">
              <div>
                <h1 className="text-xl font-extrabold tracking-tight text-zinc-900">Ridership Insights</h1>
                <p className="text-xs text-zinc-500 mt-0.5">
                  How well buses serve the stop, and when it gets busy
                </p>
              </div>
              <button
                onClick={() => setActiveTab('live')}
                className="text-xs font-semibold text-indigo-600 hover:text-indigo-700"
              >
                ← Back to Live Stop
              </button>
            </div>

            <div className="bg-white rounded-2xl border border-zinc-200/80 shadow-[0_1px_2px_rgba(0,0,0,0.03)] p-6 space-y-5">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h2 className="text-sm font-bold text-zinc-900">Bus Service Report</h2>
                  <p className="text-xs text-zinc-500">Live sensor data from the last hour</p>
                </div>
                {service.finishedBuses > 0 && (
                  <span
                    className={`text-xs font-semibold px-3 py-1 rounded-full ring-1 ${
                      service.busesLeavingPeople
                        ? 'bg-rose-50 text-rose-700 ring-rose-200'
                        : 'bg-emerald-50 text-emerald-700 ring-emerald-200'
                    }`}
                  >
                    {service.busesLeavingPeople
                      ? `${service.busesLeavingPeople} of ${service.finishedBuses} buses left people behind`
                      : 'Every bus cleared the stop'}
                  </span>
                )}
              </div>
              <dl className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                {[
                  ['Boarded per bus', service.boardedPerBus === null ? '-' : service.boardedPerBus.toFixed(1)],
                  ['Left behind by buses', service.leftBehind],
                  ['Gave up waiting', service.gaveUp],
                  ['Minutes between buses', service.minutesBetweenBuses === null ? '-' : service.minutesBetweenBuses.toFixed(1)],
                ].map(([label, value]) => (
                  <div key={label} className="rounded-xl bg-zinc-50 border border-zinc-100 px-4 py-3">
                    <dt className="text-xs text-zinc-500">{label}</dt>
                    <dd className="text-2xl font-extrabold font-mono-num text-zinc-900 mt-0.5">{value}</dd>
                  </div>
                ))}
              </dl>
              {service.buses.length ? (
                <div className="h-56">
                  <Bar data={serviceChartData} options={serviceChartOpts} />
                </div>
              ) : (
                <p className="py-8 text-center text-xs text-zinc-500">No buses in the last hour.</p>
              )}
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
              <div className="lg:col-span-7 bg-white rounded-2xl border border-zinc-200/80 shadow-[0_1px_2px_rgba(0,0,0,0.03)] p-6">
                <div className="flex items-center justify-between mb-4">
                  <div>
                    <h2 className="text-sm font-bold text-zinc-900">24-Hour Peak Demand</h2>
                    <p className="text-xs text-zinc-400">Simulated 14-day campus data. The three busiest hours are highlighted.</p>
                  </div>
                </div>
                <div className="h-72">
                  <Bar data={hourlyChartData} options={lightChartOpts} />
                </div>
              </div>

              <div className="lg:col-span-5 bg-white rounded-2xl border border-zinc-200/80 shadow-[0_1px_2px_rgba(0,0,0,0.03)] p-6">
                <div className="mb-4">
                  <h2 className="text-sm font-bold text-zinc-900">Weather Impact on Ridership</h2>
                  <p className="text-xs text-zinc-400">Simulated 14-day campus data, dry and rainy hours</p>
                </div>
                <div className="h-72">
                  <Bar data={weatherChartData} options={groupedChartOpts} />
                </div>
              </div>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
