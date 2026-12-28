// ============================================================================
// CampusFlow — Stage 1, Test 3: HC-SR04P Ultrasonic Bus Arrival Sensor
// Wiring (MUST be 3.3V-compatible HC-SR04P):
//   VCC  -> 3V3 rail (NEVER 5V!)
//   GND  -> GND rail
//   TRIG -> GPIO 6
//   ECHO -> GPIO 7
// ============================================================================

const int TRIG_PIN = 6;
const int ECHO_PIN = 7;

const unsigned long SAMPLE_INTERVAL_MS  = 250;   // Read every 250 ms
const unsigned long ARRIVAL_COOLDOWN_MS = 10000; // 10-second cooldown between arrivals
const float ARRIVAL_THRESHOLD_CM        = 8.0;   // Bus detected when < 8 cm
const float DEPARTURE_CLEAR_CM          = 15.0;  // Bay must clear > 15 cm before next arrival

unsigned long lastSampleMs  = 0;
unsigned long lastArrivalMs = 0;

int consecutiveCloseCount = 0;
int consecutiveClearCount = 0;
bool bayArmedForNextBus   = true; // True when bay is empty and ready for a new bus

// Single ultrasonic ping in centimeters (returns 999.0 if nothing within ~4 meters)
float readSinglePingCm() {
  digitalWrite(TRIG_PIN, LOW);
  delayMicroseconds(2);
  digitalWrite(TRIG_PIN, HIGH);
  delayMicroseconds(10);
  digitalWrite(TRIG_PIN, LOW);

  // 25,000 us timeout (~4.2m max) prevents freezing if aimed into open room
  unsigned long duration = pulseIn(ECHO_PIN, HIGH, 25000);
  if (duration == 0) {
    return 999.0; // Out of range / empty space
  }
  return (duration * 0.0343f) / 2.0f;
}

// Median of 3 quick pings to reject random acoustic spikes
float readMedianDistanceCm() {
  float a = readSinglePingCm();
  delay(5);
  float b = readSinglePingCm();
  delay(5);
  float c = readSinglePingCm();

  // Sort 3 values (a, b, c) and return the middle one
  if (a > b) { float t = a; a = b; b = t; }
  if (b > c) { float t = b; b = c; c = t; }
  if (a > b) { float t = a; a = b; b = t; }
  return b;
}

void setup() {
  Serial.begin(115200);
  delay(1500);

  pinMode(TRIG_PIN, OUTPUT);
  pinMode(ECHO_PIN, INPUT);
  digitalWrite(TRIG_PIN, LOW);

  Serial.println("====================================================");
  Serial.println("CampusFlow Test 3: HC-SR04P Ultrasonic Bus Sensor");
  Serial.println("Empty bay should read > 20 cm (or 999 cm if wide open)");
  Serial.println("Move bus/hand closer than 8 cm to trigger BUS ARRIVED");
  Serial.println("====================================================");
}

void loop() {
  unsigned long now = millis();
  if (now - lastSampleMs < SAMPLE_INTERVAL_MS) {
    return;
  }
  lastSampleMs = now;

  float distCm = readMedianDistanceCm();

  Serial.print("Distance: ");
  if (distCm >= 990.0) {
    Serial.print("> 400 (Open Bay)");
  } else {
    Serial.print(distCm, 1);
    Serial.print(" cm");
  }
  Serial.print(" | Bay Armed: ");
  Serial.println(bayArmedForNextBus ? "YES" : "NO (Bus parked / Cooldown)");

  // Check if bus rolled into the bay (< 8 cm for 2 consecutive readings)
  if (distCm < ARRIVAL_THRESHOLD_CM) {
    consecutiveCloseCount++;
    consecutiveClearCount = 0;

    bool cooldownPassed = (lastArrivalMs == 0) || (now - lastArrivalMs >= ARRIVAL_COOLDOWN_MS);

    if (consecutiveCloseCount >= 2 && bayArmedForNextBus && cooldownPassed) {
      bayArmedForNextBus = false;
      lastArrivalMs = now;
      Serial.println(">>> [EVENT] SHUTTLE BUS ARRIVED AT BAY! (bus_arrived = true) <<<");
    }
  } else if (distCm > DEPARTURE_CLEAR_CM) {
    // Bus rolled away (> 15 cm for 2 consecutive readings) -> re-arm once cooldown expires
    consecutiveClearCount++;
    consecutiveCloseCount = 0;

    bool cooldownPassed = (lastArrivalMs == 0) || (now - lastArrivalMs >= ARRIVAL_COOLDOWN_MS);
    if (!bayArmedForNextBus && consecutiveClearCount >= 2 && cooldownPassed) {
      bayArmedForNextBus = true;
      Serial.println("--- Bay is clear (> 15 cm) and cooldown finished. Ready for next bus! ---");
    }
  } else {
    consecutiveCloseCount = 0;
    consecutiveClearCount = 0;
  }
}
