"""
CampusFlow (CPC357) — FastAPI Analytics & Weather-Adjusted Prediction Backend
Endpoints:
  - POST /api/telemetry        (X-API-Key secured; logs telemetry + evaluates alerts + returns prediction)
  - POST /api/bus-arrival      (X-API-Key secured; logs shuttle arrival event)
  - GET  /api/live             (Latest telemetry, weather multiplier, Time-to-Capacity T_cap, alerts, recent logs)
  - GET  /api/analytics/hourly (24-hour USM demand profile, Top 3 peak hours, Rainy vs. Dry comparison)
"""

import asyncio
import os
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from seed_history import MYT, USM_HOURLY_BASE_DEMAND, crowd_level_for, generate_synthetic_records

load_dotenv()

app = FastAPI(
    title="CampusFlow IoT Analytics & Prediction API",
    description="Weather-Aware Campus Shuttle Bus Stop Crowd Monitoring & Demand Prediction System (CPC357 - USM)",
    version="1.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# --- Configuration Helpers ---
def get_supabase_config() -> tuple[str, str]:
    url = os.getenv("SUPABASE_URL", "").strip().rstrip("/")
    key = os.getenv("SUPABASE_KEY", "").strip()
    if not url or not key or "your-project-id" in url:
        return "", ""
    return url, key


def get_iot_api_key() -> str:
    return os.getenv("IOT_API_KEY", "campusflow-usm-secret-2027").strip()


def get_max_capacity() -> int:
    return int(os.getenv("MAX_CAPACITY", "10"))


# --- In-Memory Store (Used automatically before Supabase keys are added, or mirrored for sub-ms fallback) ---
LOCAL_SYNTHETIC_LOGS: List[Dict[str, Any]] = generate_synthetic_records(days=14)
LOCAL_LIVE_LOGS: List[Dict[str, Any]] = []
LOCAL_BUS_ARRIVALS: List[Dict[str, Any]] = []
LOCAL_ALERTS: List[Dict[str, Any]] = []
_local_id_counter = 1000


def _next_id() -> int:
    global _local_id_counter
    _local_id_counter += 1
    return _local_id_counter


# --- Pydantic Schemas ---
class TelemetryIn(BaseModel):
    stop_id: str = Field(default="USM_DK_STOP_1")
    passenger_count: int = Field(..., ge=0, le=200)
    temperature_c: float = Field(default=28.0)
    humidity_pct: float = Field(default=70.0)
    rain_adc: int = Field(default=4095, ge=0, le=4095)
    is_raining: bool = Field(default=False)
    event: Optional[str] = Field(default="HEARTBEAT")


class BusArrivalIn(BaseModel):
    stop_id: str = Field(default="USM_DK_STOP_1")
    waiting_before_boarding: int = Field(default=0, ge=0)
    distance_cm: float = Field(..., ge=0.0)


# --- Weather-Adjusted Time-to-Capacity Math (Report Section 4.2) ---
def historical_base_rate_per_min(hour_myt: int) -> float:
    """Fallback arrival rate (passengers/min) derived from USM hourly campus demand profile."""
    hourly_avg_waiting = USM_HOURLY_BASE_DEMAND.get(hour_myt, 2.0)
    # Convert hourly queue baseline into realistic prototype arrival rate (0.35 to 1.35 pax/min)
    return round(max(0.35, hourly_avg_waiting / 5.8), 2)


def compute_weather_multiplier(is_raining: bool, rain_adc: int, temperature_c: float) -> tuple[float, str, str]:
    if is_raining and rain_adc < 1500:
        return 1.50, "HEAVY_RAIN", "1.50x Heavy Rain Surge"
    if is_raining:
        return 1.40, "RAIN_DETECTED", "1.40x Rain Surge"
    if temperature_c >= 33.0:
        return 1.15, "HIGH_HEAT", "1.15x High Heat Surge"
    return 1.00, "DRY_NORMAL", "1.00x Normal Dry"


def compute_rolling_base_rate(recent_live_rows: List[Dict[str, Any]], now_utc: datetime) -> tuple[float, str]:
    """
    Base Arrival Rate (R_base) = net passenger entries per minute over a rolling 3-minute window,
    falling back to historical rate for the current hour if no positive recent net entries.
    """
    window_start = now_utc - timedelta(minutes=3)
    in_window: List[tuple[datetime, int]] = []

    for r in recent_live_rows:
        if r.get("is_synthetic"):
            continue
        try:
            ts = datetime.fromisoformat(str(r["created_at"]).replace("Z", "+00:00"))
        except Exception:
            continue
        if ts >= window_start:
            in_window.append((ts, int(r["passenger_count"])))

    in_window.sort(key=lambda x: x[0])

    if len(in_window) >= 2:
        # Sum positive passenger increments across the rolling 3-minute window
        pos_entries = 0
        for i in range(1, len(in_window)):
            diff = in_window[i][1] - in_window[i - 1][1]
            if diff > 0:
                pos_entries += diff

        elapsed_min = max(1.0, (in_window[-1][0] - in_window[0][0]).total_seconds() / 60.0)
        if pos_entries > 0:
            return round(pos_entries / min(3.0, elapsed_min), 2), "live_3min_window"

    hour_myt = now_utc.astimezone(MYT).hour
    return historical_base_rate_per_min(hour_myt), "historical_hourly_fallback"


def evaluate_prediction(latest_row: Dict[str, Any], recent_live_rows: List[Dict[str, Any]]) -> Dict[str, Any]:
    c_max = get_max_capacity()
    current_count = int(latest_row.get("passenger_count", 0))
    is_raining = bool(latest_row.get("is_raining", False))
    rain_adc = int(latest_row.get("rain_adc", 4095))
    temp_c = float(latest_row.get("temperature_c", 28.0))

    now_utc = datetime.now(timezone.utc)
    r_base, rate_source = compute_rolling_base_rate(recent_live_rows, now_utc)
    m_weather, weather_code, weather_label = compute_weather_multiplier(is_raining, rain_adc, temp_c)
    r_eff = round(r_base * m_weather, 2)

    if current_count >= c_max:
        t_cap: Optional[float] = 0.0
        status_text = "At Capacity"
    elif r_eff <= 0:
        t_cap = None
        status_text = "Stable / Low Flow"
    else:
        t_cap = round((c_max - current_count) / r_eff, 2)
        status_text = f"~{t_cap:.1f} mins to full capacity"

    should_alert = (
        (current_count >= c_max)
        or (t_cap is not None and current_count > 0 and t_cap <= 5.0)
        or (is_raining and current_count >= 4)
    )

    return {
        "max_capacity": c_max,
        "current_count": current_count,
        "base_arrival_rate_per_min": r_base,
        "rate_source": rate_source,
        "weather_multiplier": m_weather,
        "weather_code": weather_code,
        "weather_label": weather_label,
        "effective_arrival_rate_per_min": r_eff,
        "estimated_minutes_to_capacity": t_cap,
        "capacity_status": status_text,
        "should_trigger_alert": should_alert,
    }


# --- Supabase REST Helpers ---
def _sb_headers(key: str, prefer: str = "return=representation") -> Dict[str, str]:
    return {
        "apikey": key,
        "Authorization": f"Bearer {key}",
        "Content-Type": "application/json",
        "Prefer": prefer,
    }


async def sb_fetch_recent_live(url: str, key: str, limit: int = 30) -> List[Dict[str, Any]]:
    async with httpx.AsyncClient(timeout=10.0) as client:
        resp = await client.get(
            f"{url}/rest/v1/telemetry_logs",
            params={"is_synthetic": "eq.false", "order": "created_at.desc", "limit": str(limit)},
            headers=_sb_headers(key),
        )
        resp.raise_for_status()
        return resp.json()


# --- Security Dependency Helper ---
def verify_api_key(x_api_key: Optional[str]) -> None:
    expected = get_iot_api_key()
    if not x_api_key or x_api_key.strip() != expected:
        raise HTTPException(status_code=401, detail="Invalid or missing X-API-Key header")


# --- API Endpoints ---
@app.get("/")
async def root() -> Dict[str, Any]:
    url, _ = get_supabase_config()
    return {
        "service": "CampusFlow FastAPI Backend",
        "status": "online",
        "storage_mode": "supabase_cloud" if url else "local_memory_ready_for_supabase",
        "docs_url": "/docs",
    }


@app.post("/api/telemetry")
async def ingest_telemetry(
    payload: TelemetryIn,
    x_api_key: Optional[str] = Header(default=None, alias="X-API-Key"),
) -> Dict[str, Any]:
    verify_api_key(x_api_key)

    now_iso = datetime.now(timezone.utc).isoformat()
    crowd = crowd_level_for(payload.passenger_count)
    row = {
        "created_at": now_iso,
        "stop_id": payload.stop_id,
        "passenger_count": payload.passenger_count,
        "crowd_level": crowd,
        "temperature_c": payload.temperature_c,
        "humidity_pct": payload.humidity_pct,
        "rain_adc": payload.rain_adc,
        "is_raining": payload.is_raining,
        "is_synthetic": False,
    }

    sb_url, sb_key = get_supabase_config()
    active_alert: Optional[Dict[str, Any]] = None

    if sb_url:
        async with httpx.AsyncClient(timeout=10.0) as client:
            ins = await client.post(
                f"{sb_url}/rest/v1/telemetry_logs",
                headers=_sb_headers(sb_key),
                json=row,
            )
            ins.raise_for_status()
            inserted_rows = ins.json()
            saved_row = inserted_rows[0] if inserted_rows else {**row, "id": _next_id()}

            recent_live = await sb_fetch_recent_live(sb_url, sb_key, limit=30)
            prediction = evaluate_prediction(saved_row, recent_live)

            if payload.passenger_count == 0 and not payload.is_raining:
                await client.patch(
                    f"{sb_url}/rest/v1/alerts",
                    params={"active": "eq.true"},
                    headers=_sb_headers(sb_key, prefer="return=minimal"),
                    json={"active": False},
                )
            elif prediction["should_trigger_alert"]:
                t_val = prediction["estimated_minutes_to_capacity"]
                t_str = f"{t_val:.1f}" if t_val is not None else "0.0"
                if payload.is_raining:
                    a_type = "RAIN_SURGE_PREDICTION"
                    msg = (
                        f"Predicted overcrowding in {t_str} mins due to rain surge "
                        f"({prediction['weather_multiplier']:.2f}x) — recommend dispatching extra shuttle or using Stop B."
                    )
                else:
                    a_type = "CAPACITY_THRESHOLD"
                    msg = (
                        f"High shelter demand ({payload.passenger_count}/{prediction['max_capacity']} waiting, "
                        f"full capacity in ~{t_str} mins) — recommend extra shuttle dispatch."
                    )
                sev = "CRITICAL" if (payload.passenger_count >= 7 or (t_val is not None and t_val <= 2.5)) else "WARNING"

                # Deactivate older alerts first so top banner stays clean and current
                await client.patch(
                    f"{sb_url}/rest/v1/alerts",
                    params={"active": "eq.true"},
                    headers=_sb_headers(sb_key, prefer="return=minimal"),
                    json={"active": False},
                )
                al_resp = await client.post(
                    f"{sb_url}/rest/v1/alerts",
                    headers=_sb_headers(sb_key),
                    json={"alert_type": a_type, "severity": sev, "message": msg, "active": True},
                )
                al_resp.raise_for_status()
                al_rows = al_resp.json()
                active_alert = al_rows[0] if al_rows else None
    else:
        saved_row = {**row, "id": _next_id()}
        LOCAL_LIVE_LOGS.append(saved_row)
        prediction = evaluate_prediction(saved_row, LOCAL_LIVE_LOGS[-30:])

        if payload.passenger_count == 0 and not payload.is_raining:
            for a in LOCAL_ALERTS:
                a["active"] = False
        elif prediction["should_trigger_alert"]:
            for a in LOCAL_ALERTS:
                a["active"] = False
            t_val = prediction["estimated_minutes_to_capacity"]
            t_str = f"{t_val:.1f}" if t_val is not None else "0.0"
            a_type = "RAIN_SURGE_PREDICTION" if payload.is_raining else "CAPACITY_THRESHOLD"
            sev = "CRITICAL" if (payload.passenger_count >= 7 or (t_val is not None and t_val <= 2.5)) else "WARNING"
            msg = (
                f"Predicted overcrowding in {t_str} mins due to rain surge ({prediction['weather_multiplier']:.2f}x) — recommend dispatching extra shuttle or using Stop B."
                if payload.is_raining
                else f"High shelter demand ({payload.passenger_count}/{prediction['max_capacity']} waiting, full capacity in ~{t_str} mins) — recommend extra shuttle dispatch."
            )
            active_alert = {
                "id": _next_id(),
                "created_at": now_iso,
                "alert_type": a_type,
                "severity": sev,
                "message": msg,
                "active": True,
            }
            LOCAL_ALERTS.append(active_alert)

    return {
        "ok": True,
        "telemetry": saved_row,
        "prediction": prediction,
        "triggered_alert": active_alert,
    }


@app.post("/api/bus-arrival")
async def log_bus_arrival(
    payload: BusArrivalIn,
    x_api_key: Optional[str] = Header(default=None, alias="X-API-Key"),
) -> Dict[str, Any]:
    verify_api_key(x_api_key)
    now_iso = datetime.now(timezone.utc).isoformat()
    row = {
        "arrived_at": now_iso,
        "stop_id": payload.stop_id,
        "waiting_before_boarding": payload.waiting_before_boarding,
        "distance_cm": round(payload.distance_cm, 1),
    }

    sb_url, sb_key = get_supabase_config()
    if sb_url:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.post(
                f"{sb_url}/rest/v1/bus_arrivals",
                headers=_sb_headers(sb_key),
                json=row,
            )
            resp.raise_for_status()
            rows = resp.json()
            saved = rows[0] if rows else {**row, "id": _next_id()}
    else:
        saved = {**row, "id": _next_id()}
        LOCAL_BUS_ARRIVALS.append(saved)

    return {"ok": True, "bus_arrival": saved}


@app.get("/api/live")
async def get_live_snapshot() -> Dict[str, Any]:
    sb_url, sb_key = get_supabase_config()

    if sb_url:
        async with httpx.AsyncClient(timeout=10.0) as client:
            headers = _sb_headers(sb_key)
            live_resp, arr_resp, al_resp = await asyncio.gather(
                client.get(
                    f"{sb_url}/rest/v1/telemetry_logs",
                    params={"is_synthetic": "eq.false", "order": "created_at.desc", "limit": "30"},
                    headers=headers,
                ),
                client.get(
                    f"{sb_url}/rest/v1/bus_arrivals",
                    params={"order": "arrived_at.desc", "limit": "20"},
                    headers=headers,
                ),
                client.get(
                    f"{sb_url}/rest/v1/alerts",
                    params={"order": "created_at.desc", "limit": "10"},
                    headers=headers,
                ),
            )
            live_resp.raise_for_status()
            arr_resp.raise_for_status()
            al_resp.raise_for_status()

            recent_live = live_resp.json()
            arrivals = arr_resp.json()
            all_alerts = al_resp.json()

            if not recent_live:
                # Fall back to latest synthetic row if hardware hasn't pushed its first live packet yet
                syn_resp = await client.get(
                    f"{sb_url}/rest/v1/telemetry_logs",
                    params={"order": "created_at.desc", "limit": "1"},
                    headers=headers,
                )
                syn_resp.raise_for_status()
                syn_rows = syn_resp.json()
                latest = syn_rows[0] if syn_rows else {
                    "created_at": datetime.now(timezone.utc).isoformat(),
                    "stop_id": "USM_DK_STOP_1",
                    "passenger_count": 0,
                    "crowd_level": "LOW",
                    "temperature_c": 26.0,
                    "humidity_pct": 65.0,
                    "rain_adc": 4095,
                    "is_raining": False,
                    "is_synthetic": False,
                }
            else:
                latest = recent_live[0]
    else:
        recent_live = list(reversed(LOCAL_LIVE_LOGS[-30:]))
        latest = recent_live[0] if recent_live else LOCAL_SYNTHETIC_LOGS[-1]
        arrivals = list(reversed(LOCAL_BUS_ARRIVALS[-20:]))
        all_alerts = list(reversed(LOCAL_ALERTS[-10:]))

    active_alerts = [a for a in all_alerts if a.get("active")]
    prediction = evaluate_prediction(latest, recent_live)

    # Auto-sync alerts table in Supabase when ESP32-S3 streams directly to Supabase REST API
    if sb_url and not latest.get("is_synthetic", False):
        latest_pax = int(latest.get("passenger_count", 0))
        latest_rain = bool(latest.get("is_raining", False))
        async with httpx.AsyncClient(timeout=8.0) as client:
            if not prediction["should_trigger_alert"] and active_alerts:
                await client.patch(
                    f"{sb_url}/rest/v1/alerts",
                    params={"active": "eq.true"},
                    headers=_sb_headers(sb_key, prefer="return=minimal"),
                    json={"active": False},
                )
                active_alerts = []
            elif prediction["should_trigger_alert"]:
                desired_type = "RAIN_SURGE_PREDICTION" if latest_rain else "CAPACITY_THRESHOLD"
                t_val = prediction["estimated_minutes_to_capacity"]
                t_str = f"{t_val:.1f}" if t_val is not None else "0.0"
                sev = "CRITICAL" if (latest_pax >= 7 or (t_val is not None and t_val <= 2.5)) else "WARNING"
                fresh_msg = (
                    f"Rain surge active — stop expected to reach capacity in ~{t_str} mins ({latest_pax} of {prediction['max_capacity']} waiting). Consider an extra shuttle or Stop B."
                    if latest_rain
                    else f"High demand at stop ({latest_pax} of {prediction['max_capacity']} waiting, full in ~{t_str} mins). Extra shuttle recommended."
                )
                if not active_alerts or active_alerts[0].get("alert_type") != desired_type:
                    if active_alerts:
                        await client.patch(
                            f"{sb_url}/rest/v1/alerts",
                            params={"active": "eq.true"},
                            headers=_sb_headers(sb_key, prefer="return=minimal"),
                            json={"active": False},
                        )
                    al_ins = await client.post(
                        f"{sb_url}/rest/v1/alerts",
                        headers=_sb_headers(sb_key),
                        json={"alert_type": desired_type, "severity": sev, "message": fresh_msg, "active": True},
                    )
                    if al_ins.status_code < 300 and al_ins.json():
                        new_al = al_ins.json()[0]
                        active_alerts = [new_al]
                        all_alerts = [new_al] + all_alerts
                else:
                    # Keep the live alert message synced with the exact current passenger count (fixes stale "5/10" bug!)
                    active_alerts[0] = {**active_alerts[0], "severity": sev, "message": fresh_msg}

    # Distinguish actual arrivals (distance_cm < 15.0) from explicit departure events (distance_cm >= 15.0)
    latest_bus_event = arrivals[0] if arrivals else None
    actual_arrivals = [b for b in arrivals if float(b.get("distance_cm", 0.0)) < 15.0]
    last_bus_arrived_at = actual_arrivals[0]["arrived_at"] if actual_arrivals else None

    shuttle_at_bay = False
    if latest_bus_event and float(latest_bus_event.get("distance_cm", 999.0)) < 15.0:
        try:
            arr_dt = datetime.fromisoformat(str(latest_bus_event["arrived_at"]).replace("Z", "+00:00"))
            shuttle_at_bay = (datetime.now(timezone.utc) - arr_dt).total_seconds() <= 180.0
        except Exception:
            pass

    return {
        "latest_telemetry": latest,
        "crowd_level": latest.get("crowd_level", "LOW"),
        "shuttle_at_bay": shuttle_at_bay,
        "last_bus_arrived_at": last_bus_arrived_at,
        "prediction": prediction,
        "active_alerts": active_alerts,
        "recent_alerts": all_alerts[:10],
        "recent_bus_arrivals": actual_arrivals[:10],
        "recent_telemetry_stream": list(reversed(recent_live[:25])),
    }


@app.get("/api/analytics/hourly")
async def get_hourly_analytics() -> Dict[str, Any]:
    sb_url, sb_key = get_supabase_config()
    if sb_url:
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.get(
                f"{sb_url}/rest/v1/telemetry_logs",
                params={"is_synthetic": "eq.true", "select": "created_at,passenger_count,is_raining,is_synthetic", "order": "created_at.desc", "limit": "1000"},
                headers=_sb_headers(sb_key),
            )
            resp.raise_for_status()
            rows = resp.json()
            if not rows:
                rows = LOCAL_SYNTHETIC_LOGS
    else:
        rows = LOCAL_SYNTHETIC_LOGS  # Live test rows would hide the daily pattern

    hourly_buckets: Dict[int, List[int]] = {h: [] for h in range(24)}
    dry_by_hour: Dict[int, List[int]] = {h: [] for h in range(24)}
    rain_by_hour: Dict[int, List[int]] = {h: [] for h in range(24)}

    for r in rows:
        try:
            dt_myt = datetime.fromisoformat(str(r["created_at"]).replace("Z", "+00:00")).astimezone(MYT)
            h = dt_myt.hour
            pax = int(r["passenger_count"])
            hourly_buckets[h].append(pax)
            if r.get("is_raining"):
                rain_by_hour[h].append(pax)
            else:
                dry_by_hour[h].append(pax)
        except Exception:
            continue

    hourly_averages = []
    for h in range(24):
        vals = hourly_buckets[h]
        avg_pax = round(sum(vals) / len(vals), 2) if vals else 0.0
        dry_vals = dry_by_hour[h]
        rain_vals = rain_by_hour[h]
        avg_dry = round(sum(dry_vals) / len(dry_vals), 2) if dry_vals else avg_pax
        avg_rain = round(sum(rain_vals) / len(rain_vals), 2) if rain_vals else round(min(10.0, avg_dry * 1.4), 2)
        label = f"{h:02d}:00"
        hourly_averages.append({
            "hour": h,
            "label": label,
            "avg_passengers": avg_pax,
            "avg_dry_passengers": avg_dry,
            "avg_rainy_passengers": avg_rain,
            "sample_count": len(vals),
        })

    # Top 3 campus peak hours
    top3 = sorted(hourly_averages, key=lambda x: x["avg_passengers"], reverse=True)[:3]
    peak_hour_numbers = sorted([x["hour"] for x in top3])
    for item in hourly_averages:
        item["is_peak_hour"] = item["hour"] in peak_hour_numbers

    # Peak window Dry vs Rainy comparison (for Chart 3 Grouped Bar Chart)
    windows = [
        ("Morning Rush (7–9 AM)", [7, 8, 9]),
        ("Mid-Morning (10–11 AM)", [10, 11]),
        ("Lunch Changeover (12–2 PM)", [12, 13, 14]),
        ("Evening Rush (4–6 PM)", [16, 17, 18]),
    ]
    weather_comparison = []
    for w_name, hrs in windows:
        d_samples = [p for hr in hrs for p in dry_by_hour[hr]]
        r_samples = [p for hr in hrs for p in rain_by_hour[hr]]
        d_avg = round(sum(d_samples) / len(d_samples), 2) if d_samples else 0.0
        r_avg = round(sum(r_samples) / len(r_samples), 2) if r_samples else round(min(10.0, d_avg * 1.4), 2)
        weather_comparison.append({
            "window": w_name,
            "dry_avg": d_avg,
            "rainy_avg": r_avg,
        })

    return {
        "baseline_label": "Baseline: 14-Day Simulated USM Campus Profile",
        "total_records_analyzed": len(rows),
        "top_3_peak_hours": top3,
        "hourly_profile": hourly_averages,
        "weather_impact_comparison": weather_comparison,
    }
