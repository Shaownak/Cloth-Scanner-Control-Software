// Tower light firmware, the same file for every table. It contains no Wi-Fi details or keys:
// the dashboard's Device & setup page sends those over USB and the board keeps them in its
// own memory (NVS). After that the board only needs power.
//
// USB setup protocol, 115200 baud, one JSON object per line. Replies start with '@':
//   {"cmd":"hello"}      -> @{"evt":"hello","app":"cloth-table","firmware":...,"configured":...}
//   {"cmd":"scan"}       -> @{"evt":"networks","list":[{"ssid","rssi","locked"}]}
//   {"cmd":"setup",...}  -> @{"evt":"stage",...} then @{"evt":"result","ok":...,"error":...}
// New settings are tested first and saved only if they work. Passwords and keys are never sent back.
#include <Arduino.h>
#include <WiFi.h>
#include <WiFiUdp.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <Preferences.h>
#include <esp_random.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/semphr.h>
#include <mbedtls/md.h>

static const char *FIRMWARE_VERSION = "2.1.0";
// Codes match the scan API's verdict_code: 0 = good/green, 1 = repairable/yellow,
// 2 = defected/red. 3 or anything else (error, not fully checked, idle) = all lights off.
static const uint8_t CODE_GOOD = 0, CODE_REPAIRABLE = 1, CODE_DEFECTED = 2, CODE_OFF = 3;
// How often to tell the controller this board's state: normally, and while no answer arrives.
static const uint32_t SEND_EVERY_MS = 250, RETRY_EVERY_MS = 120, NO_ANSWER_MS = 1000;
static const uint32_t SEARCH_AFTER_MS = 3000, SEARCH_EVERY_MS = 1000, MAX_LEASE_MS = 600000;
static const int HTTP_TIMEOUT_MS = 1500;
static const uint8_t OUTPUT_PINS[] = {4, 13, 14, 16, 17, 18, 19, 21, 22, 23, 25, 26, 27, 32, 33};

struct Config {
  String ssid, password, server, device, token;
  uint8_t red = 25, green = 26, yellow = 27;
  bool activeLow = true;
  bool ready() const { return ssid.length() && server.startsWith("http://") && device.length() && token.length() >= 24; }
};
static Config config;
static Preferences memory;

// ---------------------------------------------------------------- lights
static SemaphoreHandle_t outputMutex;  // guards the pins, outputCode and leaseDeadline
static bool pinsReady = false;         // an unconfigured board leaves its pins untouched
static uint8_t outputCode = CODE_OFF;
static uint32_t leaseDeadline = 0;

static int inactiveLevel() { return config.activeLow ? HIGH : LOW; }
static int activeLevel() { return config.activeLow ? LOW : HIGH; }
static const char *statusName(uint8_t code) {
  switch (code) { case CODE_GOOD: return "good"; case CODE_REPAIRABLE: return "repairable"; case CODE_DEFECTED: return "defected"; default: return "off"; }
}
// Caller holds outputMutex. Clear every output before energizing a different lamp.
static void writeOutput(uint8_t code) {
  outputCode = code;
  if (!pinsReady) return;
  for (const int pin : {config.red, config.green, config.yellow}) digitalWrite(pin, inactiveLevel());
  if (code == CODE_DEFECTED) digitalWrite(config.red, activeLevel());
  else if (code == CODE_GOOD) digitalWrite(config.green, activeLevel());
  else if (code == CODE_REPAIRABLE) digitalWrite(config.yellow, activeLevel());
}
static void applyOutput(uint8_t code, uint32_t lease) {
  xSemaphoreTake(outputMutex, portMAX_DELAY);
  if (outputCode != code) writeOutput(code);
  leaseDeadline = millis() + lease;
  xSemaphoreGive(outputMutex);
}
static void forceOff() { applyOutput(CODE_OFF, 0); }
static uint8_t currentOutput() {
  xSemaphoreTake(outputMutex, portMAX_DELAY);
  const uint8_t result = outputCode;
  xSemaphoreGive(outputMutex); return result;
}
// Independent of the network: a light goes off within ~20 ms of its lease ending. The controller
// sets the lease: a light that waits for the operator outlasts a Wi-Fi dropout, but not the
// controller being gone for ten minutes. Any other light ends after its display time.
static void outputWatchdog(void *) {
  for (;;) {
    xSemaphoreTake(outputMutex, portMAX_DELAY);
    if (outputCode != CODE_OFF && static_cast<int32_t>(millis() - leaseDeadline) >= 0) writeOutput(CODE_OFF);
    xSemaphoreGive(outputMutex);
    vTaskDelay(pdMS_TO_TICKS(20));
  }
}
static void useConfig(const Config &next) {
  xSemaphoreTake(outputMutex, portMAX_DELAY);
  if (pinsReady) {
    writeOutput(CODE_OFF);
    for (const int pin : {config.red, config.green, config.yellow}) pinMode(pin, INPUT);
  }
  config = next;
  // Preload the inactive level before changing a pin to output mode. ESP32 core 3.x
  // ignores writes before pinMode, so set the level again immediately afterwards.
  for (const int pin : {config.red, config.green, config.yellow}) {
    digitalWrite(pin, inactiveLevel()); pinMode(pin, OUTPUT); digitalWrite(pin, inactiveLevel());
  }
  pinsReady = true;
  xSemaphoreGive(outputMutex);
}

// ---------------------------------------------------------------- saved settings
static bool pinAllowed(int pin) {
  for (const uint8_t allowed : OUTPUT_PINS) if (pin == allowed) return true;
  return false;
}
static bool readConfig(JsonVariantConst doc, Config &out) {
  for (const char *key : {"ssid", "password", "server", "device", "token"}) if (!doc[key].is<const char *>()) return false;
  for (const char *key : {"red", "green", "yellow"}) if (!doc[key].is<int>() || !pinAllowed(doc[key].as<int>())) return false;
  if (!doc["active_low"].is<bool>()) return false;
  out.ssid = doc["ssid"].as<String>(); out.password = doc["password"].as<String>(); out.server = doc["server"].as<String>();
  out.device = doc["device"].as<String>(); out.token = doc["token"].as<String>();
  out.red = doc["red"]; out.green = doc["green"]; out.yellow = doc["yellow"]; out.activeLow = doc["active_low"];
  while (out.server.endsWith("/")) out.server.remove(out.server.length() - 1);
  return out.ready() && out.ssid.length() <= 32 && out.password.length() <= 63 &&
         out.red != out.green && out.red != out.yellow && out.green != out.yellow;
}
// One value, so a power cut while saving leaves either the old or the new settings, never a mix.
static bool saveConfig() {
  JsonDocument doc;
  doc["ssid"] = config.ssid; doc["password"] = config.password; doc["server"] = config.server;
  doc["device"] = config.device; doc["token"] = config.token;
  doc["red"] = config.red; doc["green"] = config.green; doc["yellow"] = config.yellow; doc["active_low"] = config.activeLow;
  String text; serializeJson(doc, text);
  return memory.putString("config", text) == text.length();
}
static bool loadConfig() {
  const String text = memory.isKey("config") ? memory.getString("config") : String();
  JsonDocument doc; Config saved;
  if (!text.length() || deserializeJson(doc, text) || !readConfig(doc.as<JsonVariantConst>(), saved)) return false;
  useConfig(saved); return true;
}

// ---------------------------------------------------------------- messages to and from the controller
// Small signed UDP messages, repeated until answered. On weak Wi-Fi a lost one costs a fraction of
// a second; with a request over TCP it cost the whole connection. The format is in docs/PROTOCOL.md.
static WiFiUDP udp;
static char bootId[17];               // tells this run of the board from earlier ones
static uint32_t sequence = 0;         // number of the last message sent
static uint32_t answered = 0;         // the newest of them the controller has answered
static uint32_t controllerNumber = 0; // the controller's own number on that answer
static String controllerId;           // tells this run of the controller from earlier ones
static String commandId;
static uint32_t lastContact = 0;

static void openLink() { udp.stop(); udp.begin(49152 + esp_random() % 16000); }
static String signature(const String &key, const char *from, const char *text) {
  const String signedText = String(from) + "|" + text;
  uint8_t digest[32]; char hex[65];
  mbedtls_md_hmac(mbedtls_md_info_from_type(MBEDTLS_MD_SHA256), reinterpret_cast<const uint8_t *>(key.c_str()), key.length(),
                  reinterpret_cast<const uint8_t *>(signedText.c_str()), signedText.length(), digest);
  for (int i = 0; i < 32; i++) snprintf(hex + i * 2, 3, "%02x", digest[i]);
  return String(hex);
}
static bool splitServer(const String &server, IPAddress &address, uint16_t &port) {
  static String knownName; static IPAddress knownAddress; static uint32_t lastLookup = 0;
  String host = server.substring(7);  // after http://
  const int colon = host.lastIndexOf(':');
  port = colon > 0 ? host.substring(colon + 1).toInt() : 80;
  if (colon > 0) host = host.substring(0, colon);
  if (address.fromString(host.c_str())) return true;
  if (host != knownName) {  // a name instead of an address: look it up, but not on every message
    if (lastLookup && millis() - lastLookup < 5000) return false;
    lastLookup = millis();
    if (!WiFi.hostByName(host.c_str(), knownAddress)) return false;
    knownName = host;
  }
  address = knownAddress; return true;
}
static void sendTo(const IPAddress &address, uint16_t port, const String &packet) {
  if (udp.beginPacket(address, port)) { udp.print(packet); udp.endPacket(); }
}
// `search` also asks the whole local network, for when the computer's address changed. Nothing
// secret is in a message, and only a controller that has this board's key can answer it.
static void sendState(const Config &to, bool testing, bool search) {
  JsonDocument doc; String text; IPAddress address; uint16_t port;
  doc["d"] = to.device; doc["b"] = bootId; doc["n"] = ++sequence; doc["c"] = controllerId;
  doc["id"] = commandId; doc["o"] = statusName(currentOutput());
  doc["u"] = millis(); doc["r"] = WiFi.RSSI(); doc["f"] = FIRMWARE_VERSION;
  if (testing) doc["t"] = 1;
  serializeJson(doc, text);
  const String packet = signature(to.token, "board", text.c_str()) + text;
  if (splitServer(to.server, address, port)) sendTo(address, port, packet);
  if (search) sendTo(WiFi.broadcastIP(), port, packet);
}
enum class Heard { Nothing, Contact, Command };
// Reads one message. `Contact` is the controller introducing itself after either side restarted.
static Heard receive(const Config &from, JsonDocument &doc) {
  char buffer[513];
  if (udp.parsePacket() <= 0) return Heard::Nothing;
  const int size = udp.read(buffer, sizeof(buffer) - 1); udp.flush();
  if (size < 66) return Heard::Nothing;
  buffer[size] = 0;
  const String expected = signature(from.token, "controller", buffer + 64);
  uint8_t different = 0;
  for (int i = 0; i < 64; i++) different |= expected[i] ^ buffer[i];
  if (different || deserializeJson(doc, static_cast<const char *>(buffer + 64))) return Heard::Nothing;
  if (!doc["b"].is<const char *>() || strcmp(doc["b"].as<const char *>(), bootId) || !doc["c"].is<const char *>() ||
      !doc["a"].is<uint32_t>() || !doc["n"].is<uint32_t>()) return Heard::Nothing;
  const uint32_t answers = doc["a"], number = doc["n"]; const String id = doc["c"].as<String>();
  // Only answers to this run count, and only in order. A recorded or delayed one is ignored.
  if (answers > sequence || answers < answered || (id == controllerId ? number <= controllerNumber : answers <= answered)) return Heard::Nothing;
  answered = answers; controllerNumber = number; controllerId = id;
  return doc["id"].is<const char *>() ? Heard::Command : Heard::Contact;
}
// The address the last message came from, if it is not the one in use. Empty otherwise.
static String otherSender(const Config &with) {
  IPAddress address; uint16_t port;
  if (splitServer(with.server, address, port) && address == udp.remoteIP() && port == udp.remotePort()) return String();
  return "http://" + udp.remoteIP().toString() + ":" + String(udp.remotePort());
}

// ---------------------------------------------------------------- normal operation
static void obey(JsonDocument &doc) {
  const int code = doc["s"] | -1; const uint32_t lease = doc["l"] | 0u; const String id = doc["id"].as<String>();
  if (code < CODE_GOOD || code > CODE_OFF || !id.length() || id.length() > 80 || !lease || lease > MAX_LEASE_MS) { forceOff(); return; }
  if (id != commandId) Serial.printf("Command %s: %s\n", id.c_str(), statusName(code));
  commandId = id; applyOutput(static_cast<uint8_t>(code), lease);
}
static void work() {
  static uint32_t lastSent = 0, lastSearch = 0, lastReconnect = 0;
  static bool joined = false, answerNow = false;
  if (WiFi.status() != WL_CONNECTED) {
    joined = false;
    if (millis() - lastReconnect >= 10000) { lastReconnect = millis(); WiFi.reconnect(); Serial.println("Reconnecting to Wi-Fi."); }
    return;
  }
  if (!joined) { joined = true; openLink(); }
  for (int i = 0; i < 8; i++) {
    JsonDocument doc; const Heard heard = receive(config, doc);
    if (heard == Heard::Nothing) break;
    if (millis() - lastContact >= SEARCH_AFTER_MS) {
      const String found = otherSender(config);
      if (found.length()) { Serial.printf("Controller found at %s\n", found.c_str()); config.server = found; saveConfig(); }
    }
    lastContact = millis();
    if (heard == Heard::Command) obey(doc);
    // "w": the controller is waiting for the confirmation, so do not leave it for the next regular message.
    answerNow = answerNow || heard == Heard::Contact || (doc["w"] | 0) == 1;
  }
  const uint32_t now = millis(), silent = now - lastContact;
  if (now - lastSent < (answerNow ? 30 : silent > NO_ANSWER_MS ? RETRY_EVERY_MS : SEND_EVERY_MS)) return;
  const bool search = silent >= SEARCH_AFTER_MS && now - lastSearch >= SEARCH_EVERY_MS;
  lastSent = now; answerNow = false; if (search) lastSearch = now;
  sendState(config, false, search);
}

// ---------------------------------------------------------------- USB setup
static volatile uint8_t joinReason = 0;
static void reply(JsonDocument &doc) { Serial.print('@'); serializeJson(doc, Serial); Serial.println(); }
static void replyStage(const char *stage) { JsonDocument doc; doc["evt"] = "stage"; doc["stage"] = stage; reply(doc); }

// Switches the radio off and on. WiFi.disconnect() does not cancel a join that is still running,
// so a board that was just restarted could join its saved network in the middle of a test of
// new details and make wrong details look right.
static void restartRadio() {
  WiFi.setAutoReconnect(false); WiFi.mode(WIFI_OFF); delay(100);
  WiFi.mode(WIFI_STA); WiFi.setSleep(false);  // power saving delays and drops packets
  // With several access points under one name, take the strongest instead of the first one heard.
  WiFi.setScanMethod(WIFI_ALL_CHANNEL_SCAN); WiFi.setSortMethod(WIFI_CONNECT_AP_BY_SIGNAL);
  delay(100); joinReason = 0;
}
static void startWifi(const Config &with) {
  WiFi.setAutoReconnect(true);
  WiFi.begin(with.ssid.c_str(), with.password.length() ? with.password.c_str() : nullptr);
}
// Returns nullptr once connected, otherwise why not. Each reason must be seen more than once,
// because a missed beacon or handshake also happens with the right details. Hidden networks are
// missed most often, and one that refused a password certainly exists.
static const char *joinWifi(const Config &with) {
  int missing = 0, refused = 0;
  for (const uint32_t started = millis(); millis() - started < 30000;) {
    restartRadio();
    WiFi.begin(with.ssid.c_str(), with.password.length() ? with.password.c_str() : nullptr);
    for (const uint32_t attempt = millis(); millis() - attempt < 12000 && !joinReason; delay(20))
      if (WiFi.status() == WL_CONNECTED && WiFi.SSID() == with.ssid) return nullptr;
    switch (joinReason) {
      case WIFI_REASON_NO_AP_FOUND: missing++; break;
      case WIFI_REASON_AUTH_EXPIRE: case WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT: case WIFI_REASON_AUTH_FAIL: case WIFI_REASON_HANDSHAKE_TIMEOUT:
      case 210: case 211:  // the network needs a password, or a different security type
        refused++; break;
    }
    if (missing >= 3 && !refused) return "wifi_not_found";
    if (refused >= 2) return "wifi_password";
  }
  return refused ? "wifi_password" : missing ? "wifi_not_found" : "wifi_timeout";
}
static const char *reachController(Config &with) {
  openLink();
  for (const uint32_t started = millis(); millis() - started < 10000;) {
    sendState(with, true, true);
    for (const uint32_t sent = millis(); millis() - sent < RETRY_EVERY_MS; delay(5)) {
      JsonDocument doc; const Heard heard = receive(with, doc);
      if (heard == Heard::Contact) break;  // now send again, with the controller's ID
      if (heard != Heard::Command) continue;
      const String found = otherSender(with);
      if (found.length()) with.server = found;
      return nullptr;
    }
  }
  // No answer. A controller that does not accept the key stays silent, so ask once in a way that says why.
  WiFiClient connection; HTTPClient http;
  http.setConnectTimeout(HTTP_TIMEOUT_MS); http.setTimeout(HTTP_TIMEOUT_MS);
  if (!http.begin(connection, with.server + "/api/device/command?device_id=" + with.device)) return "controller_unreachable";
  http.addHeader("Authorization", "Bearer " + with.token);
  const int status = http.GET(); http.end();
  return status == 401 || status == 403 ? "controller_refused" : "controller_unreachable";
}
static void runSetup(JsonVariantConst input) {
  JsonDocument result; result["evt"] = "result"; result["ok"] = false;
  Config next; const char *error = nullptr;
  if (!readConfig(input, next)) { result["error"] = "invalid"; reply(result); return; }
  forceOff();
  replyStage("joining"); error = joinWifi(next);
  if (!error) { replyStage("reaching"); error = reachController(next); }
  if (!error) {
    const Config previous = config; const bool hadPrevious = previous.ready();
    useConfig(next);
    if (!saveConfig()) { error = "not_saved"; if (hadPrevious) useConfig(previous); }
  }
  if (error) {
    result["error"] = error; result["kept_previous"] = config.ready();
    restartRadio();
    if (config.ready()) startWifi(config);
  } else {
    WiFi.setAutoReconnect(true); lastContact = millis();
    result["ok"] = true; result["ip"] = WiFi.localIP().toString(); result["rssi"] = WiFi.RSSI(); result["server"] = config.server;
  }
  reply(result);
}
static void sendHello() {
  JsonDocument doc; char chip[13]; const uint64_t mac = ESP.getEfuseMac();  // first byte lowest
  for (int i = 0; i < 6; i++) snprintf(chip + i * 2, 3, "%02x", static_cast<unsigned>(mac >> (8 * i)) & 0xff);
  doc["evt"] = "hello"; doc["app"] = "cloth-table"; doc["firmware"] = FIRMWARE_VERSION; doc["chip"] = chip;
  doc["uptime_ms"] = millis(); doc["configured"] = config.ready(); doc["ssid"] = config.ssid;
  doc["red"] = config.red; doc["green"] = config.green; doc["yellow"] = config.yellow; doc["active_low"] = config.activeLow;
  reply(doc);
}
static void sendNetworks() {
  JsonDocument doc; doc["evt"] = "networks"; JsonArray list = doc["list"].to<JsonArray>();
  const bool wasConnected = WiFi.status() == WL_CONNECTED;
  if (!wasConnected) restartRadio();  // a scan fails while joining
  int count = WiFi.scanNetworks();
  for (int attempt = 0; attempt < 6 && count <= 0; attempt++) { delay(500); count = WiFi.scanNetworks(); }  // refused while Wi-Fi is still busy
  for (int i = 0; i < count && list.size() < 20; i++) {  // strongest first
    const String name = WiFi.SSID(i); bool seen = !name.length();
    for (JsonVariant item : list) seen = seen || item["ssid"].as<String>() == name;
    if (seen) continue;
    JsonObject item = list.add<JsonObject>();
    item["ssid"] = name; item["rssi"] = WiFi.RSSI(i); item["locked"] = WiFi.encryptionType(i) != WIFI_AUTH_OPEN;
  }
  WiFi.scanDelete();
  if (!wasConnected && config.ready()) startWifi(config);
  reply(doc);
}
static void readUsb() {
  static String line; static bool tooLong = false;
  while (Serial.available()) {
    const char c = static_cast<char>(Serial.read());
    if (c != '\n') { if (line.length() < 1000) line += c; else tooLong = true; continue; }
    JsonDocument doc; const bool ok = !tooLong && !deserializeJson(doc, line);
    line = ""; tooLong = false;
    if (!ok) continue;
    const String command = doc["cmd"] | "";
    if (command == "hello") sendHello();
    else if (command == "scan") sendNetworks();
    else if (command == "setup") runSetup(doc.as<JsonVariantConst>());
  }
}

void setup() {
  Serial.setRxBufferSize(1024); Serial.begin(115200);
  outputMutex = xSemaphoreCreateMutex();
  if (!outputMutex || xTaskCreate(outputWatchdog, "lamp-watchdog", 2048, nullptr, 2, nullptr) != pdPASS) {
    Serial.println("Cannot create output watchdog. Outputs remain off.");
    for (;;) delay(1000);
  }
  memory.begin("cloth-table");
  const bool configured = loadConfig();  // also switches every lamp off
  WiFi.persistent(false); restartRadio();
  // After the radio is on: only then are the random numbers unpredictable.
  snprintf(bootId, sizeof(bootId), "%08x%08x", static_cast<unsigned>(esp_random()), static_cast<unsigned>(esp_random()));
  WiFi.onEvent([](arduino_event_id_t, arduino_event_info_t info) { joinReason = info.wifi_sta_disconnected.reason; },
               ARDUINO_EVENT_WIFI_STA_DISCONNECTED);
  if (configured) startWifi(config);
  Serial.printf("Cloth table light %s. %s\n", FIRMWARE_VERSION, configured ? "Joining the saved Wi-Fi." : "Waiting for setup over USB.");
}
void loop() {
  readUsb();
  if (config.ready()) work();
  delay(10);
}
