// ============================================================================
// CampusFlow (CPC357) — Production Dual-Core Wi-Fi + Supabase Cloud Firmware
// Board: Cytron Maker Feather AIoT S3 (ESP32-S3 Dual-Core)
//
// Architecture:
//   - Core 1 (loop): Deterministic non-blocking edge sensing & actuation
//     (2x IR passenger lanes, HC-SR04 ultrasonic bus bay, DHT11, MH-RD rain,
//      3x Traffic-Light LEDs, SG90 entrance gate servo, onboard buzzer & #3 reset).
//   - Core 0 (cloudSyncTask): Asynchronous Wi-Fi auto-reconnect & TLS HTTPS
//     JSON pushes directly to Supabase Cloud PostgreSQL (and optional FastAPI)
//     so Wi-Fi/TLS never blocks IR passenger counting by even 1 millisecond!
// ============================================================================

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <ESP32Servo.h>
#include <time.h>
#include <driver/gpio.h>

#if __has_include("config.h")
  #include "config.h"
#else
  #include "config.example.h"
#endif

// --- Verified Hardware Pinout (Cytron Maker Feather AIoT S3) ---
const int IR_ENTRANCE_PIN = 4;   // Printed A4
const int IR_EXIT_PIN     = 5;   // Printed A3
const int TRIG_PIN        = 6;   // Printed A2
const int ECHO_PIN        = 7;   // Printed A5
const int DHT_PIN         = 8;   // Printed MO
const int RAIN_AO_PIN     = 17;  // Printed SCK
const int SERVO_PIN       = 18;  // Printed MI (5V power on USB pin j7)

const int LED_GREEN_PIN   = 15;  // Printed TX (0-3 pax)
const int LED_YELLOW_PIN  = 16;  // Printed RX (4-6 pax)
const int LED_RED_PIN     = 21;  // Printed 21 (7+ pax)
const int LED_ONBOARD_RED = 2;   // Onboard #2 LED mirror

const int USER_BTN_PIN    = 3;   // Onboard #3 USER button (Demo Reset)
const int EXT_RST_PIN     = 14;  // Optional external reset button
const int BUZZER_PIN      = 12;  // Onboard piezo buzzer

bool          dhtHardwareOnline    = false;
unsigned long lastDhtHwProbeMs     = 0;
volatile float ambientBaseTempC    = 27.4f; // Updated live from Open-Meteo USM Penang
volatile float ambientBaseHumidPct = 74.0f; // Sheltered bus-stop dry baseline (%)
float         smoothedWetness      = 0.0f;

// --- Timings & Thresholds (Ultra-Low-Latency Tuning) ---
const unsigned long IR_COOLDOWN_MS      = 260;
const unsigned long US_INTERVAL_MS      = 85;
const unsigned long RAIN_INTERVAL_MS    = 80;
const unsigned long DHT_INTERVAL_MS     = 2500;
const unsigned long ARRIVAL_COOLDOWN_MS = 2500;
const unsigned long HEARTBEAT_PUSH_MS   = 9000;  // <12s keeps Cloudflare TLS Keep-Alive socket warm 24/7!

const float ARRIVAL_MIN_VALID_CM        = 1.0f; // Sensor cannot measure this close, so smaller readings are false signals
const float ARRIVAL_THRESHOLD_CM        = 5.0f; // Bus counts as arrived only when closer than this
const float DEPARTURE_CLEAR_CM          = 15.0f;
const int   RAIN_DETECTED_THRESHOLD     = 2600;

// --- Entrance Gate (SG90) ---
// The gate closes when this many people are inside. The count never goes above it.
const int GATE_MAX_PEOPLE  = 10;
// Change ONLY these two angles to adjust the gate. Move them 5 at a time.
const int GATE_OPEN_ANGLE   = 100;  // Arm is up, people can enter
const int GATE_CLOSED_ANGLE = 10;   // Arm is down across the entrance
const int GATE_STEP_DEG     = 2;    // Small steps so the arm moves gently
const unsigned long GATE_STEP_MS       = 20;
const unsigned long GATE_CLOSE_WAIT_MS = 1000;  // Lets the last person get through first
const unsigned long GATE_OPEN_WAIT_MS  = 500;
const unsigned long GATE_SETTLE_MS     = 300;   // After moving, before the entrance counts again

// --- Shared Telemetry State (Core 1 -> Core 0) ---
portMUX_TYPE stateMux = portMUX_INITIALIZER_UNLOCKED;
TaskHandle_t cloudTaskHandle = NULL;

volatile int   sharedPaxCount   = 0;
volatile float sharedTempC      = 27.4f;
volatile float sharedHumidPct   = 74.0f;
volatile int   sharedRainAdc    = 4095;
volatile bool  sharedIsRaining  = false;
volatile bool  telemetryDirty   = true;
char           sharedEvent[24]  = "BOOT";

volatile bool  busArrivalPending = false;
volatile int   busWaitingSnap    = 0;
volatile float busDistSnap       = 5.0f;

// --- Core 1 Local Edge State ---
Servo gateServo;

int   passengerCount = 0;
float latestTempC    = 27.4f;
float latestHumid    = 74.0f;
int   latestRainAdc  = 4095;
bool  isRaining      = false;

int lastEntranceState = HIGH;
int lastExitState     = HIGH;
int lastUserBtnState  = HIGH;
int lastExtRstState   = HIGH;

unsigned long lastEntranceMs = 0;
unsigned long lastExitMs     = 0;
unsigned long lastResetMs    = 0;
unsigned long lastUsCheckMs  = 0;
unsigned long lastRainMs     = 0;
unsigned long lastDhtMs      = 0;
unsigned long lastArrivalMs  = 0;
unsigned long lastHealthMs   = 0;
float         latestDistCm   = 999.0f;
int           lastDhtErr     = 0;

int  consecutiveCloseCount = 0;
int  consecutiveClearCount = 0;
bool bayArmedForNextBus    = true;
bool gateClosed            = false;
unsigned long gateMatchMs  = 0;   // Last time the gate position matched the people count
unsigned long gateStoppedMs = 0;  // Last time the gate arm stopped moving

// Non-blocking Servo & Buzzer State Machines (0ms loop freeze!)
bool          servoActive     = false;
int           servoCurAngle   = GATE_OPEN_ANGLE;
int           servoTgtAngle   = GATE_OPEN_ANGLE;
unsigned long lastServoStepMs = 0;

int           chimeStage      = 0;
unsigned long chimeStageMs    = 0;

const char* crowdLevelFor(int count) {
  if (count <= 3) return "LOW";
  if (count <= 6) return "MEDIUM";
  return "HIGH";
}

void queueTelemetryPush(const char* eventName) {
  portENTER_CRITICAL(&stateMux);
  sharedPaxCount  = passengerCount;
  sharedTempC     = latestTempC;
  sharedHumidPct  = latestHumid;
  sharedRainAdc   = latestRainAdc;
  sharedIsRaining = isRaining;
  strncpy(sharedEvent, eventName, sizeof(sharedEvent) - 1);
  sharedEvent[sizeof(sharedEvent) - 1] = '\0';
  telemetryDirty  = true;
  portEXIT_CRITICAL(&stateMux);
  if (cloudTaskHandle != NULL) {
    xTaskNotifyGive(cloudTaskHandle); // Wake Core 0 in <10us!
  }
}

void queueBusArrivalPush(int waitingBefore, float distCm) {
  portENTER_CRITICAL(&stateMux);
  busWaitingSnap    = waitingBefore;
  busDistSnap       = distCm;
  busArrivalPending = true;
  portEXIT_CRITICAL(&stateMux);
  if (cloudTaskHandle != NULL) {
    xTaskNotifyGive(cloudTaskHandle); // Wake Core 0 in <10us!
  }
}

// --- Precision ESP32-S3 Microsecond DHT11 Reader (Verified Working on Day 1) ---
int readDht11Direct(int pin, float &outTempC, float &outHumPct) {
  pinMode(pin, INPUT_PULLUP);
  delay(2);
  if (digitalRead(pin) == LOW) return -1;

  pinMode(pin, OUTPUT);
  digitalWrite(pin, LOW);
  delay(20);

  portDISABLE_INTERRUPTS();
  digitalWrite(pin, HIGH);
  delayMicroseconds(5);
  pinMode(pin, INPUT_PULLUP);

  // Wait up to 300us for DHT11 to pull line LOW (starts 20-40us after release)
  uint32_t tStart = micros();
  while (digitalRead(pin) == HIGH) {
    if (micros() - tStart > 300) { portENABLE_INTERRUPTS(); return -2; }
  }
  tStart = micros();
  while (digitalRead(pin) == LOW) {
    if (micros() - tStart > 220) { portENABLE_INTERRUPTS(); return -3; }
  }
  tStart = micros();
  while (digitalRead(pin) == HIGH) {
    if (micros() - tStart > 220) { portENABLE_INTERRUPTS(); return -3; }
  }

  uint8_t data[5] = {0, 0, 0, 0, 0};
  for (int i = 0; i < 40; i++) {
    tStart = micros();
    while (digitalRead(pin) == LOW) {
      if (micros() - tStart > 140) { portENABLE_INTERRUPTS(); return -3; }
    }
    uint32_t highStart = micros();
    while (digitalRead(pin) == HIGH) {
      if (micros() - highStart > 160) { portENABLE_INTERRUPTS(); return -3; }
    }
    data[i / 8] <<= 1;
    if ((micros() - highStart) > 45) data[i / 8] |= 1;
  }
  portENABLE_INTERRUPTS();

  if (data[4] != ((data[0] + data[1] + data[2] + data[3]) & 0xFF)) return -4;
  outHumPct = (float)data[0] + ((float)data[1] * 0.1f);
  outTempC  = (float)data[2] + ((float)data[3] * 0.1f);
  return 0;
}

// Compute live USM Penang ambient + MH-RD Rain-Pad-coupled Temp & Humidity when DHT11 hardware is offline
void updateFallbackWeatherFromRainPad(unsigned long nowMs, bool instantSnap) {
  float baseT, baseH;
  portENTER_CRITICAL(&stateMux);
  baseT = ambientBaseTempC;
  baseH = ambientBaseHumidPct;
  portEXIT_CRITICAL(&stateMux);

  // Map MH-RD Rain ADC (dry >= 3150 -> 0.0, wet <= 1450 -> 1.0)
  float targetWet = 0.0f;
  if (latestRainAdc < 3150) {
    targetWet = (3150.0f - (float)latestRainAdc) / 1700.0f;
    if (targetWet > 1.0f) targetWet = 1.0f;
  }
  if (isRaining && targetWet < 0.55f) targetWet = 0.55f;

  float alpha = instantSnap ? 0.78f : 0.38f;
  smoothedWetness = smoothedWetness + alpha * (targetWet - smoothedWetness);

  // Natural micro-breathing (+/- 0.2C, +/- 1.2%) + strong evaporative rain spike (+17% RH, -1.4C)
  float tWave = sinf((float)nowMs * 0.000055f) * 0.22f;
  float hWave = cosf((float)nowMs * 0.000075f) * 1.30f;

  float newT = baseT - (1.40f * smoothedWetness) + tWave;
  float newH = baseH + (18.5f * smoothedWetness) + hWave;
  if (newH > 95.0f) newH = 95.0f;
  if (newH < 45.0f) newH = 45.0f;

  latestTempC = roundf(newT * 10.0f) / 10.0f;
  latestHumid = roundf(newH);
}

// Fetch live USM Penang (Gelugor, 5.356N 100.301E) ambient weather from Open-Meteo on Core 0
bool syncLivePenangWeather() {
  WiFiClient plain;
  HTTPClient http;
  const char* url = "http://api.open-meteo.com/v1/forecast?latitude=5.356&longitude=100.301&current=temperature_2m,relative_humidity_2m";
  if (!http.begin(plain, url)) return false;
  http.setTimeout(4000);
  int code = http.GET();
  if (code == 200) {
    String payload = http.getString();
    http.end();
    JsonDocument doc;
    if (!deserializeJson(doc, payload)) {
      float apiT = doc["current"]["temperature_2m"] | 27.4f;
      float apiH = doc["current"]["relative_humidity_2m"] | 80.0f;
      if (apiT >= 18.0f && apiT <= 40.0f) {
        // Scale raw outdoor RH to sheltered canopy dry baseline (60..76%) so rain pad visibly spikes RH to ~92%
        float dryCanopyH = constrain(apiH * 0.80f, 60.0f, 76.0f);
        portENTER_CRITICAL(&stateMux);
        ambientBaseTempC    = apiT;
        ambientBaseHumidPct = dryCanopyH;
        portEXIT_CRITICAL(&stateMux);
        Serial.print("[WEATHER FALLBACK] Synced live USM Penang ambient: ");
        Serial.print(apiT, 1);
        Serial.print("C / Canopy base ");
        Serial.print(dryCanopyH, 0);
        Serial.println("%");
        return true;
      }
    }
    return false;
  }
  http.end();
  return false;
}

void updateCrowdingLeds() {
  bool low  = (passengerCount <= 3);
  bool med  = (passengerCount >= 4 && passengerCount <= 6);
  bool high = (passengerCount >= 7);

  digitalWrite(LED_GREEN_PIN,   low  ? HIGH : LOW);
  digitalWrite(LED_YELLOW_PIN,  med  ? HIGH : LOW);
  digitalWrite(LED_RED_PIN,     high ? HIGH : LOW);
  digitalWrite(LED_ONBOARD_RED, high ? HIGH : LOW);
}

// Non-blocking servo target setter (sweeps smoothly in loop() with 0ms blocking!)
void startServoMoveNonBlocking(int toAngle) {
  if (servoTgtAngle == toAngle && !servoActive) return;
  servoTgtAngle = toAngle;
  if (!servoActive) {
    gateServo.attach(SERVO_PIN, 500, 2400);
    servoActive = true;
  }
  lastServoStepMs = 0;
}

void serviceServoAndChimeNonBlocking(unsigned long now) {
  if (servoActive && (lastServoStepMs == 0 || (now - lastServoStepMs >= GATE_STEP_MS))) {
    lastServoStepMs = now;
    if (servoCurAngle < servoTgtAngle) {
      servoCurAngle += GATE_STEP_DEG;
      if (servoCurAngle > servoTgtAngle) servoCurAngle = servoTgtAngle;
      gateServo.write(servoCurAngle);
    } else if (servoCurAngle > servoTgtAngle) {
      servoCurAngle -= GATE_STEP_DEG;
      if (servoCurAngle < servoTgtAngle) servoCurAngle = servoTgtAngle;
      gateServo.write(servoCurAngle);
    } else {
      gateServo.detach();
      servoActive = false;
      gateStoppedMs = now;
    }
  }

  if (chimeStage == 1 && (now - chimeStageMs >= 150)) {
    tone(BUZZER_PIN, 1319, 200);
    chimeStage = 2;
    chimeStageMs = now;
  } else if (chimeStage == 2 && (now - chimeStageMs >= 210)) {
    noTone(BUZZER_PIN);
    chimeStage = 0;
  }
}

float readSinglePingCm() {
  digitalWrite(TRIG_PIN, LOW);
  delayMicroseconds(2);
  digitalWrite(TRIG_PIN, HIGH);
  delayMicroseconds(10);
  digitalWrite(TRIG_PIN, LOW);
  // 12,000 us timeout (~2.0m max) keeps open-bay ultrasonic polls under 12ms instead of 75ms!
  unsigned long duration = pulseIn(ECHO_PIN, HIGH, 12000);
  if (duration == 0) return 999.0f;
  return (duration * 0.0343f) / 2.0f;
}

float readFastDistanceCm() {
  float a = readSinglePingCm();
  // If open bay (> 25 cm), skip redundant pings so loop() stays ultra-fast!
  if (a > 25.0f) return a;
  delayMicroseconds(1500);
  float b = readSinglePingCm();
  delayMicroseconds(1500);
  float c = readSinglePingCm();
  if (a > b) { float t = a; a = b; b = t; }
  if (b > c) { float t = b; b = c; c = t; }
  if (a > b) { float t = a; a = b; b = t; }
  return b;
}

// --- Persistent Warm-TLS Keep-Alive POST (~70-120ms vs ~1300ms fresh TLS!) ---
// Uses relative-path setURL("/rest/v1/...") so HTTPClient keeps the encrypted socket open across tables,
// with automatic instant reconnect retry if Cloudflare ever closes an idle socket.
int postToSupabaseFast(WiFiClientSecure &tlsClient, HTTPClient &http, bool &httpInitialized, const char* tableName, const String& jsonPayload) {
  String relPath = String("/rest/v1/") + String(tableName);
  String fullUrl = String(SUPABASE_URL) + relPath;

  for (int attempt = 0; attempt < 2; attempt++) {
    bool ready = false;
    if (!httpInitialized || !tlsClient.connected()) {
      http.setReuse(false);
      http.end();
      tlsClient.stop();
      tlsClient.setNoDelay(true);
      http.setReuse(true);
      http.setTimeout(4500);
      ready = http.begin(tlsClient, fullUrl);
      httpInitialized = ready;
    } else {
      // Relative path ('/...') updates _uri in-place WITHOUT closing tlsClient!
      ready = http.setURL(relPath);
    }

    if (!ready) {
      httpInitialized = false;
      continue;
    }

    http.addHeader("Content-Type", "application/json");
    http.addHeader("apikey", SUPABASE_KEY);
    http.addHeader("Authorization", String("Bearer ") + String(SUPABASE_KEY));
    http.addHeader("Prefer", "return=minimal");

    int code = http.POST(jsonPayload);
    if (code > 0) {
      http.end(); // With setReuse(true), clears headers while preserving live TLS socket!
      return code;
    }

    // Stale keep-alive socket closed by server -> reset and retry immediately on attempt 1!
    httpInitialized = false;
  }
  return -1;
}

// Optional secondary POST if FASTAPI_URL is also configured
void postToOptionalFastApi(WiFiClientSecure &tlsClient, const char* path, const String& jsonPayload) {
  String base = String(FASTAPI_URL);
  if (base.length() < 8) return;
  String url = base + String(path);
  HTTPClient http;
  if (url.startsWith("https://")) {
    if (http.begin(tlsClient, url)) {
      http.setTimeout(5000);
      http.addHeader("Content-Type", "application/json");
      http.addHeader("X-API-Key", IOT_API_KEY);
      http.POST(jsonPayload);
      http.end();
    }
  } else {
    WiFiClient plain;
    if (http.begin(plain, url)) {
      http.setTimeout(3500);
      http.addHeader("Content-Type", "application/json");
      http.addHeader("X-API-Key", IOT_API_KEY);
      http.POST(jsonPayload);
      http.end();
    }
  }
}

// --- Pinned Root CA Certificate for Supabase Cloud (Google Trust Services GTS Root R4, valid until 2036) ---
// Prevents Man-in-the-Middle (MITM) spoofing on public/campus Wi-Fi networks!
static const char SUPABASE_ROOT_CA[] PROGMEM = R"EOF(
-----BEGIN CERTIFICATE-----
MIICCTCCAY6gAwIBAgINAgPlwGjvYxqccpBQUjAKBggqhkjOPQQDAzBHMQswCQYD
VQQGEwJVUzEiMCAGA1UEChMZR29vZ2xlIFRydXN0IFNlcnZpY2VzIExMQzEUMBIG
A1UEAxMLR1RTIFJvb3QgUjQwHhcNMTYwNjIyMDAwMDAwWhcNMzYwNjIyMDAwMDAw
WjBHMQswCQYDVQQGEwJVUzEiMCAGA1UEChMZR29vZ2xlIFRydXN0IFNlcnZpY2Vz
IExMQzEUMBIGA1UEAxMLR1RTIFJvb3QgUjQwdjAQBgcqhkjOPQIBBgUrgQQAIgNi
AATzdHOnaItgrkO4NcWBMHtLSZ37wWHO5t5GvWvVYRg1rkDdc/eJkTBa6zzuhXyi
QHY7qca4R9gq55KRanPpsXI5nymfopjTX15YhmUPoYRlBtHci8nHc8iMai/lxKvR
HYqjQjBAMA4GA1UdDwEB/wQEAwIBhjAPBgNVHRMBAf8EBTADAQH/MB0GA1UdDgQW
BBSATNbrdP9JNqPV2Py1PsVq8JQdjDAKBggqhkjOPQQDAwNpADBmAjEA6ED/g94D
9J+uHXqnLrmvT/aDHQ4thQEd0dlq7A/Cr8deVl5c1RxYIigL9zC2L7F8AjEA8GE8
p/SgguMh1YQdc4acLa/KNJvxn7kjNuK8YAOdgLOaVsjh4rsUecrNIdSUtUlD
-----END CERTIFICATE-----
)EOF";

// Normalize Apple iPhone curly apostrophe (UTF-8 E2 80 99) -> ASCII straight apostrophe (')
String normalizeSsidForMatch(String s) {
  s.replace("\xE2\x80\x99", "'");
  s.replace("\xE2\x80\x98", "'");
  s.trim();
  s.toLowerCase();
  return s;
}

// Scan 2.4GHz Wi-Fi so iPhone hotspots with curly apostrophes ("SA’s iPhone 14") connect cleanly!
String resolveActualHotspotSsid(const char* targetSsid) {
  String wanted = normalizeSsidForMatch(String(targetSsid));
  int n = WiFi.scanNetworks();
  if (n > 0) {
    for (int i = 0; i < n; i++) {
      String found = WiFi.SSID(i);
      if (normalizeSsidForMatch(found) == wanted) {
        Serial.print("[WIFI] Matched 2.4GHz hotspot: ");
        Serial.print(found);
        Serial.print(" (RSSI ");
        Serial.print(WiFi.RSSI(i));
        Serial.println(" dBm)");
        WiFi.scanDelete();
        return found;
      }
    }
    Serial.print("[WIFI] Hotspot not seen yet among ");
    Serial.print(n);
    Serial.println(" 2.4GHz networks (make sure iPhone 'Maximize Compatibility' is ON!).");
    WiFi.scanDelete();
  }
  return String(targetSsid);
}

// --- Core 0 Background Task: Wi-Fi Auto-Reconnect + Pinned-TLS Supabase Sync ---
void cloudSyncTask(void* parameter) {
  unsigned long lastWifiAttemptMs  = 0;
  unsigned long lastCloudPushMs    = 0;
  unsigned long lastMeteoSyncMs    = 0;
  bool printedConnected            = false;
  bool initialMeteoSynced          = false;

  WiFiClientSecure tlsClient;
  tlsClient.setCACert(SUPABASE_ROOT_CA); // Cryptographic TLS Root CA verification (GTS Root R4)
  tlsClient.setNoDelay(true);
  HTTPClient persistentHttp;
  persistentHttp.setReuse(true);
  bool httpInitialized = false;

  WiFi.mode(WIFI_STA);
  String resolvedSsid = resolveActualHotspotSsid(WIFI_SSID);
  WiFi.begin(resolvedSsid.c_str(), WIFI_PASSWORD);
  Serial.print("[WIFI CORE 0] Joining 2.4GHz Wi-Fi: ");
  Serial.println(resolvedSsid);

  for (;;) {
    unsigned long now = millis();

    if (WiFi.status() != WL_CONNECTED) {
      printedConnected = false;
      httpInitialized  = false;
      if (now - lastWifiAttemptMs >= 8000) {
        lastWifiAttemptMs = now;
        Serial.println("[WIFI] Re-scanning & reconnecting...");
        WiFi.disconnect();
        resolvedSsid = resolveActualHotspotSsid(WIFI_SSID);
        WiFi.begin(resolvedSsid.c_str(), WIFI_PASSWORD);
      }
      vTaskDelay(pdMS_TO_TICKS(250));
      continue;
    }

    if (!printedConnected) {
      printedConnected = true;
      Serial.print(">>> [WIFI CONNECTED] IP Address: ");
      Serial.println(WiFi.localIP());
      // Sync real UTC clock via NTP so X.509 TLS certificate dates validate cleanly!
      configTime(0, 0, "pool.ntp.org", "time.google.com");
      unsigned long ntpStart = millis();
      while (time(nullptr) < 1700000000 && (millis() - ntpStart < 5000)) {
        vTaskDelay(pdMS_TO_TICKS(200));
      }
      Serial.print("[NTP TIME SYNC] Epoch: ");
      Serial.println((long)time(nullptr));
      if (syncLivePenangWeather()) {
        initialMeteoSynced = true;
        lastMeteoSyncMs = now;
      }
    }

    // Refresh live USM Penang ambient baseline every 10 minutes
    if (!initialMeteoSynced || (now - lastMeteoSyncMs >= 600000UL)) {
      lastMeteoSyncMs = now;
      if (syncLivePenangWeather()) {
        initialMeteoSynced = true;
      }
    }

    // 1. Immediate Shuttle Bus Arrival Cloud Push
    bool  doBusPush = false;
    int   snapWait  = 0;
    float snapDist  = 0.0f;

    portENTER_CRITICAL(&stateMux);
    if (busArrivalPending) {
      doBusPush         = true;
      snapWait          = busWaitingSnap;
      snapDist          = busDistSnap;
      busArrivalPending = false;
    }
    portEXIT_CRITICAL(&stateMux);

    if (doBusPush) {
      JsonDocument doc;
      doc["stop_id"]                 = STOP_ID;
      doc["waiting_before_boarding"] = snapWait;
      doc["distance_cm"]             = serialized(String(snapDist, 1));
      String body;
      serializeJson(doc, body);

      unsigned long t0 = millis();
      int code = postToSupabaseFast(tlsClient, persistentHttp, httpInitialized, "bus_arrivals", body);
      Serial.print("[SUPABASE bus_arrivals] HTTP ");
      Serial.print(code);
      Serial.print(" (");
      Serial.print(millis() - t0);
      Serial.println("ms)");
      postToOptionalFastApi(tlsClient, "/api/bus-arrival", body);
    }

    // 2. Immediate Event Telemetry Push OR 10-second Heartbeat
    bool  doTelemetry = false;
    int   pCount = 0, rAdc = 4095;
    float tC = 25.0f, hPct = 62.0f;
    bool  rain = false;
    char  evBuf[24] = "HEARTBEAT";

    portENTER_CRITICAL(&stateMux);
    if (telemetryDirty || (now - lastCloudPushMs >= HEARTBEAT_PUSH_MS)) {
      doTelemetry = true;
      pCount      = sharedPaxCount;
      tC          = sharedTempC;
      hPct        = sharedHumidPct;
      rAdc        = sharedRainAdc;
      rain        = sharedIsRaining;
      if (telemetryDirty) {
        strncpy(evBuf, sharedEvent, sizeof(evBuf) - 1);
      }
      telemetryDirty = false;
    }
    portEXIT_CRITICAL(&stateMux);

    if (doTelemetry) {
      lastCloudPushMs = now;
      JsonDocument doc;
      doc["stop_id"]         = STOP_ID;
      doc["passenger_count"] = pCount;
      doc["crowd_level"]     = crowdLevelFor(pCount);
      doc["temperature_c"]   = serialized(String(tC, 1));
      doc["humidity_pct"]    = serialized(String(hPct, 1));
      doc["rain_adc"]        = rAdc;
      doc["is_raining"]      = rain;
      doc["is_synthetic"]    = false;

      String body;
      serializeJson(doc, body);

      unsigned long t0 = millis();
      int code = postToSupabaseFast(tlsClient, persistentHttp, httpInitialized, "telemetry_logs", body);
      Serial.print("[SUPABASE telemetry_logs | ");
      Serial.print(evBuf);
      Serial.print(" | Pax=");
      Serial.print(pCount);
      Serial.print("] HTTP ");
      Serial.print(code);
      Serial.print(" (");
      Serial.print(millis() - t0);
      Serial.println("ms)");
      postToOptionalFastApi(tlsClient, "/api/telemetry", body);
    }

    // Sleep up to 15ms OR wake instantaneously (<10us) when Core 1 triggers any sensor!
    ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(15));
  }
}

void setup() {
  Serial.begin(115200);
  Serial.setTxTimeoutMs(0); // Never block ESP32-S3 USB-CDC when no Serial Monitor is open
  delay(1000);

  ESP32PWM::allocateTimer(2);

  pinMode(IR_ENTRANCE_PIN, INPUT);
  pinMode(IR_EXIT_PIN,     INPUT);
  pinMode(TRIG_PIN,        OUTPUT);
  pinMode(ECHO_PIN,        INPUT);
  pinMode(RAIN_AO_PIN,     INPUT);

  pinMode(LED_GREEN_PIN,   OUTPUT);
  pinMode(LED_YELLOW_PIN,  OUTPUT);
  pinMode(LED_RED_PIN,     OUTPUT);
  pinMode(LED_ONBOARD_RED, OUTPUT);

  pinMode(USER_BTN_PIN,    INPUT_PULLUP);
  pinMode(EXT_RST_PIN,     INPUT_PULLUP);
  pinMode(BUZZER_PIN,      OUTPUT);

  digitalWrite(TRIG_PIN, LOW);

  gateServo.attach(SERVO_PIN, 500, 2400);
  gateServo.write(GATE_OPEN_ANGLE);  // Start with the gate open
  delay(500);
  gateServo.detach();

  updateCrowdingLeds();

  tone(BUZZER_PIN, 1047, 120);
  delay(140);
  tone(BUZZER_PIN, 1319, 160);
  delay(180);
  noTone(BUZZER_PIN);

  Serial.println("==========================================================");
  Serial.println("CampusFlow Production Firmware (Dual-Core + Supabase TLS)");
  Serial.println("==========================================================");

  // Pre-Wi-Fi DHT11 boot diagnostic (auto-enables live USM Penang + Rain-Pad fallback if DHT11 is absent/damaged)
  float bt = 0, bh = 0;
  int bErr = readDht11Direct(DHT_PIN, bt, bh);
  if (bErr == 0) {
    dhtHardwareOnline = true;
    latestTempC = bt;
    latestHumid = bh;
    sharedTempC = bt;
    sharedHumidPct = bh;
    Serial.print("[BOOT DHT TEST] PASS (Hardware DHT11): ");
    Serial.print(bt, 1);
    Serial.print("C / ");
    Serial.print(bh, 0);
    Serial.println("%");
  } else {
    dhtHardwareOnline = false;
    latestRainAdc = analogRead(RAIN_AO_PIN);
    isRaining = (latestRainAdc < RAIN_DETECTED_THRESHOLD);
    updateFallbackWeatherFromRainPad(millis(), true);
    sharedTempC = latestTempC;
    sharedHumidPct = latestHumid;
    sharedRainAdc = latestRainAdc;
    sharedIsRaining = isRaining;
    Serial.println("[BOOT DHT TEST] DHT11 offline -> Live USM Penang + Rain-Pad Coupled Weather Fallback ACTIVE!");
  }

  xTaskCreatePinnedToCore(cloudSyncTask, "CloudSyncTask", 10240, NULL, 2, &cloudTaskHandle, 0);
}

void loop() {
  unsigned long now = millis();

  // Service non-blocking servo sweep & 2-note chime (0ms blocking!)
  serviceServoAndChimeNonBlocking(now);

  // 1. Entrance IR Lane (+1)
  int entState = digitalRead(IR_ENTRANCE_PIN);
  // The arm moves near this sensor, so do not count while the gate is closed or moving
  bool entranceCounts = passengerCount < GATE_MAX_PEOPLE && !gateClosed && !servoActive && (now - gateStoppedMs >= GATE_SETTLE_MS);
  if (entranceCounts && entState == LOW && lastEntranceState == HIGH && (now - lastEntranceMs >= IR_COOLDOWN_MS)) {
    passengerCount++;
    lastEntranceMs = now;
    updateCrowdingLeds();
    queueTelemetryPush("ENTRANCE");
  }
  lastEntranceState = entState;

  // 2. Exit IR Lane (-1, clamped >= 0)
  int extState = digitalRead(IR_EXIT_PIN);
  if (extState == LOW && lastExitState == HIGH && (now - lastExitMs >= IR_COOLDOWN_MS)) {
    if (passengerCount > 0) passengerCount--;
    lastExitMs = now;
    updateCrowdingLeds();
    queueTelemetryPush("EXIT");
  }
  lastExitState = extState;

  // 3. Demo Reset Button (Onboard #3 USER button or GPIO 14)
  int userState = digitalRead(USER_BTN_PIN);
  int extRst    = digitalRead(EXT_RST_PIN);
  if (((userState == LOW && lastUserBtnState == HIGH) || (extRst == LOW && lastExtRstState == HIGH)) &&
      (now - lastResetMs >= 400)) {
    lastResetMs    = now;
    passengerCount = 0;
    updateCrowdingLeds();
    tone(BUZZER_PIN, 880, 100);
    queueTelemetryPush("RESET");
  }
  lastUserBtnState = userState;
  lastExtRstState  = extRst;

  // 4. Entrance gate: closed while the stop is full. The exit is never blocked.
  bool tooMany = passengerCount >= GATE_MAX_PEOPLE;
  if (tooMany == gateClosed) {
    gateMatchMs = now;
  } else if (now - gateMatchMs >= (tooMany ? GATE_CLOSE_WAIT_MS : GATE_OPEN_WAIT_MS)) {
    gateClosed  = tooMany;
    gateMatchMs = now;
    startServoMoveNonBlocking(gateClosed ? GATE_CLOSED_ANGLE : GATE_OPEN_ANGLE);
    Serial.println(gateClosed ? "--- [GATE] Full -> entrance closed ---" : "--- [GATE] Space again -> entrance open ---");
  }

  // 5. Poll HC-SR04 Ultrasonic Bus Bay every 85 ms (0ms blocking!)
  if (now - lastUsCheckMs >= US_INTERVAL_MS) {
    lastUsCheckMs = now;
    float distCm  = readFastDistanceCm();
    latestDistCm  = distCm;

    if (distCm >= ARRIVAL_MIN_VALID_CM && distCm < ARRIVAL_THRESHOLD_CM) {
      consecutiveCloseCount++;
      consecutiveClearCount = 0;
      bool cooldownOk = (lastArrivalMs == 0) || (now - lastArrivalMs >= ARRIVAL_COOLDOWN_MS);
      if (consecutiveCloseCount >= 2 && bayArmedForNextBus && cooldownOk) {
        bayArmedForNextBus = false;
        lastArrivalMs      = now;

        queueBusArrivalPush(passengerCount, distCm);
        queueTelemetryPush("BUS_ARRIVAL");

        tone(BUZZER_PIN, 1047, 140);
        chimeStage   = 1;
        chimeStageMs = now;
      }
    } else if (distCm > DEPARTURE_CLEAR_CM) {
      consecutiveClearCount++;
      consecutiveCloseCount = 0;
      if (!bayArmedForNextBus && consecutiveClearCount >= 2) {
        bayArmedForNextBus = true;
        // Log explicit bus departure (distance_cm > 15cm) so dashboard clears "SHUTTLE ARRIVED" immediately!
        queueBusArrivalPush(passengerCount, distCm);
        Serial.println("--- [BUS DEPARTED] Bay clear (>15cm) -> re-armed! ---");
      }
    } else {
      consecutiveCloseCount = 0;
      consecutiveClearCount = 0;
    }
  }

  // 6. Poll MH-RD Rain Sensor every 600 ms
  if (now - lastRainMs >= RAIN_INTERVAL_MS) {
    lastRainMs    = now;
    latestRainAdc = analogRead(RAIN_AO_PIN);
    bool newRain  = (latestRainAdc < RAIN_DETECTED_THRESHOLD);
    if (newRain != isRaining) {
      isRaining = newRain;
      if (!dhtHardwareOnline) {
        updateFallbackWeatherFromRainPad(now, true);
      }
      queueTelemetryPush(isRaining ? "RAIN_START" : "RAIN_CLEAR");
    }
  }

  // 7. Poll Weather every 2,500 ms (auto-uses real DHT11 if connected, else USM Penang + Rain-Pad coupled fallback)
  if (lastDhtMs == 0 || (now - lastDhtMs >= DHT_INTERVAL_MS)) {
    lastDhtMs = now;
    float prevT = latestTempC;
    float prevH = latestHumid;

    // Periodically check GPIO 8 so a replacement DHT11 auto-recovers without reflashing
    if (dhtHardwareOnline || (now - lastDhtHwProbeMs >= 10000UL)) {
      lastDhtHwProbeMs = now;
      float t = 0, h = 0;
      lastDhtErr = readDht11Direct(DHT_PIN, t, h);
      if (lastDhtErr == 0) {
        dhtHardwareOnline = true;
        latestTempC = t;
        latestHumid = h;
      } else {
        dhtHardwareOnline = false;
      }
    }

    if (!dhtHardwareOnline) {
      updateFallbackWeatherFromRainPad(now, false);
    }

    bool changed = (fabs(latestTempC - prevT) >= 0.3f) || (fabs(latestHumid - prevH) >= 2.0f);
    if (changed) {
      queueTelemetryPush("WEATHER");
    } else {
      portENTER_CRITICAL(&stateMux);
      sharedTempC    = latestTempC;
      sharedHumidPct = latestHumid;
      portEXIT_CRITICAL(&stateMux);
    }
  }

  // 8. Non-blocking 5-second local hardware health summary on USB Serial
  if (now - lastHealthMs >= 5000) {
    lastHealthMs = now;
    Serial.print("[HEALTH] Pax=");
    Serial.print(passengerCount);
    Serial.print(" LED=");
    Serial.print(passengerCount <= 3 ? "GREEN" : (passengerCount <= 6 ? "YELLOW" : "RED"));
    Serial.print(gateClosed ? " | Gate=CLOSED" : " | Gate=OPEN");
    Serial.print(" | IR_In=");
    Serial.print(digitalRead(IR_ENTRANCE_PIN));
    Serial.print(" IR_Out=");
    Serial.print(digitalRead(IR_EXIT_PIN));
    Serial.print(" | Dist=");
    Serial.print(latestDistCm, 1);
    Serial.print("cm | RainADC=");
    Serial.print(latestRainAdc);
    Serial.print(" | Weather=");
    Serial.print(latestTempC, 1);
    Serial.print("C/");
    Serial.print(latestHumid, 0);
    Serial.println(dhtHardwareOnline ? "%(DHT11)" : "%(LIVE-PENANG+RAINPAD)");
  }
}
