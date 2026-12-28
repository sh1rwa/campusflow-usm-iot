"""
CampusFlow (CPC357) — 14-Day Realistic USM Campus Historical Baseline Generator
Generates 14 days of synthetic hourly records (is_synthetic = true) reflecting
real Universiti Sains Malaysia (USM) Penang lecture-changeover peaks:
  - Morning peak:     08:00 AM & 10:00 AM
  - Midday peak:      12:00 PM – 01:00 PM
  - Evening peak:     05:00 PM (17:00)
  - Tropical afternoon rainstorms (14:00 – 17:00) amplifying waiting crowds ~1.4x
"""

import os
import random
from datetime import datetime, timedelta, timezone
from typing import List, Dict, Any

import httpx
from dotenv import load_dotenv

MYT = timezone(timedelta(hours=8))  # Malaysia Time (UTC+8)

# Base average passenger count (scaled to prototype capacity = 10) by hour (0..23 MYT)
USM_HOURLY_BASE_DEMAND = {
    0: 0.2, 1: 0.1, 2: 0.0, 3: 0.0, 4: 0.0, 5: 0.2,
    6: 1.0, 7: 3.6,
    8: 7.4,   # Top Peak 1: 8 AM lecture arrival rush
    9: 3.8,
    10: 6.2,  # 10 AM tutorial/lecture changeover
    11: 3.9,
    12: 7.1,  # Top Peak 2: 12 PM lunch + midday lecture changeover
    13: 5.8,
    14: 4.1,
    15: 3.9,
    16: 4.6,
    17: 7.8,  # Top Peak 3: 5 PM end-of-classes rush
    18: 4.5,
    19: 2.6, 20: 1.9, 21: 1.5, 22: 1.1, 23: 0.5,
}


def crowd_level_for(count: int) -> str:
    if count <= 3:
        return "LOW"
    if count <= 6:
        return "MEDIUM"
    return "HIGH"


def generate_synthetic_records(days: int = 14, stop_id: str = "USM_DK_STOP_1", seed: int = 357) -> List[Dict[str, Any]]:
    rng = random.Random(seed)
    now_myt = datetime.now(MYT).replace(minute=0, second=0, microsecond=0)
    start_myt = now_myt - timedelta(days=days)

    records: List[Dict[str, Any]] = []
    total_hours = days * 24

    for step in range(total_hours):
        ts_myt = start_myt + timedelta(hours=step)
        hour = ts_myt.hour
        is_weekend = ts_myt.weekday() >= 5  # Saturday=5, Sunday=6

        # Penang tropical weather profile
        # Afternoon/early-evening rainstorms most likely between 2 PM and 6 PM
        if 14 <= hour <= 18:
            rain_prob = 0.34
        elif 7 <= hour <= 9:
            rain_prob = 0.14
        else:
            rain_prob = 0.07

        is_raining = rng.random() < rain_prob
        if is_raining:
            heavy = rng.random() < 0.35
            rain_adc = rng.randint(950, 1450) if heavy else rng.randint(1600, 2350)
            temp_c = round(rng.uniform(24.8, 27.4), 1)
            humidity = round(rng.uniform(84.0, 95.0), 1)
        else:
            rain_adc = rng.randint(3720, 4095)
            # Midday Penang heat curve
            if 12 <= hour <= 16:
                temp_c = round(rng.uniform(31.2, 34.2), 1)
                humidity = round(rng.uniform(62.0, 74.0), 1)
            elif 8 <= hour <= 18:
                temp_c = round(rng.uniform(28.0, 31.5), 1)
                humidity = round(rng.uniform(68.0, 80.0), 1)
            else:
                temp_c = round(rng.uniform(25.5, 28.0), 1)
                humidity = round(rng.uniform(76.0, 88.0), 1)

        base = USM_HOURLY_BASE_DEMAND[hour]
        if is_weekend:
            base *= 0.42  # Lower weekend shuttle demand on campus

        # Weather surge amplification (~1.4x during rain, ~1.15x during high heat >= 33C)
        if is_raining:
            base *= 1.42
        elif temp_c >= 33.0:
            base *= 1.15

        noisy_count = round(base + rng.gauss(0, 0.85))
        pax_count = max(0, min(10, int(noisy_count)))

        records.append({
            "created_at": ts_myt.astimezone(timezone.utc).isoformat(),
            "stop_id": stop_id,
            "passenger_count": pax_count,
            "crowd_level": crowd_level_for(pax_count),
            "temperature_c": temp_c,
            "humidity_pct": humidity,
            "rain_adc": rain_adc,
            "is_raining": is_raining,
            "is_synthetic": True,
        })

    return records


def seed_to_supabase() -> None:
    load_dotenv()
    supabase_url = os.getenv("SUPABASE_URL", "").strip().rstrip("/")
    supabase_key = os.getenv("SUPABASE_KEY", "").strip()
    stop_id = os.getenv("STOP_ID", "USM_DK_STOP_1")

    records = generate_synthetic_records(days=14, stop_id=stop_id)
    print(f"Generated {len(records)} synthetic hourly USM records (14 days x 24h).")

    if not supabase_url or not supabase_key or "your-project-id" in supabase_url:
        print("NOTE: SUPABASE_URL / SUPABASE_KEY not set in .env yet.")
        print("FastAPI backend will serve these 336 synthetic records automatically in local mode until Supabase is linked!")
        return

    headers = {
        "apikey": supabase_key,
        "Authorization": f"Bearer {supabase_key}",
        "Content-Type": "application/json",
        "Prefer": "return=minimal",
    }

    with httpx.Client(timeout=25.0) as client:
        # Check if synthetic baseline rows already exist so re-running never duplicates
        chk = client.get(
            f"{supabase_url}/rest/v1/telemetry_logs",
            params={"is_synthetic": "eq.true", "select": "id", "limit": "5"},
            headers={"apikey": supabase_key, "Authorization": f"Bearer {supabase_key}"},
        )
        chk.raise_for_status()
        if len(chk.json()) > 0:
            print("Supabase already contains synthetic baseline rows—skipping duplicate insert.")
            return

        # Batch insert in chunks of 100 rows
        for idx in range(0, len(records), 100):
            batch = records[idx : idx + 100]
            resp = client.post(
                f"{supabase_url}/rest/v1/telemetry_logs",
                headers=headers,
                json=batch,
            )
            resp.raise_for_status()
            print(f"Inserted batch {idx + 1}..{idx + len(batch)} into Supabase telemetry_logs.")

    print("SUCCESS: 14-day USM synthetic historical baseline seeded cleanly to Supabase!")


if __name__ == "__main__":
    seed_to_supabase()
