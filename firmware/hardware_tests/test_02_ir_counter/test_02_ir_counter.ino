// ============================================================================
// CampusFlow — Stage 1, Test 2: Entrance & Exit IR Passenger Counter
// Wiring:
//   IR Sensor 1 (Entrance): VCC -> 3V3, GND -> GND, OUT/DO -> GPIO 4
//   IR Sensor 2 (Exit):     VCC -> 3V3, GND -> GND, OUT/DO -> GPIO 5
// Note: IR sensors are ACTIVE LOW (LOW = person detected, HIGH = lane clear)
// ============================================================================

const int IR_ENTRANCE_PIN = 4;
const int IR_EXIT_PIN     = 5;

const unsigned long IR_COOLDOWN_MS = 400; // 400 ms cooldown prevents double-counting

int passengerCount = 0;

int lastEntranceState = HIGH;
int lastExitState     = HIGH;

unsigned long lastEntranceTime = 0;
unsigned long lastExitTime     = 0;
unsigned long lastStatusMs     = 0;

void setup() {
  Serial.begin(115200);
  delay(1500);

  pinMode(IR_ENTRANCE_PIN, INPUT);
  pinMode(IR_EXIT_PIN, INPUT);

  Serial.println("================================================");
  Serial.println("CampusFlow Test 2: Entrance & Exit IR Sensors");
  Serial.println("Pass finger across Entrance (GPIO 4) -> +1");
  Serial.println("Pass finger across Exit     (GPIO 5) -> -1");
  Serial.println("Current Passenger Count: 0");
  Serial.println("================================================");
}

void loop() {
  unsigned long now = millis();

  int entranceState = digitalRead(IR_ENTRANCE_PIN);
  int exitState     = digitalRead(IR_EXIT_PIN);

  // Detect NEW block on Entrance lane (HIGH -> LOW transition + cooldown)
  if (entranceState == LOW && lastEntranceState == HIGH) {
    if (now - lastEntranceTime >= IR_COOLDOWN_MS) {
      passengerCount++;
      lastEntranceTime = now;
      Serial.print("[ENTRANCE +1] Passenger Count = ");
      Serial.println(passengerCount);
    }
  }
  lastEntranceState = entranceState;

  // Detect NEW block on Exit lane (HIGH -> LOW transition + cooldown)
  if (exitState == LOW && lastExitState == HIGH) {
    if (now - lastExitTime >= IR_COOLDOWN_MS) {
      // Never let passenger count drop below 0
      if (passengerCount > 0) {
        passengerCount--;
      }
      lastExitTime = now;
      Serial.print("[EXIT -1]     Passenger Count = ");
      Serial.println(passengerCount);
    }
  }
  lastExitState = exitState;

  // Print live sensor health every 2 seconds so we can check wiring & blue screw tuning!
  if (now - lastStatusMs >= 2000) {
    lastStatusMs = now;
    Serial.print("[STATUS] IR1-Entrance(pin 4)=");
    Serial.print(entranceState == LOW ? "BLOCKED" : "CLEAR");
    Serial.print(" | IR2-Exit(pin 5)=");
    Serial.print(exitState == LOW ? "BLOCKED" : "CLEAR");
    Serial.print(" | Passenger Count=");
    Serial.println(passengerCount);
  }

  delay(10); // tiny loop breathing room
}
