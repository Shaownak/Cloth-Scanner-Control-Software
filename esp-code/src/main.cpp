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

static const char *FIRMWARE_VERSION = "2.0.0";
// Codes match the scan API's verdict_code: 0 = good/green, 1 = repairable/yellow,
// 2 = defected/red. 3 or anything else (error, not fully checked, idle) = all lights off.
static const uint8_t CODE_GOOD = 0, CODE_REPAIRABLE = 1, CODE_DEFECTED = 2, CODE_OFF = 3;
static const uint32_t POLL_INTERVAL_MS = 400, MAX_LEASE_MS = 4500, OFFLINE_MS = 5000, SEARCH_EVERY_MS = 5000;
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
// Independent of the network: a light that is not renewed goes off within ~20 ms of its lease
// ending. This is what lets a light survive a short Wi-Fi dropout without ever getting stuck on.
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

// ---------------------------------------------------------------- controller requests
static WiFiClient connection;  // kept open between requests: fewer packets, so fewer to lose
static uint32_t lastContact = 0, lastSearch = 0;
static String commandId;

// Returns the HTTP status, or a negative number when the controller could not be reached.
static int request(const Config &to, const char *path, const String *body, String &reply) {
  static HTTPClient http;
  http.setReuse(true); http.setConnectTimeout(HTTP_TIMEOUT_MS); http.setTimeout(HTTP_TIMEOUT_MS);
  if (!http.begin(connection, to.server + path)) return -1;
  http.addHeader("Authorization", "Bearer " + to.token);
  if (body) http.addHeader("Content-Type", "application/json");
  const int status = body ? http.POST(*body) : http.GET();
  const int length = http.getSize();
  if (status > 0 && length > 0 && length <= 4096) reply = http.getString();
  http.end();
  if (status <= 0 || length > 4096) connection.stop();
  return status;
}
static int fetchCommand(const Config &to, String &reply) {
  return request(to, ("/api/device/command?device_id=" + to.device).c_str(), nullptr, reply);
}

// ---------------------------------------------------------------- finding the controller
static String proofFor(const Config &to, const String &nonce, int port) {
  const String text = "cloth-controller|" + nonce + "|" + to.device + "|" + String(port);
  uint8_t digest[32]; char hex[65];
  mbedtls_md_hmac(mbedtls_md_info_from_type(MBEDTLS_MD_SHA256), reinterpret_cast<const uint8_t *>(to.token.c_str()), to.token.length(),
                  reinterpret_cast<const uint8_t *>(text.c_str()), text.length(), digest);
  for (int i = 0; i < 32; i++) snprintf(hex + i * 2, 3, "%02x", digest[i]);
  return String(hex);
}
// Asks the local network where the controller is, for when the computer's address changed.
// Only a reply signed with this board's own key counts, so the key is never sent to a stranger.
static bool findController(const Config &to, String &server) {
  const int colon = to.server.lastIndexOf(':');
  const int port = colon > 6 ? to.server.substring(colon + 1).toInt() : 80;
  char nonce[33];
  for (int i = 0; i < 4; i++) snprintf(nonce + i * 8, 9, "%08x", static_cast<unsigned>(esp_random()));
  JsonDocument ask; ask["find"] = "cloth-controller"; ask["device"] = to.device; ask["nonce"] = nonce;
  String text; serializeJson(ask, text);
  WiFiUDP udp; if (!udp.begin(49152 + esp_random() % 16000)) return false;
  bool found = false;
  for (int attempt = 0; attempt < 3 && !found; attempt++) {
    udp.beginPacket(WiFi.broadcastIP(), port); udp.print(text); udp.endPacket();
    for (const uint32_t started = millis(); millis() - started < 400 && !found; delay(10)) {
      if (udp.parsePacket() <= 0) continue;
      char buffer[301]; const int size = udp.read(buffer, 300); buffer[size > 0 ? size : 0] = 0;
      JsonDocument reply;
      if (deserializeJson(reply, buffer) || !reply["port"].is<int>() || !reply["proof"].is<const char *>()) continue;
      const int answered = reply["port"];
      if (proofFor(to, nonce, answered) != reply["proof"].as<String>()) continue;
      server = "http://" + udp.remoteIP().toString() + ":" + String(answered); found = true;
    }
  }
  udp.stop(); return found;
}

// ---------------------------------------------------------------- normal operation
enum class Poll { Ok, Unreachable, Refused };
static Poll pollCommand() {
  const uint32_t started = millis(); String body;
  const int status = fetchCommand(config, body);
  if (status <= 0) return Poll::Unreachable;
  JsonDocument doc;
  if (status != 200 || deserializeJson(doc, body) || !doc["command_id"].is<const char *>() || !doc["status_code"].is<int>() ||
      !doc["status"].is<const char *>() || !doc["lease_ms"].is<uint32_t>()) return Poll::Refused;
  const int code = doc["status_code"]; const uint32_t lease = doc["lease_ms"]; const String id = doc["command_id"].as<String>();
  if (code < CODE_GOOD || code > CODE_OFF || !id.length() || id.length() > 80 ||
      doc["status"].as<String>() != statusName(code) || !lease || lease > MAX_LEASE_MS) return Poll::Refused;
  const uint32_t elapsed = millis() - started;
  if (elapsed >= lease) return Poll::Unreachable;
  if (id != commandId) Serial.printf("Command %s: %s\n", id.c_str(), statusName(code));
  commandId = id; applyOutput(static_cast<uint8_t>(code), lease - elapsed);
  return Poll::Ok;
}
static int reportOutput() {
  JsonDocument doc; String body, reply;
  doc["device_id"] = config.device; doc["command_id"] = commandId; doc["output"] = statusName(currentOutput());
  doc["uptime_ms"] = millis(); doc["rssi"] = WiFi.RSSI(); doc["firmware"] = FIRMWARE_VERSION;
  serializeJson(doc, body);
  return request(config, "/api/device/report", &body, reply);
}
static void work() {
  static uint32_t lastPoll = 0, lastReconnect = 0;
  static bool addressChanged = false;
  if (WiFi.status() != WL_CONNECTED) {
    if (millis() - lastReconnect >= 10000) { lastReconnect = millis(); WiFi.reconnect(); Serial.println("Reconnecting to Wi-Fi."); }
    return;
  }
  if (millis() - lastPoll < POLL_INTERVAL_MS) return;
  lastPoll = millis();
  switch (pollCommand()) {
    case Poll::Ok: {
      lastContact = millis();
      if (addressChanged) { addressChanged = false; saveConfig(); }  // only once it is known to work
      if (const int status = reportOutput(); status > 0 && status != 200) forceOff();
      break;
    }
    case Poll::Refused:  // the controller answered, but not with a light to show
      forceOff(); reportOutput(); break;
    case Poll::Unreachable:  // a short dropout: the light keeps the rest of its lease
      if (millis() - lastContact >= OFFLINE_MS && millis() - lastSearch >= SEARCH_EVERY_MS) {
        String server;
        if (findController(config, server) && server != config.server) {
          Serial.printf("Controller found at %s\n", server.c_str());
          config.server = server; connection.stop(); addressChanged = true;
        }
        lastSearch = millis();
      }
  }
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
  WiFi.mode(WIFI_STA); WiFi.setSleep(false);  // power saving delays and drops packets, which pauses the line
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
  String body; int status = -1;
  for (int attempt = 0; attempt < 3 && status <= 0; attempt++) status = fetchCommand(with, body);
  if (status <= 0) {
    String server;
    if (!findController(with, server)) return "controller_unreachable";
    with.server = server; connection.stop();
    for (int attempt = 0; attempt < 3 && status <= 0; attempt++) status = fetchCommand(with, body);
  }
  return status == 200 ? nullptr : status <= 0 ? "controller_unreachable" : "controller_refused";
}
static void runSetup(JsonVariantConst input) {
  JsonDocument result; result["evt"] = "result"; result["ok"] = false;
  Config next; const char *error = nullptr;
  if (!readConfig(input, next)) { result["error"] = "invalid"; reply(result); return; }
  forceOff(); connection.stop();
  replyStage("joining"); error = joinWifi(next);
  if (!error) { replyStage("reaching"); error = reachController(next); }
  if (!error) {
    const Config previous = config; const bool hadPrevious = previous.ready();
    useConfig(next);
    if (!saveConfig()) { error = "not_saved"; if (hadPrevious) useConfig(previous); }
  }
  if (error) {
    result["error"] = error; result["kept_previous"] = config.ready();
    connection.stop(); restartRadio();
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
