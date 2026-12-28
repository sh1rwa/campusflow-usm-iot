// ============================================================================
// CampusFlow — Stage 2, Test 5: Complete Local Hardware & Edge State Machine
// Combines ALL sensors + actuators offline before adding Wi-Fi/Cloud in Stage 4!
//
// Verified Physical Silkscreen Pinout (Cytron Maker Feather AIoT S3):
//   IR Entrance:    OUT  -> GPIO 4  (printed A4)  [3V3 + GND]
//   IR Exit:        OUT  -> GPIO 5  (printed A3)  [3V3 + GND]
//   HC-SR04 Bus:    TRIG -> GPIO 6  (printed A2), ECHO -> GPIO 7 (printed A5) [3V3 + GND]
//   DHT11 Weather:  S    -> GPIO 8  (printed MO)  [3V3 + GND]
//   MH-RD Rain:     AO   -> GPIO 17 (printed SCK) [3V3 + GND]
//   SG90 Servo:     SIG  -> GPIO 18 (printed MI)  [USB 5V + GND]
//   Green LED:      +    -> GPIO 15 (printed TX) via 220-ohm resistor (- to GND) [0-3 pax]
//   Yellow LED:     +    -> GPIO 16 (printed RX) via 220-ohm resistor (- to GND) [4-6 pax]
//   Red LED:        +    -> GPIO 21 (printed 21) via 220-ohm resistor (- to GND) [7+ pax]
//                           (also mirrors onboard GPIO 2 LED_BUILTIN)
//   Reset Button:   Leg1 -> GPIO 14 (printed 14), Leg2 -> GND (plus onboard USER GPIO 3)
//   Onboard Buzzer: GPIO 12 (physical mute switch on board toggled ON)
// ============================================================================

#include <ESP32Servo.h>

// --- Pin Definitions ---
const int IR_ENTRANCE_PIN = 4;
const int IR_EXIT_PIN     = 5;
const int TRIG_PIN        = 6;
const int ECHO_PIN        = 7;
const int DHT_PIN         = 8;
const int RAIN_AO_PIN     = 17;
const int SERVO_PIN       = 18;

const int LED_GREEN_PIN   = 15;
const int LED_YELLOW_PIN  = 16;
const int LED_RED_PIN     = 21; // Physical header pin '21' on right side of Maker Feather AIoT S3
const int LED_ONBOARD_RED = 2;  // Onboard '#2' status LED mirrored alongside Red LED

const int RESET_PINS[]    = {14, 47, 48, 38, 39, 40, 41, 42, 3}; // All right-side open pins + onboard USER btn
const int NUM_RESET_PINS  = 9;
int lastResetStates[9]    = {HIGH, HIGH, HIGH, HIGH, HIGH, HIGH, HIGH, HIGH, HIGH};
const int BUZZER_PIN      = 12; // Built-in Feather piezo buzzer

// --- Thresholds & Timings ---
const unsigned long IR_COOLDOWN_MS      = 400;
const unsigned long US_INTERVAL_MS      = 250;
const unsigned long RAIN_INTERVAL_MS    = 1000;
const unsigned long DHT_INTERVAL_MS     = 5000;
const unsigned long ARRIVAL_COOLDOWN_MS = 10000;
const unsigned long SIGN_HOLD_MS        = 5000;
const unsigned long HEARTBEAT_PRINT_MS  = 3000;

const float ARRIVAL_THRESHOLD_CM        = 8.0;
const float DEPARTURE_CLEAR_CM          = 15.0;
const int   RAIN_DETECTED_THRESHOLD     = 2600;

// --- Objects & State ---
Servo arrivalServo;

int   passengerCount = 0;
float latestTempC    = 25.0;
float latestHumid    = 60.0;
int   latestRainAdc  = 4095;
bool  isRaining      = false;
float latestDistCm   = 999.0;

int lastEntranceState = HIGH;
int lastExitState     = HIGH;

unsigned long lastEntranceMs  = 0;
unsigned long lastExitMs      = 0;
unsigned long lastResetMs     = 0;
unsigned long lastUsCheckMs   = 0;
unsigned long lastRainMs      = 0;
unsigned long lastDhtMs       = 0;
unsigned long lastArrivalMs   = 0;
unsigned long lastHeartbeatMs = 0;

int  consecutiveCloseCount = 0;
int  consecutiveClearCount = 0;
bool bayArmedForNextBus    = true;

// Non-blocking Servo Sign State Machine
bool          signIsRaised   = false;
unsigned long signRaisedAtMs = 0;

// --- Precision ESP32-S3 Microsecond DHT11 Reader ---
int readDht11Direct(int pin, float &outTempC, float &outHumPct) {
  pinMode(pin, INPUT_PULLUP);
  delay(2);
  if (digitalRead(pin) == LOW) return -1;

  pinMode(pin, OUTPUT);
  digitalWrite(pin, LOW);
  delay(20);

  noInterrupts();
  digitalWrite(pin, HIGH);
  delayMicroseconds(25);
  pinMode(pin, INPUT_PULLUP);

  uint32_t tStart = micros();
  while (digitalRead(pin) == HIGH) {
    if (micros() - tStart > 150) { interrupts(); return -2; }
  }
  tStart = micros();
  while (digitalRead(pin) == LOW) {
    if (micros() - tStart > 150) { interrupts(); return -3; }
  }
  tStart = micros();
  while (digitalRead(pin) == HIGH) {
    if (micros() - tStart > 150) { interrupts(); return -3; }
  }

  uint8_t data[5] = {0, 0, 0, 0, 0};
  for (int i = 0; i < 40; i++) {
    tStart = micros();
    while (digitalRead(pin) == LOW) {
      if (micros() - tStart > 120) { interrupts(); return -3; }
    }
    uint32_t highStart = micros();
    while (digitalRead(pin) == HIGH) {
      if (micros() - highStart > 140) { interrupts(); return -3; }
    }
    data[i / 8] <<= 1;
    if ((micros() - highStart) > 45) data[i / 8] |= 1;
  }
  interrupts();

  if (data[4] != ((data[0] + data[1] + data[2] + data[3]) & 0xFF)) return -4;

  outHumPct = (float)data[0] + ((float)data[1] * 0.1f);
  outTempC  = (float)data[2] + ((float)data[3] * 0.1f);
  return 0;
}

// --- Helper: Update Traffic-Light Crowding LEDs ---
String getCrowdLevel(int count) {
  if (count <= 3) return "LOW (GREEN)";
  if (count <= 6) return "MEDIUM (YELLOW)";
  return "HIGH (RED)";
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

// --- Helper: Move Servo Smoothly & Detach to Prevent Jitter/Brownout ---
void moveServoSmooth(int fromAngle, int toAngle) {
  arrivalServo.attach(SERVO_PIN, 500, 2400);
  int step = (toAngle > fromAngle) ? 3 : -3;
  for (int pos = fromAngle; (step > 0) ? (pos <= toAngle) : (pos >= toAngle); pos += step) {
    arrivalServo.write(pos);
    delay(15);
  }
  arrivalServo.write(toAngle);
  delay(80);
  arrivalServo.detach();
}

void triggerBusArrivalAction(unsigned long now, float distCm) {
  Serial.print(">>> [SHUTTLE ARRIVED] Distance = ");
  Serial.print(distCm, 1);
  Serial.print(" cm | Waiting passengers = ");
  Serial.println(passengerCount);

  moveServoSmooth(0, 90);
  signIsRaised   = true;
  signRaisedAtMs = now;

  tone(BUZZER_PIN, 1047, 160);
  delay(180);
  tone(BUZZER_PIN, 1319, 240);
  delay(250);
  noTone(BUZZER_PIN);
}

// --- Helper: Ultrasonic Median of 3 Pings ---
float readSinglePingCm() {
  digitalWrite(TRIG_PIN, LOW);
  delayMicroseconds(2);
  digitalWrite(TRIG_PIN, HIGH);
  delayMicroseconds(10);
  digitalWrite(TRIG_PIN, LOW);
  unsigned long duration = pulseIn(ECHO_PIN, HIGH, 25000);
  if (duration == 0) return 999.0f;
  return (duration * 0.0343f) / 2.0f;
}

float readMedianDistanceCm() {
  float a = readSinglePingCm(); delay(4);
  float b = readSinglePingCm(); delay(4);
  float c = readSinglePingCm();
  if (a > b) { float t = a; a = b; b = t; }
  if (b > c) { float t = b; b = c; c = t; }
  if (a > b) { float t = a; a = b; b = t; }
  return b;
}

void printStatusLine(const char* eventTag) {
  Serial.print("[");
  Serial.print(eventTag);
  Serial.print("] Pax: ");
  Serial.print(passengerCount);
  Serial.print("/10 ");
  Serial.print(getCrowdLevel(passengerCount));
  Serial.print(" | Temp: ");
  Serial.print(latestTempC, 1);
  Serial.print("C | Hum: ");
  Serial.print(latestHumid, 0);
  Serial.print("% | RainADC: ");
  Serial.print(latestRainAdc);
  Serial.print(isRaining ? " (RAIN)" : " (DRY)");
  Serial.print(" | Bay: ");
  if (latestDistCm >= 990.0) Serial.print(">400cm");
  else { Serial.print(latestDistCm, 1); Serial.print("cm"); }
  Serial.print(" | LowBtns:");
  bool anyLow = false;
  for (int i = 0; i < NUM_RESET_PINS; i++) {
    if (digitalRead(RESET_PINS[i]) == LOW) {
      Serial.print(" "); Serial.print(RESET_PINS[i]);
      anyLow = true;
    }
  }
  if (!anyLow) Serial.print(" none");
  Serial.println();
}

void setup() {
  Serial.begin(115200);
  delay(1200);

  // Allocate ONLY Timer 2 for ESP32Servo so Timer 0 stays free for buzzer tone()!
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

  for (int i = 0; i < NUM_RESET_PINS; i++) {
    pinMode(RESET_PINS[i], INPUT_PULLUP);
  }
  pinMode(BUZZER_PIN,      OUTPUT);

  digitalWrite(TRIG_PIN, LOW);

  // Park servo cleanly at 0 degrees on boot, then detach
  arrivalServo.attach(SERVO_PIN, 500, 2400);
  arrivalServo.write(0);
  delay(300);
  arrivalServo.detach();

  updateCrowdingLeds();

  tone(BUZZER_PIN, 1000, 140);
  delay(160);
  noTone(BUZZER_PIN);

  Serial.println("==========================================================");
  Serial.println("CampusFlow Stage 2: FULL LOCAL BUS STOP STATE MACHINE READY");
  Serial.println("==========================================================");
  printStatusLine("BOOT");
}

void loop() {
  unsigned long now = millis();

  // 1. Poll Entrance IR continuously
  int entState = digitalRead(IR_ENTRANCE_PIN);
  if (entState == LOW && lastEntranceState == HIGH && (now - lastEntranceMs >= IR_COOLDOWN_MS)) {
    passengerCount++;
    lastEntranceMs = now;
    updateCrowdingLeds();
    printStatusLine("ENTRANCE +1");
  }
  lastEntranceState = entState;

  // 2. Poll Exit IR continuously
  int extState = digitalRead(IR_EXIT_PIN);
  if (extState == LOW && lastExitState == HIGH && (now - lastExitMs >= IR_COOLDOWN_MS)) {
    if (passengerCount > 0) passengerCount--;
    lastExitMs = now;
    updateCrowdingLeds();
    printStatusLine("EXIT -1");
  }
  lastExitState = extState;

  // 3. Poll Reset Button across Pin 14, open right-side pins (47,48,38,39,40), and onboard USER GPIO 3
  bool resetPressed = false;
  for (int i = 0; i < NUM_RESET_PINS; i++) {
    int st = digitalRead(RESET_PINS[i]);
    if (st == LOW && lastResetStates[i] == HIGH) {
      resetPressed = true;
    }
    lastResetStates[i] = st;
  }
  if (resetPressed && (now - lastResetMs >= 400)) {
    lastResetMs    = now;
    passengerCount = 0;
    updateCrowdingLeds();
    tone(BUZZER_PIN, 880, 100);
    printStatusLine("DEMO RESET -> 0");
  }

  // 4. Lower Servo Sign automatically after 5-second non-blocking hold
  if (signIsRaised && (now - signRaisedAtMs >= SIGN_HOLD_MS)) {
    signIsRaised = false;
    Serial.println("--- Lowering BUS ARRIVING sign back to 0 degrees ---");
    moveServoSmooth(90, 0);
  }

  // 5. Poll HC-SR04 Ultrasonic every 250 ms
  if (now - lastUsCheckMs >= US_INTERVAL_MS) {
    lastUsCheckMs = now;
    latestDistCm  = readMedianDistanceCm();

    if (latestDistCm < ARRIVAL_THRESHOLD_CM) {
      consecutiveCloseCount++;
      consecutiveClearCount = 0;
      bool cooldownOk = (lastArrivalMs == 0) || (now - lastArrivalMs >= ARRIVAL_COOLDOWN_MS);
      if (consecutiveCloseCount >= 2 && bayArmedForNextBus && cooldownOk) {
        bayArmedForNextBus = false;
        lastArrivalMs      = now;
        triggerBusArrivalAction(now, latestDistCm);
      }
    } else if (latestDistCm > DEPARTURE_CLEAR_CM) {
      consecutiveClearCount++;
      consecutiveCloseCount = 0;
      bool cooldownOk = (lastArrivalMs == 0) || (now - lastArrivalMs >= ARRIVAL_COOLDOWN_MS);
      if (!bayArmedForNextBus && consecutiveClearCount >= 2 && cooldownOk) {
        bayArmedForNextBus = true;
        Serial.println("--- Bus bay cleared (> 15 cm). Re-armed for next shuttle! ---");
      }
    } else {
      consecutiveCloseCount = 0;
      consecutiveClearCount = 0;
    }
  }

  // 6. Poll MH-RD Rain Sensor every 1,000 ms
  if (now - lastRainMs >= RAIN_INTERVAL_MS) {
    lastRainMs = now;
    latestRainAdc = analogRead(RAIN_AO_PIN);
    bool newRainState = (latestRainAdc < RAIN_DETECTED_THRESHOLD);
    if (newRainState != isRaining) {
      isRaining = newRainState;
      printStatusLine(isRaining ? "RAIN STARTED" : "RAIN CLEARED");
    }
  }

  // 7. Poll DHT11 every 5,000 ms
  if (lastDhtMs == 0 || (now - lastDhtMs >= DHT_INTERVAL_MS)) {
    lastDhtMs = now;
    float t = 0, h = 0;
    if (readDht11Direct(DHT_PIN, t, h) == 0) {
      latestTempC = t;
      latestHumid = h;
    }
  }

  // 8. Periodic 3-second heartbeat line for easy live diagnostics
  if (now - lastHeartbeatMs >= HEARTBEAT_PRINT_MS) {
    lastHeartbeatMs = now;
    printStatusLine("HEARTBEAT");
  }
}
