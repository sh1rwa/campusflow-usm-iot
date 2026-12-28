# CampusFlow — Report & YouTube Video Script Notes (85–95%+ Differentiators, Security & Privacy)

Use this note when drafting your **CPC357 Technical Report** and recording your **4–6 Minute YouTube Demo Video** so none of the high-scoring points are missed.

---

## Part 1: The 5 Core Differentiators (What Sets CampusFlow Above Standard IoT Projects)

Include these points in **Report Section 1 (Executive Summary)**, **Section 6 (SDG 11 Impact & Innovation)**, and your **Video Intro / Closing**:

1. **Proactive Weather-Adjusted Prediction (Not Passive Counting):**
   * Goes beyond showing *"how many people are waiting right now"* by computing **Estimated Time-to-Capacity (T_cap)** from rolling arrival rates (R_base) multiplied by Penang tropical weather surge factors (`1.00x` Normal Dry, `1.15x` Extreme Heat >= 33 °C, `1.40x` Light Rain, `1.50x` Heavy Rain).
   * Fires proactive dispatch alerts *before* the bus stop overflows.
2. **True Multi-Sensor Fusion + Closed-Loop Edge Actuation:**
   * Integrates **4 sensing modalities** (2x debounced directional IR lanes, median-filtered ultrasonic bus radar with `< 8 cm` / `> 15 cm` hysteresis, custom microsecond `DHT11` temp/humidity driver, and analog `MH-RD` rain intensity) with **3 physical actuators** (3x crowding LEDs, smooth anti-brownout `SG90` arrival flag, and onboard piezo chime).
3. **Dual-Stakeholder Smart City Impact (UN SDG 11, Target 11.2):**
   * **Commuters / Students:** Immediate accessible visual/audio cues right at the shelter (no phone needed) + live web crowd & weather checks before walking out in a storm.
   * **USM Fleet Planners:** Live overcrowding alerts + 24-hour USM peak-hour (`08:00`, `12:00`, `17:00`) and Dry-vs.-Rainy historical charts to optimize shuttle scheduling.
4. **Dual-Core FreeRTOS Edge + Cloud Architecture:**
   * **Core 1** handles deterministic real-time sensing and physical shelter indicators; **Core 0** handles asynchronous Wi-Fi auto-reconnect and TLS cloud telemetry—so local shelter displays never lag or freeze even if Wi-Fi drops.
5. **Engineering Transparency & Real-World Upgrade Path:**
   * Explicitly tags the 14-day USM simulated baseline with `is_synthetic = true` vs. real physical hardware telemetry (`is_synthetic = false`).
   * Documents the full-campus production upgrade path (overhead Time-of-Flight/thermal counters, waterproof `JSN-SR04T` ultrasonic or GPS/RFID bus transponders, IP65 enclosure, solar + LiPo power).

---

## Part 2: Security & Privacy Showcase (Extra Rubric Marks — Report Section 2.3/2.4 + Video!)

Frame your security and privacy architecture around **Privacy-by-Design** and the **CIA Triad (Confidentiality, Integrity, Availability)**—every single control below is **genuinely implemented** in your project:

### A. Privacy-by-Design (PDPA Malaysia 2010 Aligned)
* **Zero Cameras, Zero Biometrics, Zero PII:** Unlike camera/computer-vision or Wi-Fi MAC-address crowd trackers (which risk capturing student faces or personal phone identifiers), CampusFlow uses **non-imaging reflective IR beam-break sensors** and **ultrasonic distance pings**.
* **Anonymous Aggregate Data Only:** The database stores zero student IDs, zero names, zero IP addresses, and zero individual trajectories—only anonymous stop-level integer counts (`passenger_count`) and ambient weather readings (`stop_id = 'USM_DK_STOP_1'`).
* **Privacy-Preserving Upgrade Path:** Even when scaling to full campus stops, recommending **overhead Time-of-Flight (ToF) or low-resolution thermal array sensors** instead of RGB surveillance cameras keeps the system strictly privacy-preserving.

### B. Security Controls Mapped to the CIA Triad

| Security Pillar | Concrete Control Implemented in CampusFlow | How to Prove It in Report & Video |
| :--- | :--- | :--- |
| **Confidentiality (Encryption in Transit)** | All telemetry from the ESP32-S3 to Supabase Cloud travels over **TLS 1.2 / 1.3 encrypted HTTPS** (`WiFiClientSecure`), preventing eavesdropping or credential sniffing on campus/public Wi-Fi. | Show `https://...supabase.co` in your architecture diagram & mention TLS encryption in transit *(plus note Root CA certificate pinning as production hardening against MITM attacks)*. |
| **Confidentiality (Secret Management)** | Zero hardcoded Wi-Fi passwords, API keys, or Supabase secrets in GitHub—all credentials live in git-ignored files (`backend/.env`, `frontend/.env`, `firmware/.../config.h`) enforced by `.gitignore`, while only sanitized `.env.example` and `config.example.h` templates are committed. | Show a screenshot of `.gitignore` + `config.example.h` in your report and mention zero leaked secrets in your public GitHub repo. |
| **Access Control & Authentication** | **1. API Key Guard:** FastAPI write endpoints (`POST /api/telemetry`, `POST /api/bus-arrival`) strictly require a valid `X-API-Key` header, rejecting unauthorized devices with **`HTTP 401 Unauthorized`**.<br>**2. Supabase Row-Level Security (RLS) — Principle of Least Privilege:** RLS is enabled on all 3 tables; `telemetry_logs` and `bus_arrivals` permit only `SELECT` and `INSERT` (blocking `UPDATE` and `DELETE` via the public key for an **append-only, tamper-evident audit trail**). | **Live Video / Report Money Shot:** Show a quick screenshot or 5-second Swagger `/docs` demo where calling `POST /api/telemetry` *without* `X-API-Key` returns **`401 Unauthorized`**, and with the key returns **`200 OK`**! Mention RLS append-only policies on `telemetry_logs`. |
| **Integrity (Input Validation & Anti-Injection)** | **Pydantic strict schema validation** in FastAPI (`0 <= passenger_count <= 200`, `0 <= rain_adc <= 4095`, `distance_cm >= 0`) combined with PostgreSQL `CHECK (passenger_count >= 0)` constraints and parameterized REST queries prevent SQL injection and spoofed/corrupted sensor payloads. | Cite Pydantic models in `backend/main.py` and the `CHECK` constraint in `supabase_schema.sql`. |
| **Availability (Edge-Cloud Decoupling)** | Dual-core ESP32-S3 separation ensures Core 1's physical LEDs, arrival flag, and buzzer keep operating normally even during Wi-Fi dropouts or network denial-of-service, while Core 0 automatically reconnects once Wi-Fi returns. | Briefly mention during the architecture walkthrough that on-site commuter alerts still work offline if campus Wi-Fi drops. |

---

## Part 3: Where to Drop Security & Privacy Into Your 5-Minute YouTube Video Script

Add a dedicated **25–30 second Security & Privacy beat** right after your Architecture Walkthrough (or right before your Closing) so the lecturer **cannot miss it**:

> **Suggested 25-Second Narration Beat (Video ~4:15 – 4:45):**
> *"Finally, CampusFlow was built with **Privacy-by-Design and End-to-End IoT Security**. Because we use non-imaging infrared and ultrasonic sensors instead of cameras or phone tracking, **zero personally identifiable student data or faces are ever captured**—only anonymous queue counts. For security, every sensor packet travels over **TLS-encrypted HTTPS**, our FastAPI write endpoints reject unauthorized requests with **HTTP 401** unless a valid **`X-API-Key`** header is supplied, our Supabase PostgreSQL tables enforce **Row-Level Security** with append-only telemetry logs so historical data cannot be tampered with, and all Wi-Fi and API secrets are isolated via `.gitignore` so zero credentials appear in our public GitHub repository."*

*(Optional 5-second visual overlay while speaking that paragraph: flash a quick screenshot of **`HTTP 401 Unauthorized`** vs **`HTTP 200 OK`** in Swagger UI `/docs`, plus your Supabase RLS shield icon or `.gitignore`!)*
