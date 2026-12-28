// ============================================================================
// CampusFlow — Stage 1, Test 1: Board & Onboard Buzzer Bring-Up
// Board: Cytron Maker Feather AIoT S3
// Serial Monitor Baud Rate: 115200
// What this tests: USB-C upload, Serial Monitor output, and Onboard Buzzer (GPIO 12)
// ============================================================================

const int BUZZER_PIN = 12;   // Built-in piezo buzzer on Maker Feather AIoT S3
const int USER_BTN_PIN = 3;  // Built-in USER button on Maker Feather AIoT S3

void playStartupChime() {
  tone(BUZZER_PIN, 1000, 180); // 1 kHz beep for 180 ms
  delay(220);
  tone(BUZZER_PIN, 1500, 220); // 1.5 kHz beep for 220 ms
  delay(250);
  noTone(BUZZER_PIN);
}

void setup() {
  Serial.begin(115200);
  // Give USB-C Serial Monitor 2 seconds to connect after upload/reset
  delay(2000);

  pinMode(BUZZER_PIN, OUTPUT);
  pinMode(USER_BTN_PIN, INPUT_PULLUP);

  Serial.println("==========================================");
  Serial.println("CampusFlow Ready! Maker Feather AIoT S3 OK");
  Serial.println("Playing startup chime on GPIO 12...");
  Serial.println("(Tip: Press the onboard USER button [GPIO 3] anytime to beep again!)");
  Serial.println("==========================================");

  playStartupChime();
}

unsigned long lastPrintMs = 0;

void loop() {
  // Press the onboard USER button on the Feather board to replay the chime
  if (digitalRead(USER_BTN_PIN) == LOW) {
    Serial.println("USER button pressed -> Playing 1 kHz test chime!");
    tone(BUZZER_PIN, 1000, 200);
    delay(350); // simple button debounce
    noTone(BUZZER_PIN);
  }

  // Print a heartbeat every 3 seconds so you see live output even if you opened Serial Monitor late
  if (millis() - lastPrintMs >= 3000) {
    lastPrintMs = millis();
    Serial.println("CampusFlow Ready (Heartbeat OK - Board is alive)");
  }
}
