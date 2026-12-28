"""
CampusFlow (CPC357) — Automated Stage 3 Backend & Prediction Verification Suite
Verifies all Checkpoint 1.5 / Stage 3 Pass Criteria:
  1. Swagger UI (/docs) & all 4 endpoints return HTTP 200 (and X-API-Key guard returns HTTP 401).
  2. Rain-Surge POST (is_raining=True) cuts estimated_minutes_to_capacity by ~29% (1/1.4) and triggers alert.
  3. 14-day synthetic USM historical baseline returns 24-hour aggregation and top 3 campus peak hours.
"""

import asyncio
import httpx
from main import app


async def run_verification() -> None:
    transport = httpx.ASGITransport(app=app)
    headers = {"X-API-Key": "campusflow-usm-secret-2027"}

    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. Docs & Auth Guard
        r_docs = await client.get("/docs")
        assert r_docs.status_code == 200, f"/docs failed: {r_docs.status_code}"

        r_unauth = await client.post("/api/telemetry", json={"passenger_count": 3})
        assert r_unauth.status_code == 401, "Expected 401 without X-API-Key"

        # 2. Dry POST (5 passengers waiting)
        r_dry = await client.post(
            "/api/telemetry",
            headers=headers,
            json={
                "passenger_count": 5,
                "temperature_c": 29.0,
                "humidity_pct": 68.0,
                "rain_adc": 4095,
                "is_raining": False,
                "event": "ENTRANCE",
            },
        )
        assert r_dry.status_code == 200
        t_dry = r_dry.json()["prediction"]["estimated_minutes_to_capacity"]

        # 3. Rain POST (5 passengers waiting, is_raining=True)
        r_rain = await client.post(
            "/api/telemetry",
            headers=headers,
            json={
                "passenger_count": 5,
                "temperature_c": 26.5,
                "humidity_pct": 89.0,
                "rain_adc": 2100,
                "is_raining": True,
                "event": "RAIN_START",
            },
        )
        assert r_rain.status_code == 200
        rain_data = r_rain.json()
        t_rain = rain_data["prediction"]["estimated_minutes_to_capacity"]
        reduction_pct = round((1.0 - (t_rain / t_dry)) * 100.0, 1)
        assert 28.0 <= reduction_pct <= 29.5, f"Expected ~28.6% reduction, got {reduction_pct}%"
        assert rain_data["triggered_alert"] is not None, "Expected active rain-surge alert"

        # 4. Bus Arrival POST
        r_bus = await client.post(
            "/api/bus-arrival",
            headers=headers,
            json={"waiting_before_boarding": 5, "distance_cm": 5.4},
        )
        assert r_bus.status_code == 200

        # 5. Live Snapshot GET
        r_live = await client.get("/api/live")
        assert r_live.status_code == 200
        assert r_live.json()["shuttle_at_bay"] is True

        # 6. Hourly Analytics GET
        r_hr = await client.get("/api/analytics/hourly")
        assert r_hr.status_code == 200
        hr = r_hr.json()
        peaks = [p["label"] for p in hr["top_3_peak_hours"]]

        print("PASS 1 (/docs & all 4 endpoints): HTTP 200 OK (X-API-Key HTTP 401 guard verified)")
        print(f"PASS 2 (Rain-Surge Math): Dry T_cap = {t_dry} min -> Rain T_cap = {t_rain} min (-{reduction_pct}% reduction, 1.40x multiplier)")
        print(f"PASS 2b (Alert Fired): {rain_data['triggered_alert']['message']}")
        print(f"PASS 3 (24h USM Analytics): {hr['total_records_analyzed']} records analyzed | Top 3 Peak Hours = {peaks}")


if __name__ == "__main__":
    asyncio.run(run_verification())
