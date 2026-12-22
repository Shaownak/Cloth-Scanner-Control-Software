// Tower light bench test: type a key in Serial Monitor (115200 baud).
//   0 = green   1 = yellow   2 = red   x = all off
// Pins match the main firmware, so the wiring stays the same afterwards.
// NOTE: the main firmware uses other codes: 0 off, 1 red, 2 green, 3 yellow.

const int RED_PIN = 25;     // relay IN1
const int GREEN_PIN = 26;   // relay IN2
const int YELLOW_PIN = 27;  // relay IN3

// Most blue 4-channel relay boards switch ON when the input is LOW.
// If the lights behave inverted, change this to false.
const bool RELAY_ACTIVE_LOW = true;

const int ON_LEVEL = RELAY_ACTIVE_LOW ? LOW : HIGH;
const int OFF_LEVEL = RELAY_ACTIVE_LOW ? HIGH : LOW;

void allOff() {
  digitalWrite(RED_PIN, OFF_LEVEL);
  digitalWrite(GREEN_PIN, OFF_LEVEL);
  digitalWrite(YELLOW_PIN, OFF_LEVEL);
}

void lightOnly(int pin, const char *name) {
  allOff();
  digitalWrite(pin, ON_LEVEL);
  Serial.println(name);
}

void setup() {
  Serial.begin(115200);
  // Switch each relay off immediately after its pin becomes an output.
  for (const int pin : {RED_PIN, GREEN_PIN, YELLOW_PIN}) {
    pinMode(pin, OUTPUT);
    digitalWrite(pin, OFF_LEVEL);
  }
  Serial.println("Ready: 0 = green, 1 = yellow, 2 = red, x = off");
}

void loop() {
  if (!Serial.available()) return;
  const char key = Serial.read();
  switch (key) {
    case '0': lightOnly(GREEN_PIN, "GREEN"); break;
    case '1': lightOnly(YELLOW_PIN, "YELLOW"); break;
    case '2': lightOnly(RED_PIN, "RED"); break;
    case 'x':
    case 'X': allOff(); Serial.println("OFF"); break;
    case '\r':
    case '\n':
    case ' ': break;  // line endings from Serial Monitor
    default: Serial.println("Unknown key. Use 0, 1, 2 or x.");
  }
}
