// Tower light over USB: no Wi-Fi, no libraries and no settings file.
// Upload this sketch, close Serial Monitor, then run on the computer:
//   python3 scripts/usb_esp.py      (Windows: python scripts\usb_esp.py)
//
// The computer sends one code per line, several times a second:
//   0 = good/green   1 = repairable/yellow   2 = defected/red   3 = all off
// The board answers "OK <code> <version> <uptime ms>" after switching the lights.
// If the computer goes quiet for LEASE_MS, all lights turn off.
//
// Bench test: in Serial Monitor (115200 baud, "New Line"), send 0, 1, 2 or 3.
// The light goes off again after LEASE_MS.

const int RED_PIN = 25;     // relay IN1
const int GREEN_PIN = 26;   // relay IN2
const int YELLOW_PIN = 27;  // relay IN3

// Most blue 4-channel relay boards switch ON when the input is LOW.
// If the lights behave inverted, change this to false.
const bool RELAY_ACTIVE_LOW = true;

const unsigned long LEASE_MS = 3000;
const char *VERSION = "USB-1.1.0";
const char GOOD = '0', REPAIRABLE = '1', DEFECTED = '2', ALL_OFF = '3';

const int ON_LEVEL = RELAY_ACTIVE_LOW ? LOW : HIGH;
const int OFF_LEVEL = RELAY_ACTIVE_LOW ? HIGH : LOW;

char current = ALL_OFF;
unsigned long lastCommand = 0;
char line[8];
unsigned int length = 0;

void show(char code) {
  if (code == current) return;
  // Clear every light before switching on a different one.
  digitalWrite(RED_PIN, OFF_LEVEL);
  digitalWrite(GREEN_PIN, OFF_LEVEL);
  digitalWrite(YELLOW_PIN, OFF_LEVEL);
  if (code == GOOD) digitalWrite(GREEN_PIN, ON_LEVEL);
  else if (code == REPAIRABLE) digitalWrite(YELLOW_PIN, ON_LEVEL);
  else if (code == DEFECTED) digitalWrite(RED_PIN, ON_LEVEL);
  current = code;
}

void handleLine() {
  // Only a line of exactly one valid code changes the lights.
  if (length == 1 && line[0] >= GOOD && line[0] <= ALL_OFF) {
    show(line[0]);
    lastCommand = millis();
    Serial.print("OK ");
    Serial.print(current);
    Serial.print(" ");
    Serial.print(VERSION);
    Serial.print(" ");
    Serial.println(millis());
  } else if (length > 0) {
    Serial.println("ERR use 0, 1, 2 or 3");
  }
  length = 0;
}

void setup() {
  // Switch each relay off immediately after its pin becomes an output.
  for (const int pin : {RED_PIN, GREEN_PIN, YELLOW_PIN}) {
    digitalWrite(pin, OFF_LEVEL);
    pinMode(pin, OUTPUT);
    digitalWrite(pin, OFF_LEVEL);
  }
  Serial.begin(115200);
  Serial.println("Tower light ready");
}

void loop() {
  while (Serial.available()) {
    const char next = Serial.read();
    if (next == '\n' || next == '\r') handleLine();
    else if (length < sizeof(line)) line[length++] = next;  // a longer line is refused as a whole
  }
  if (current != ALL_OFF && millis() - lastCommand >= LEASE_MS) show(ALL_OFF);
}
