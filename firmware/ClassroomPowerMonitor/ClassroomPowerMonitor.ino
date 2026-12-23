/*
  ระบบตรวจเช็คการเปิด-ปิดโปรเจกเตอร์และเครื่องเสียงในห้องเรียน
  โรงเรียนเบญจมราชรังสฤษฎิ์ ๒

  บอร์ด   : ESP32 DevKit V1 (ESP32-WROOM-32)
  เซนเซอร์ : SCT-013-005 (5A : 1V) 2 ตัว คล้องสาย L ของโปรเจกเตอร์ และของเครื่องเสียง
  หลักการ : วัดกระแสที่เครื่องกินอยู่ ถ้าเกินเกณฑ์ = เปิด แล้วส่งสถานะขึ้น Google Apps Script

  * เฟิร์มแวร์ตัวเดียวใช้ได้ทั้ง 51 ห้อง — ระบบแยกห้องด้วย MAC address ของบอร์ด
    พอบอร์ดส่งข้อมูลครั้งแรก จะมีแถวใหม่โผล่ในชีต Devices ให้ไปพิมพ์ชื่อห้องเอง
  * เปิด Serial Monitor (115200) เพื่อดูค่ากระแสจริงตอนปรับเกณฑ์ TH_PROJ / TH_AMP
*/

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>

// ======================= ตั้งค่า =======================
const char* WIFI_SSID  = "ใส่ชื่อ-WiFi";
const char* WIFI_PASS  = "ใส่รหัส-WiFi";
const char* SCRIPT_URL = "https://script.google.com/macros/s/ใส่_DEPLOYMENT_ID/exec";
const char* DEVICE_KEY = "CHANGE-ME";    // เปลี่ยนเป็นรหัสของโรงเรียน (ห้าม commit ค่าจริง) ต้องตรงกับ CONFIG.DEVICE_KEY ใน Code.gs (ใช้แค่ a-z 0-9 -)
const char* FW_VERSION = "1.0";

const int PIN_PROJ = 34;   // ขา ADC1 (ใช้พร้อม WiFi ได้) — CT ของโปรเจกเตอร์
const int PIN_AMP  = 35;   // ขา ADC1 — CT ของเครื่องเสียง

const float CT_AMPS_PER_VOLT = 5.0;   // SCT-013-005 = 5 A ต่อ 1 V  (ถ้าใช้ -010 ให้ใส่ 10.0)

// เกณฑ์ "เปิด" หน่วยแอมป์ — ปรับตามค่าที่เห็นใน Serial Monitor ตอนเปิด/ปิดเครื่องจริง
// โปรเจกเตอร์ทั่วไปเปิดแล้วกิน ~1-1.5 A, standby ~0.01 A
// แอมป์/มิกเซอร์เปิดเฉย ๆ กิน ~0.1-0.3 A
const float TH_PROJ     = 0.30;
const float TH_AMP      = 0.08;
const float NOISE_FLOOR = 0.02;   // ค่าที่ต่ำกว่านี้ถือว่าเป็น 0 (สัญญาณรบกวน)

const unsigned long READ_EVERY_MS      = 5000;                 // อ่านค่าทุก 5 วินาที
const unsigned long HEARTBEAT_EVERY_MS = 5UL * 60UL * 1000UL;  // รายงานว่ายังออนไลน์ทุก 5 นาที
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
unsigned long lastRead = 0, lastReport = 0, lastAttempt = 0, wifiLostAt = 0, lastReconnect = 0;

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

bool sendReport(const String &reason) {
  if (WiFi.status() != WL_CONNECTED) return false;

  String url = String(SCRIPT_URL) +
               "?action=report&key=" + DEVICE_KEY +
               "&id="     + deviceId +
               "&proj="   + (proj.state ? "1" : "0") +
               "&amp="    + (amp.state  ? "1" : "0") +
               "&projA="  + String(proj.amps, 2) +
               "&ampA="   + String(amp.amps, 2) +
               "&rssi="   + String(WiFi.RSSI()) +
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

void setup() {
  Serial.begin(115200);
  delay(300);
  analogReadResolution(12);
  analogSetAttenuation(ADC_11db);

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
  reportReason = "boot";
}

void loop() {
  unsigned long now = millis();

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
    if (sendReport(reportReason)) { needReport = false; lastReport = now; }
  }

  delay(50);
}
