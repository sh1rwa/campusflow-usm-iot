# CampusFlow — Weather-Aware Campus Shuttle Bus Stop Crowd Monitoring & Demand Prediction System

**Course:** CPC357 — IoT Architecture & Smart Applications (School of Computer Sciences, Universiti Sains Malaysia)  
**UN SDG Alignment:** **SDG 11 — Sustainable Cities and Communities (Target 11.2: Safe, Affordable, Accessible, and Sustainable Public Transport)**  
**YouTube Demonstration Video:** *(add the link here)*  
**Live Web Dashboard (Vercel Cloud):** https://campusflow-usm-iot.vercel.app/  
**Live Analytics API & Swagger Docs (Render Cloud):** https://campusflow-api-k8hk.onrender.com/docs

---

## 1. Project Overview & Key Innovations

Campus shuttle stops experience sharp, unpredictable overcrowding during university lecture changeovers (`08:00`, `12:00`, `17:00`) and sudden Penang tropical rainstorms, while static bus timetables provide zero visibility into live shelter demand.

**CampusFlow** goes beyond passive people-counting by uniting a **4-modality edge IoT prototype**, **dual-core ESP32-S3 FreeRTOS resilience**, **privacy-preserving non-imaging sensing**, **end-to-end TLS security**, and a **weather-adjusted predictive analytics engine**:

* **Proactive Weather-Adjusted Demand Forecasting ($T_{\text{cap}}$):** Combines rolling 3-minute passenger arrival rates ($R_{\text{base}}$) with tropical weather surge multipliers (`1.00x` Normal Dry, `1.15x` High Heat $\ge 33\,^\circ\text{C}$, `1.40x` Light Rain, `1.50x` Heavy Rain) to predict *minutes until shelter overflow* and trigger proactive shuttle dispatch alerts.
* **Entrance Gate and On-Site Outputs:** Three crowd LEDs, an `SG90` entrance gate and a chime run on **ESP32-S3 Core 1**. The gate closes at **10 people** and opens again at **9**. The exit is never blocked. All of this keeps working if the Wi-Fi drops.
* **Boarded, Left Behind, Gave Up:** An exit while a bus is in the bay counts as boarded. An exit without a bus counts as gave up waiting. When the bus leaves with 4 or more people still waiting, the dashboard advises sending another bus.
* **Bus Service Report:** The Insights page shows boarded per bus, left behind, gave up waiting and minutes between buses for the last hour.
* **Offline Warning:** The board sends a heartbeat every 9 seconds. The dashboard says "Offline" after 30 seconds without data.
* **Cloud Sync & Real-Time Dashboard:** **Core 0** streams TLS-encrypted JSON telemetry to **Supabase Cloud (AWS Singapore PostgreSQL + Realtime WebSockets)**, evaluated by **FastAPI (Render Cloud)** and visualized in **React + Chart.js (Vercel Cloud)**.
* **Transparent Historical Baseline (`is_synthetic`):** Separates the seeded 14-day USM lecture-changeover baseline (`is_synthetic = true`, 336 hourly records) from live physical sensor streams (`is_synthetic = false`).

---

## 2. Four-Layer IoT System Architecture

![CampusFlow 4-Layer Architecture](docs/architecture_diagram.png)

![What happens after one person is detected](docs/sequence_diagram.png)

---

## 3. Privacy-by-Design & End-to-End IoT Security

How CampusFlow handles privacy and security:

* **Privacy-by-Design (Zero Cameras, Zero PII):** Uses reflective IR sensors and ultrasonic distance pings instead of surveillance cameras or Wi-Fi MAC-address tracking. No names, faces or phone identifiers are collected or stored, only counts, distances and weather.
* **Confidentiality (Pinned TLS + Secret Isolation):** All hardware-to-cloud traffic uses **HTTPS TLS 1.2/1.3** with a **pinned Google Trust Services `GTS Root R4` X.509 CA certificate** (with NTP clock sync) to prevent Man-in-the-Middle (MITM) attacks. Wi-Fi passwords and Supabase settings are kept out of the repository via `.gitignore` (`config.h`, `.env`) with sanitized `.example` templates committed.
* **Access Control & Integrity:**
  * FastAPI write endpoints (`POST /api/telemetry`, `POST /api/bus-arrival`) require a valid **`X-API-Key`** header (returning **`HTTP 401 Unauthorized`** otherwise) and enforce strict Pydantic range validation.
  * Supabase PostgreSQL enforces **Row-Level Security (RLS)** on all 3 tables with append-only `SELECT` + `INSERT` policies on `telemetry_logs` and `bus_arrivals` (blocking `UPDATE`/`DELETE` via the public key).
* **Known weaknesses:** The default `IOT_API_KEY` in this repository is public, so set your own before real use. The public database key can add rows, and the `alerts` table can also be edited with it. The Open-Meteo weather request uses plain HTTP.
* **Availability:** Dual-core FreeRTOS task isolation guarantees local edge indicators operate uninterrupted during network outages, with automatic Wi-Fi reconnection on Core 0.

---

## 4. Hardware Components, Verified Pinout & Schematic

![CampusFlow Verified Circuit Schematic](docs/wiring_diagram.png)

| Component | Model / Spec | Maker Feather AIoT S3 Pin | Power Rail | Role |
| :--- | :--- | :--- | :--- | :--- |
| **Microcontroller** | Cytron Maker Feather AIoT S3 (ESP32-S3) | Dual-Core MCU | USB-C 5V | Edge sensing, actuation & TLS Wi-Fi sync |
| **Entrance Counter** | Reflective IR Module (`HW-201`) | `GPIO 4` (`A4`) | `3V3` + `GND` | Active-LOW passenger entry (`+1`, 260 ms cooldown) |
| **Exit / Boarding Counter** | Reflective IR Module (`HW-201`) | `GPIO 5` (`A3`) | `3V3` + `GND` | Active-LOW passenger exit (`-1`, never below 0) |
| **Bus Bay Radar** | Ultrasonic Sensor (`HC-SR04`) | `GPIO 6` (`A2` TRIG) / `GPIO 7` (`A5` ECHO) | `3V3` + `GND` | Median-of-3 distance (`1–5 cm` arrival, `> 15 cm` departure, two readings in a row) |
| **Temp & Humidity** | `DHT11` 3-Pin Module | `GPIO 8` (`MO`) | `3V3` + `GND` | Ambient shelter temp/humidity (precision $\mu\text{s}$ driver) |
| **Rain Sensor** | `MH-RD` Pad + `LM393` Comparator | `GPIO 17` (`SCK`, `AO` pin) | `3V3` + `GND` | 12-bit analog rain intensity (`< 2600` = Rain, `< 1500` = Heavy) |
| **Crowding LEDs** | Green, Yellow, Red LEDs + 2× `220 Ω` | `GPIO 15` (`TX`), `GPIO 16` (`RX`), `GPIO 21` (`21`) | Common `GND` | `0–3` Green, `4–6` Yellow, `7+` Red (mutually exclusive shared-cathode `220 Ω`) |
| **Entrance Gate** | `SG90` Micro Servo | `GPIO 18` (`MI`) | **`USB` (5V)** + `GND` | Closes at 10 people after 1 s, opens at 9 after 0.5 s |
| **Audio Chime** | Onboard Piezo Buzzer | `GPIO 12` (Built-in) | Onboard | 2-tone arrival chime (mute switch ON) |
| **Demo Reset Button** | Onboard User Button | `GPIO 3` (`#3`, Built-in) | Onboard | Zeroes waiting count & clears alerts |

---

## 5. Database Schema & Predictive Math

![CampusFlow Database ER Schema](docs/database_diagram.png)

### Gate and boarding rules

![Gate and boarding rules](docs/gate_and_boarding_rules.png)

### Weather-Adjusted Time-to-Capacity Formula
* **Max Prototype Capacity:** $C_{\max} = 10$ *(configurable to 40 for full-scale USM stop)*
* **Base Arrival Rate ($R_{\text{base}}$):** Rolling 3-minute net passenger entries per minute (falling back to the USM hourly historical baseline when idle)
* **Weather Surge Multiplier ($M_{\text{weather}}$):** `1.00` (Dry, $< 33\,^\circ\text{C}$), `1.15` (High Heat $\ge 33\,^\circ\text{C}$), `1.40` (Light Rain), `1.50` (Heavy Rain)
* **Effective Arrival Rate:** $R_{\text{eff}} = R_{\text{base}} \times M_{\text{weather}}$
* **Estimated Minutes to Capacity:** $T_{\text{cap}} = \frac{C_{\max} - \text{Current Count}}{R_{\text{eff}}}$
* **Predictive Alert Trigger:** Fires when $T_{\text{cap}} \le 5.0\text{ mins}$ **OR** $(\text{is\_raining} = \text{true} \land \text{count} \ge 4)$

---

## 6. Repository Structure

```text
campusflow-usm-iot/
├── firmware/
│   ├── campusflow_firmware/          # Production dual-core Wi-Fi + pinned TLS firmware
│   │   ├── campusflow_firmware.ino
│   │   └── config.example.h          # Copy to config.h (git-ignored)
│   └── hardware_tests/               # Stage 1 & Stage 2 unit test sketches (01–05)
├── backend/
│   ├── main.py                       # FastAPI prediction & analytics REST API
│   ├── seed_history.py               # 14-day USM synthetic baseline generator (336 rows)
│   ├── supabase_schema.sql           # PostgreSQL tables, RLS policies & Realtime setup
│   ├── test_backend.py               # Automated endpoint, math & HTTP 401 security tests
│   ├── requirements.txt
│   └── .env.example                  # Copy to .env (git-ignored)
├── frontend/
│   ├── src/                          # React + Tailwind + Chart.js Command Center
│   ├── package.json
│   ├── vercel.json
│   └── .env.example                  # Copy to .env (git-ignored)
├── docs/
│   ├── architecture_diagram.png      # Four-layer architecture
│   ├── sequence_diagram.png          # One person from sensor to dashboard
│   ├── gate_and_boarding_rules.png   # Gate and boarding logic
│   ├── wiring_diagram.png            # Wiring schematic
│   └── database_diagram.png          # Database tables
├── render.yaml                       # One-click Render Cloud FastAPI blueprint
└── .gitignore                        # Blocks .env, config.h, .venv, node_modules
```

---

## 7. Setup, Dependencies & Installation Instructions

### A. Software & Hardware Dependencies
* **Firmware:** Arduino IDE v2.x, `esp32` board package (by Espressif Systems), `ESP32Servo`, `ArduinoJson`, built-in `WiFi` + `WiFiClientSecure` + `HTTPClient`.
* **Backend:** Python 3.10+, `fastapi`, `uvicorn`, `httpx`, `python-dotenv`, `pydantic` (see `backend/requirements.txt`).
* **Frontend:** Node.js 18+, `react`, `vite`, `tailwindcss`, `chart.js`, `react-chartjs-2`, `@supabase/supabase-js`, `lucide-react` (see `frontend/package.json`).

### B. Step-by-Step Setup
1. **Database (Supabase Cloud):**
   * Create a free Supabase project, open **SQL Editor**, and run `backend/supabase_schema.sql`.
2. **Backend (FastAPI + 14-Day USM Seed):**
   ```bash
   cd backend
   cp .env.example .env          # Add SUPABASE_URL and SUPABASE_KEY
   python -m venv .venv
   # Windows: .venv\Scripts\activate  |  macOS/Linux: source .venv/bin/activate
   pip install -r requirements.txt
   python seed_history.py        # Seeds 336 hourly is_synthetic=true records
   python test_backend.py        # Verifies endpoints, HTTP 401 guard, and rain math
   uvicorn main:app --host 0.0.0.0 --port 8000
   ```
3. **Frontend (React + Chart.js Dashboard):**
   ```bash
   cd frontend
   cp .env.example .env          # Add VITE_API_BASE_URL, VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY
   npm install
   node src/boarding.test.mjs    # Checks the boarding, report, gate and offline rules
   npm run dev                   # Runs at http://localhost:5173
   ```
4. **Hardware Firmware (Cytron Maker Feather AIoT S3):**
   * Copy `firmware/campusflow_firmware/config.example.h` to `config.h` and enter your `2.4 GHz` Wi-Fi SSID/password and Supabase URL/anon key.
   * In Arduino IDE, select **Cytron Maker Feather AIoT S3** (`USB CDC On Boot: Enabled`) and upload `campusflow_firmware.ino`.
