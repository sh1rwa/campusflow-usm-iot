// ============================================================================
// CampusFlow — Stage 1, Test 4: Weather Sensors (DHT11 + MH-RD Rain Sensor)
// Uses precision ESP32-S3 microsecond DHT11 reader (avoids Core 4.0 pullTime
// latency bug) + automatic neighboring-pin check if GPIO 8 has no reply.
// ============================================================================

const int PRIMARY_DHT_PIN = 8;
const int CANDIDATE_PINS[] = {8, 18, 16, 15, 9, 10};
const int NUM_CANDIDATES = 6;
const int RAIN_AO_PIN = 17;

const int RAIN_DETECTED_THRESHOLD = 2600;
const int HEAVY_RAIN_THRESHOLD    = 1500;

int activeDhtPin = PRIMARY_DHT_PIN;

unsigned long lastRainCheckMs = 0;
unsigned long lastDhtCheckMs  = 0;

float latestTempC = 0.0;
float latestHumid = 0.0;
bool  dhtValid    = false;
bool  wasRaining  = false;

// Precision ESP32-S3 microsecond DHT11 reader
// Returns: 0 = OK, -1 = Bus stuck LOW at idle, -2 = No start response (check power/pin),
//          -3 = Bit pulse timeout, -4 = Checksum mismatch
int readDht11Direct(int pin, float &outTempC, float &outHumPct) {
  pinMode(pin, INPUT_PULLUP);
  delay(2);
  if (digitalRead(pin) == LOW) {
    return -1; // Stuck LOW before start signal
  }

  // 1. Host pulls LOW for 20 ms
  pinMode(pin, OUTPUT);
  digitalWrite(pin, LOW);
  delay(20);

  // 2. Host pulls HIGH briefly then switches to INPUT_PULLUP immediately
  noInterrupts();
  digitalWrite(pin, HIGH);
  delayMicroseconds(25);
  pinMode(pin, INPUT_PULLUP);

  // 3. Wait for DHT11 to pull LOW (within 150 us)
  uint32_t tStart = micros();
  while (digitalRead(pin) == HIGH) {
    if (micros() - tStart > 150) {
      interrupts();
      return -2; // Sensor never pulled line LOW
    }
  }

  // 4. Measure DHT11 80us LOW response -> wait for HIGH
  tStart = micros();
  while (digitalRead(pin) == LOW) {
    if (micros() - tStart > 150) {
      interrupts();
      return -3;
    }
  }

  // 5. Measure DHT11 80us HIGH response -> wait for LOW (first bit start)
  tStart = micros();
  while (digitalRead(pin) == HIGH) {
    if (micros() - tStart > 150) {
      interrupts();
      return -3;
    }
  }

  // 6. Read 40 bits
  uint8_t data[5] = {0, 0, 0, 0, 0};
  for (int i = 0; i < 40; i++) {
    // Wait out 50us LOW prefix
    tStart = micros();
    while (digitalRead(pin) == LOW) {
      if (micros() - tStart > 120) {
        interrupts();
        return -3;
      }
    }
    // Measure HIGH pulse width (~26-28us = '0', ~70us = '1')
    uint32_t highStart = micros();
    while (digitalRead(pin) == HIGH) {
      if (micros() - highStart > 140) {
        interrupts();
        return -3;
      }
    }
    uint32_t highLen = micros() - highStart;
    data[i / 8] <<= 1;
    if (highLen > 45) {
      data[i / 8] |= 1;
    }
  }
  interrupts();

  uint8_t sum = (data[0] + data[1] + data[2] + data[3]) & 0xFF;
  if (data[4] != sum) {
    return -4;
  }

  outHumPct = (float)data[0] + ((float)data[1] * 0.1f);
  outTempC  = (float)data[2] + ((float)data[3] * 0.1f);
  return 0;
}

String classifyRainIntensity(int adc) {
  if (adc < HEAVY_RAIN_THRESHOLD)    return "HEAVY RAIN";
  if (adc < RAIN_DETECTED_THRESHOLD) return "LIGHT RAIN";
  return "DRY";
}

void setup() {
  Serial.begin(115200);
  delay(1500);
  pinMode(RAIN_AO_PIN, INPUT);
  Serial.println("======================================================");
  Serial.println("CampusFlow Test 4: Precision ESP32-S3 DHT11 & MH-RD");
  Serial.println("======================================================");
}

void loop() {
  unsigned long now = millis();

  // Check DHT11 every 2.5 seconds during diagnostics
  if (lastDhtCheckMs == 0 || (now - lastDhtCheckMs >= 2500)) {
    lastDhtCheckMs = now;
    float t = 0, h = 0;
    int rc = readDht11Direct(activeDhtPin, t, h);
    if (rc == 0) {
      latestTempC = t;
      latestHumid = h;
      dhtValid    = true;
    } else {
      // Scan neighboring pins automatically in case wire is 1 hole higher/lower!
      bool found = false;
      String diag = "";
      for (int i = 0; i < NUM_CANDIDATES; i++) {
        int p = CANDIDATE_PINS[i];
        int r2 = readDht11Direct(p, t, h);
        diag += "pin" + String(p) + "=" + String(r2) + " ";
        if (r2 == 0) {
          activeDhtPin = p;
          latestTempC  = t;
          latestHumid  = h;
          dhtValid     = true;
          found        = true;
          Serial.print(">>> [AUTO-FOUND] DHT11 responded cleanly on GPIO ");
          Serial.println(p);
          break;
        }
        delay(30);
      }
      if (!found) {
        Serial.print("[DHT11 Diag] No reply yet (codes: 0=OK, -1=StuckLow, -2=NoPowerOrPin): ");
        Serial.println(diag);
      }
    }
  }

  // Check Rain Pad every 1 second
  if (now - lastRainCheckMs >= 1000) {
    lastRainCheckMs = now;
    int rainAdc     = analogRead(RAIN_AO_PIN);
    bool isRaining  = (rainAdc < RAIN_DETECTED_THRESHOLD);
    String rainText = classifyRainIntensity(rainAdc);

    if (isRaining != wasRaining) {
      wasRaining = isRaining;
      Serial.println(isRaining
        ? ">>> [WEATHER ALERT] RAIN DETECTED! is_raining flipped to TRUE <<<"
        : "--- [WEATHER CLEAR] Pad wiped dry! is_raining reverted to FALSE ---");
    }

    Serial.print("Rain ADC: ");
    Serial.print(rainAdc);
    Serial.print(" (");
    Serial.print(rainText);
    Serial.print(", is_raining=");
    Serial.print(isRaining ? "true" : "false");
    Serial.print(") | ");

    if (dhtValid) {
      Serial.print("DHT11(pin ");
      Serial.print(activeDhtPin);
      Serial.print(") -> Temp: ");
      Serial.print(latestTempC, 1);
      Serial.print(" C | Humidity: ");
      Serial.print(latestHumid, 1);
      Serial.println(" %");
    } else {
      Serial.println("Temp/Humidity: Checking DHT11...");
    }
  }
}
