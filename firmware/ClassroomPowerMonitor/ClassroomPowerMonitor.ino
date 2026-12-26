/*
  ระบบตรวจเช็คการเปิด-ปิดโปรเจกเตอร์และเครื่องเสียงในห้องเรียน
  โรงเรียนเบญจมราชรังสฤษฎิ์ ๒

  บอร์ด   : ESP32 DevKit V1 (ESP32-WROOM-32)
  เซนเซอร์ : SCT-013-005 (5A : 1V) 2 ตัว คล้องสาย L ของโปรเจกเตอร์ และของเครื่องเสียง
  หลักการ : วัดกระแสที่เครื่องกินอยู่ ถ้าเกินเกณฑ์ = เปิด แล้วส่งสถานะขึ้น Google Apps Script

  * เฟิร์มแวร์ตัวเดียวใช้ได้ทั้ง 51 ห้อง — ระบบแยกห้องด้วย MAC address ของบอร์ด
    พอบอร์ดส่งข้อมูลครั้งแรก จะมีแถวใหม่โผล่ในชีต Devices ให้ไปพิมพ์ชื่อห้องเอง
  * เปิด Serial Monitor (115200) เพื่อดูค่ากระแสจริงตอนปรับเกณฑ์ TH_PROJ / TH_AMP
  * v1.1: รองรับแบตเตอรี่สำรอง (โมดูล mini UPS 5V + 18650) — ถ้าคัตเอาต์ถูกปิด บอร์ดยังมีไฟจากแบต
    ตรวจว่าไฟจากอะแดปเตอร์หายทางขา PIN_MAINS แล้วส่ง "ไฟถูกตัด" ก่อนเข้าโหมดหลับ (deep sleep)
    พอเปิดคัตเอาต์ ไฟกลับมา บอร์ดตื่นเองแล้วทำงานต่อ
*/

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include "esp_sleep.h"

// ======================= ตั้งค่า =======================
const char* WIFI_SSID  = "ใส่ชื่อ-WiFi";
const char* WIFI_PASS  = "ใส่รหัส-WiFi";
const char* SCRIPT_URL = "https://script.google.com/macros/s/ใส่_DEPLOYMENT_ID/exec";
const char* DEVICE_KEY = "CHANGE-ME";    // เปลี่ยนเป็นรหัสของโรงเรียน (ห้าม commit ค่าจริง) ต้องตรงกับ CONFIG.DEVICE_KEY ใน Code.gs (ใช้แค่ a-z 0-9 -)
const char* FW_VERSION = "1.2";

const int PIN_PROJ = 34;   // ขา ADC1 (ใช้พร้อม WiFi ได้) — CT ของโปรเจกเตอร์
const int PIN_AMP  = 35;   // ขา ADC1 — CT ของเครื่องเสียง

// ---- แบตเตอรี่สำรอง / ตรวจคัตเอาต์ ----
// ต่อ 5V จากอะแดปเตอร์ (ก่อนเข้าโมดูล UPS) ผ่านตัวแบ่งแรงดัน 10k/20k เข้าขานี้ — มีไฟ = HIGH, คัตเอาต์ปิด = LOW
// ขานี้ต้องเป็นขา RTC (GPIO 32/33/25/26/27...) เพื่อใช้ปลุกบอร์ดจาก deep sleep
const bool USE_MAINS_SENSE = false;   // ห้องที่ไม่ได้ใส่แบต หรือดึงไฟเลี้ยงจากก่อนคัตเอาต์ ให้ใส่ false
const int  PIN_MAINS       = 33;
const unsigned long MAINS_LOST_MS        = 1500;    // ไฟหายต่อเนื่องเกินนี้ = คัตเอาต์ถูกปิด (กันไฟกระพริบ)
const unsigned long POWER_LOST_REPORT_MS = 90000;   // ใช้แบตพยายามส่งรายงานได้นานสุด 90 วินาที แล้วหลับ

const float CT_AMPS_PER_VOLT = 5.0;   // SCT-013-005 = 5 A ต่อ 1 V  (ถ้าใช้ -010 ให้ใส่ 10.0)

// เกณฑ์ "เปิด" หน่วยแอมป์ — ปรับตามค่าที่เห็นใน Serial Monitor ตอนเปิด/ปิดเครื่องจริง
// โปรเจกเตอร์ทั่วไปเปิดแล้วกิน ~1-1.5 A, standby ~0.01 A
// แอมป์/มิกเซอร์เปิดเฉย ๆ กิน ~0.1-0.3 A
const float TH_PROJ     = 0.30;
const float TH_AMP      = 0.08;
const float NOISE_FLOOR = 0.02;   // ค่าที่ต่ำกว่านี้ถือว่าเป็น 0 (สัญญาณรบกวน)

const unsigned long READ_EVERY_MS      = 5000;                 // อ่านค่าทุก 5 วินาที
const unsigned long HEARTBEAT_EVERY_MS = 1UL * 60UL * 1000UL;  // รายงานว่ายังออนไลน์ทุก 1 นาที (เงียบเกิน 3 นาที = คัตเอาต์ปิด)
const unsigned long RETRY_EVERY_MS     = 10000;                // ส่งไม่สำเร็จ ลองใหม่ทุก 10 วินาที
const unsigned long WIFI_RESTART_MS    = 10UL * 60UL * 1000UL; // หลุด WiFi นานเกิน 10 นาที → รีสตาร์ทบอร์ด
const int           STABLE_READS       = 3;                    // ต้องเห็นสถานะใหม่ติดกัน 3 ครั้ง (~15 วิ) จึงนับว่าเปลี่ยน
// ======================================================

struct Channel {
  const char* label;
  int   pin;
  float threshold;
  bool  state;
  int   pending;
  float amps;
};

Channel proj = {"โปรเจกเตอร์", PIN_PROJ, TH_PROJ, false, 0, 0};
Channel amp  = {"เครื่องเสียง", PIN_AMP,  TH_AMP,  false, 0, 0};

String deviceId;
bool   needReport   = true;
String reportReason = "boot";
unsigned long lastRead = 0, lastReport = 0, lastAttempt = 0, wifiLostAt = 0, lastReconnect = 0, mainsLowSince = 0;

bool mainsPresent() { return !USE_MAINS_SENSE || digitalRead(PIN_MAINS) == HIGH; }

// วัดกระแส RMS: เก็บตัวอย่าง ~0.25 วินาที (ราว 12 ลูกคลื่นของไฟ 50 Hz) แล้วหาค่าเบี่ยงเบนจากค่าเฉลี่ย
float readAmps(int pin) {
  const int N = 1500;
  double sum = 0, sumSq = 0;
  for (int i = 0; i < N; i++) {
    double mv = analogReadMilliVolts(pin);
    sum   += mv;
    sumSq += mv * mv;
    delayMicroseconds(150);
  }
  double mean = sum / N;
  double var  = sumSq / N - mean * mean;
  if (var < 0) var = 0;
  float amps = (sqrt(var) / 1000.0) * CT_AMPS_PER_VOLT;
  return amps < NOISE_FLOOR ? 0 : amps;
}

// คืนค่า true เมื่อสถานะเปลี่ยนจริง (ผ่านการกรองกันกระพริบแล้ว)
bool updateChannel(Channel &c, bool firstRun) {
  c.amps = readAmps(c.pin);
  // hysteresis: ตอนเปิดอยู่ ต้องต่ำกว่า 60% ของเกณฑ์ถึงจะนับว่าปิด
  bool raw = c.state ? (c.amps > c.threshold * 0.6) : (c.amps > c.threshold);
  if (firstRun) { c.state = raw; c.pending = 0; return false; }
  if (raw != c.state) {
    if (++c.pending >= STABLE_READS) { c.state = raw; c.pending = 0; return true; }
  } else {
    c.pending = 0;
  }
  return false;
}

bool sendReport(const String &reason, bool powerOn = true) {
  if (WiFi.status() != WL_CONNECTED) return false;

  String url = String(SCRIPT_URL) +
               "?action=report&key=" + DEVICE_KEY +
               "&id="     + deviceId +
               "&proj="   + (proj.state ? "1" : "0") +
               "&amp="    + (amp.state  ? "1" : "0") +
               "&projA="  + String(proj.amps, 2) +
               "&ampA="   + String(amp.amps, 2) +
               "&rssi="   + String(WiFi.RSSI()) +
               "&power="  + (powerOn ? "1" : "0") +
               "&fw="     + FW_VERSION +
               "&reason=" + reason;

  WiFiClientSecure client;
  client.setInsecure();                 // ไม่ตรวจใบรับรอง (ข้อมูลไม่ลับ ใช้ DEVICE_KEY กันคนอื่นส่งมั่ว)
  HTTPClient http;
  http.setFollowRedirects(HTTPC_STRICT_FOLLOW_REDIRECTS);  // Apps Script ตอบกลับแบบ redirect
  http.setTimeout(15000);
  if (!http.begin(client, url)) return false;
  int code = http.GET();
  String body = code > 0 ? http.getString() : "";
  http.end();

  Serial.printf("[ส่ง:%s] HTTP %d  %s\n", reason.c_str(), code, body.substring(0, 60).c_str());
  return code == 200 && body.startsWith("ok");
}

// คัตเอาต์ถูกปิด: ใช้ไฟแบตส่งรายงาน "ไฟถูกตัด" (พร้อมสถานะก่อนตัดไฟ) แล้วหลับจนไฟกลับมา
void handlePowerLoss() {
  Serial.println("\n⚡ ไฟจากอะแดปเตอร์หาย (คัตเอาต์ถูกปิด) — ใช้ไฟแบต ส่งรายงาน");
  unsigned long t0 = millis();
  while (millis() - t0 < POWER_LOST_REPORT_MS) {
    if (mainsPresent()) { Serial.println("ไฟกลับมาแล้ว ทำงานต่อ"); mainsLowSince = 0; return; }
    if (WiFi.status() == WL_CONNECTED && sendReport("power_lost", false)) break;
    if (WiFi.status() != WL_CONNECTED) WiFi.reconnect();
    delay(3000);
  }
  if (mainsPresent()) { mainsLowSince = 0; return; }
  Serial.println("หลับรอไฟกลับมา…");
  Serial.flush();
  WiFi.disconnect(true);
  WiFi.mode(WIFI_OFF);
  esp_sleep_enable_ext0_wakeup((gpio_num_t)PIN_MAINS, 1);   // ตื่นเมื่อขา PIN_MAINS เป็น HIGH (ไฟกลับมา)
  esp_deep_sleep_start();
}

void setup() {
  Serial.begin(115200);
  delay(300);
  analogReadResolution(12);
  analogSetAttenuation(ADC_11db);
  if (USE_MAINS_SENSE) pinMode(PIN_MAINS, INPUT);

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  deviceId = WiFi.macAddress();
  deviceId.replace(":", "");
  Serial.printf("\nClassroom Power Monitor v%s  ID = %s\n", FW_VERSION, deviceId.c_str());

  unsigned long t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < 20000) { delay(500); Serial.print("."); }
  Serial.println(WiFi.status() == WL_CONNECTED ? "\nWiFi เชื่อมต่อแล้ว" : "\nยังต่อ WiFi ไม่ได้ จะลองใหม่เรื่อย ๆ");

  updateChannel(proj, true);
  updateChannel(amp, true);
  needReport = true;
  reportReason = esp_sleep_get_wakeup_cause() == ESP_SLEEP_WAKEUP_EXT0 ? "power_back" : "boot";

  if (!mainsPresent()) handlePowerLoss();   // บูตขึ้นมาด้วยไฟแบต (เช่น เพิ่งใส่ถ่าน) ทั้งที่คัตเอาต์ปิดอยู่
}

void loop() {
  unsigned long now = millis();

  // ตรวจคัตเอาต์
  if (!mainsPresent()) {
    if (mainsLowSince == 0) mainsLowSince = now;
    else if (now - mainsLowSince >= MAINS_LOST_MS) { handlePowerLoss(); return; }
  } else {
    mainsLowSince = 0;
  }

  // ดูแล WiFi
  if (WiFi.status() != WL_CONNECTED) {
    if (wifiLostAt == 0) wifiLostAt = now;
    if (now - lastReconnect > 30000) { lastReconnect = now; WiFi.reconnect(); }
    if (now - wifiLostAt > WIFI_RESTART_MS) ESP.restart();
  } else {
    wifiLostAt = 0;
  }

  // อ่านเซนเซอร์
  if (now - lastRead >= READ_EVERY_MS) {
    lastRead = now;
    bool changed = updateChannel(proj, false);
    changed = updateChannel(amp, false) || changed;
    Serial.printf("%s %.2f A [%s]   %s %.2f A [%s]\n",
                  proj.label, proj.amps, proj.state ? "เปิด" : "ปิด",
                  amp.label,  amp.amps,  amp.state  ? "เปิด" : "ปิด");
    if (changed) { needReport = true; reportReason = "change"; }
  }

  // heartbeat
  if (!needReport && now - lastReport >= HEARTBEAT_EVERY_MS) {
    needReport = true;
    reportReason = "heartbeat";
  }

  // ส่งข้อมูล (ถ้าล้มเหลวจะลองใหม่ทุก 10 วินาที และส่งสถานะล่าสุดเสมอ)
  if (needReport && now - lastAttempt >= RETRY_EVERY_MS) {
    lastAttempt = now;
    if (sendReport(reportReason, true)) { needReport = false; lastReport = now; }
  }

  delay(50);
}
