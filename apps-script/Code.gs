/**
 * ระบบตรวจเช็คการเปิด-ปิดโปรเจกเตอร์และเครื่องเสียง — โรงเรียนเบญจมราชรังสฤษฎิ์ ๒
 * Backend: Google Sheets + Apps Script (ผูกกับสเปรดชีต: ส่วนขยาย > Apps Script)
 *
 * ชีตที่ใช้ (setup() สร้างให้)
 *   Rooms   — รายชื่อห้อง ดึงจาก API ของระบบแจ้งซ่อม (ben2-media-repair) ทุกเช้า
 *             เลขห้อง / ชื่อห้อง / อาคาร / ชั้น / มีโปรเจกเตอร์-เครื่องเสียงไหม / อาการที่แจ้ง / สถานะการซ่อม
 *             ช่อง monitor (TRUE/FALSE) = ห้องนี้อยู่ในแผนติดเซนเซอร์ไหม (แก้เองได้ ซิงก์ใหม่ไม่ทับ)
 *   Devices — 1 แถวต่อ 1 บอร์ด  แอดมินพิมพ์แค่ "roomNo" (เลขห้อง เช่น 122) ระบบดึงชื่อห้อง/อาคาร/ชั้นจาก Rooms ให้
 *   Log     — ประวัติ เปิด/ปิด ทุกครั้ง พร้อมระยะเวลาที่เปิด (นาที)
 *
 * Script Properties (Project Settings > Script properties)
 *   LINE_TOKEN — Channel access token ของ LINE OA
 *   LINE_TO    — userId หรือ groupId ที่จะส่งแจ้งเตือน
 *
 * API (Web App, Execute as: Me, Who has access: Anyone)
 *   ?action=report&key=..&id=..&proj=0|1&amp=0|1&projA=..&ampA=..&rssi=..&fw=..   ← บอร์ด ESP32
 *   ?action=status            ← แดชบอร์ด: สถานะทุกห้อง + ข้อมูลแจ้งซ่อม
 *   ?action=usage&days=7      ← แดชบอร์ด: นาทีที่เปิดใช้งานต่อห้อง
 */

const CONFIG = {
  DEVICE_KEY: 'CHANGE-ME',       // เปลี่ยนเป็นรหัสของโรงเรียน (ห้าม commit ค่าจริงขึ้น GitHub) ต้องตรงกับเฟิร์มแวร์
  TIMEZONE: 'Asia/Bangkok',
  SCHOOL_START: '07:00',         // ก่อนเวลานี้ถือว่า "นอกเวลาเรียน"
  ALERT_AFTER: '16:30',          // จ-ศ หลังเวลานี้ ถ้ายังเปิดอยู่ → แจ้ง LINE
  OFFLINE_MINUTES: 3,            // ไม่ได้ยินจากบอร์ดเกินนี้ = ไม่มีไฟเข้าบอร์ด (บอร์ดส่ง heartbeat ทุก 1 นาที)
  SILENT_IS_CUTOFF: true,        // บอร์ดไม่มีแบต: เงียบเกิน OFFLINE_MINUTES ให้ถือว่าคัตเอาต์ถูกปิด
  MAX_LINE_PER_DAY: 2,
  OVER_AMPS: 3.0,                // กระแสเส้นใดเส้นหนึ่งเกินนี้ (A) = ใช้ไฟมากผิดปกติ (เช่น เสียบกาต้มน้ำ) — SCT-013-005 อ่านได้ถึงราว 5 A
  OVER_MINUTES: 2,               // ต้องเกินต่อเนื่องนานเท่านี้ก่อนแจ้ง (กันไฟกระชากตอนเปิดเครื่อง)
  OVER_LINE_PER_DAY: 2,          // โควตา LINE แยกสำหรับแจ้งกระแสเกิน (แจ้งห้องละไม่เกิน 1 ครั้ง/วัน)           // จำกัดจำนวนข้อความ LINE ต่อวัน (ประหยัดโควตาแพ็กเกจฟรี)
  DASHBOARD_URL: '',             // ใส่ลิงก์แดชบอร์ด (GitHub Pages) เพื่อแนบท้ายข้อความ LINE

  // ---- เชื่อมกับระบบแจ้งซ่อม ----
  REPAIR_API_URL: 'https://script.google.com/macros/s/AKfycbxfxKTDo5vN5lgi3y6fycZTuVTTGZtfSs9zB4K6fA1rJ0cZwo2eonWQMgSsVF2yZPoKEg/exec', // API ระบบแจ้งซ่อม
  REPAIR_WEB_URL: 'https://suthiphong-ben2.github.io/ben2-media-repair/',  // หน้าเว็บระบบแจ้งซ่อม (ใช้ทำลิงก์)
  SYNC_ROOMS_HOUR: 6,            // ซิงก์รายชื่อห้อง/สถานะอุปกรณ์ทุกวันตอน 06:xx
};

const SHEET_ROOMS = 'Rooms';
const SHEET_DEVICES = 'Devices';
const SHEET_LOG = 'Log';
const ROOM_HEADERS = ['roomNo', 'room', 'building', 'floor', 'projector', 'amp', 'speaker', 'hdmi',
                      'problem', 'reporter', 'repairStatus', 'repairState', 'monitor', 'sourceSheet', 'syncedAt'];
// ใส่ roomNo ไว้ท้ายสุด เพื่อไม่ให้ตำแหน่งคอลัมน์เดิม (alertDate = N) เลื่อน
const DEV_HEADERS = ['id', 'room', 'building', 'floor', 'proj', 'amp', 'projSince', 'ampSince',
                     'projA', 'ampA', 'rssi', 'fw', 'lastSeen', 'alertDate', 'note', 'roomNo', 'power', 'powerSince', 'overSince', 'overDate'];
const LOG_HEADERS = ['timestamp', 'id', 'room', 'device', 'event', 'durationMin'];
const DEVICE_LABEL = { proj: 'โปรเจกเตอร์', amp: 'เครื่องเสียง' };

/* ---------------- ติดตั้งครั้งแรก: กด Run ฟังก์ชันนี้ ---------------- */
function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  ensureSheet_(ss, SHEET_ROOMS, ROOM_HEADERS);
  ensureSheet_(ss, SHEET_DEVICES, DEV_HEADERS);
  ensureSheet_(ss, SHEET_LOG, LOG_HEADERS);
  ss.getSheetByName(SHEET_DEVICES).getRange('N:N').setNumberFormat('@'); // alertDate เก็บเป็นข้อความ
  ss.getSheetByName(SHEET_DEVICES).getRange('P:P').setNumberFormat('@'); // roomNo เก็บเป็นข้อความ
  ss.getSheetByName(SHEET_ROOMS).getRange('A:A').setNumberFormat('@');

  ScriptApp.getProjectTriggers()
    .filter(t => ['checkAlerts', 'syncRooms'].indexOf(t.getHandlerFunction()) >= 0)
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('checkAlerts').timeBased().everyMinutes(10).create();
  ScriptApp.newTrigger('syncRooms').timeBased().everyDays(1).atHour(CONFIG.SYNC_ROOMS_HOUR).create();

  syncRooms();
  Logger.log('ตั้งค่าเรียบร้อย: สร้างชีต, ดึงรายชื่อห้องจากระบบแจ้งซ่อม, ตั้งเวลา checkAlerts (10 นาที) และ syncRooms (ทุกวัน)');
}

function ensureSheet_(ss, name, headers) {
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  } else {                                   // เพิ่มหัวคอลัมน์ที่ยังไม่มี (กรณีอัปเกรดจากเวอร์ชันก่อน)
    const cur = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
    headers.forEach(h => {
      if (cur.indexOf(h) < 0) { cur.push(h); sh.getRange(1, cur.length).setValue(h).setFontWeight('bold'); }
    });
  }
  return sh;
}

/* ================================================================
 *  ดึงข้อมูลจากระบบแจ้งซ่อม (ben2-media-repair) ผ่าน API ?action=board
 *  - รายชื่อห้อง + สถานะอุปกรณ์ (มี/ชำรุด/ไม่มี) → ชีต Rooms (ซิงก์ทุกเช้า)
 *  - ใบแจ้งซ่อมที่ยังไม่ปิด → ดึงสดทุกครั้งที่แดชบอร์ดขอ (แคช 60 วินาที)
 * ================================================================ */
const EQ_NAME = { '0': 'ไม่มี', '1': 'มี', '2': 'ชำรุด' };   // รหัสใน eq ของระบบแจ้งซ่อม
// ลำดับใน eq: โปรเจคเตอร์, จอรับภาพ, เครื่องเสียง, ลำโพง, สายสัญญาณภาพ (HDMI)

function fetchRepairBoard_(useCache) {
  const cache = CacheService.getScriptCache();
  if (useCache) {
    const hit = cache.get('repair_board');
    if (hit) return JSON.parse(hit);
  }
  const res = UrlFetchApp.fetch(CONFIG.REPAIR_API_URL + '?action=board', { muteHttpExceptions: true, followRedirects: true });
  let txt = res.getContentText().trim();
  const a = txt.indexOf('{'), b = txt.lastIndexOf('}');      // รองรับทั้ง JSON และ JSONP
  const body = JSON.parse(txt.slice(a, b + 1));
  if (!body.ok) throw new Error('ระบบแจ้งซ่อมตอบกลับผิดพลาด: ' + (body.error || res.getResponseCode()));
  const d = body.data;
  const slim = {                                               // เก็บเฉพาะที่ใช้ ให้พอดีกับแคช
    rooms: d.rooms.map(r => ({ code: r.code, name: r.name, building: r.building, eq: r.eq })),
    buildings: (d.buildings || []).map(x => ({ code: x.code, name: x.name })),
    tickets: (d.tickets || []).map(t => ({ id: t.id, room: t.room, items: t.items, severity: t.severity,
      status: t.status, detail: t.detail, reportedAt: t.reportedAt, days: t.days,
      assignee: t.assignee || '', note: t.note || '', by: t.by || '' })),
    updatedAt: d.updatedAt,
  };
  try { cache.put('repair_board', JSON.stringify(slim), 60); } catch (e) { /* ใหญ่เกินแคชก็ข้ามไป */ }
  return slim;
}

function ticketsByRoom_(board) {
  const m = {};
  board.tickets.forEach(t => { const k = String(t.room || '').trim(); if (k) (m[k] = m[k] || []).push(t); });
  return m;
}

function syncRooms() {
  const board = fetchRepairBoard_(false);
  const bName = {};
  board.buildings.forEach(b => { bName[String(b.code)] = b.name || ('อาคาร ' + b.code); });
  const open = ticketsByRoom_(board);

  // เก็บค่า monitor เดิมไว้ (ซิงก์ใหม่ไม่ทับค่าที่แอดมินแก้)
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const dst = ensureSheet_(ss, SHEET_ROOMS, ROOM_HEADERS);
  const old = dst.getDataRange().getValues();
  const OH = headerIndex_(old[0]);
  const keepMonitor = {};
  for (let i = 1; i < old.length; i++) if (old[i][OH.roomNo] !== '') keepMonitor[String(old[i][OH.roomNo])] = old[i][OH.monitor];

  const now = new Date(), seen = {}, out = [];
  board.rooms.forEach(r => {
    const roomNo = String(r.code || '').trim();
    if (!roomNo || seen[roomNo]) return;
    seen[roomNo] = true;
    const eq = String(r.eq || '').padEnd(5, '0');
    const proj = EQ_NAME[eq[0]], amp = EQ_NAME[eq[2]];
    const has = s => s === 'มี' || s === 'ชำรุด';
    const t = (open[roomNo] || [])[0];                          // ใบแจ้งซ่อมล่าสุดที่ยังไม่ปิด
    const monitor = roomNo in keepMonitor && keepMonitor[roomNo] !== ''
      ? keepMonitor[roomNo] === true || String(keepMonitor[roomNo]).toUpperCase() === 'TRUE'
      : /^ม\.\s?\d/.test(r.name) && (has(proj) || has(amp));    // ค่าเริ่มต้น: ห้องเรียน ม.x/x ที่มีอุปกรณ์
    out.push([roomNo, r.name || ('ห้อง ' + roomNo), bName[String(r.building)] || ('อาคาร ' + r.building),
              /^\d{3}$/.test(roomNo) ? roomNo[1] : '', proj, amp, EQ_NAME[eq[3]], EQ_NAME[eq[4]],
              t ? t.detail : '', t ? t.by : '', t ? t.status : '', t ? 'pending' : '',
              monitor, 'ระบบแจ้งซ่อม ' + board.updatedAt, now]);
  });

  if (old.length > 1) dst.getRange(2, 1, old.length - 1, dst.getLastColumn()).clearContent();
  if (out.length) dst.getRange(2, 1, out.length, ROOM_HEADERS.length).setValues(out);
  Logger.log('ซิงก์ ' + out.length + ' ห้องจากระบบแจ้งซ่อม — ติดเซนเซอร์ (monitor) ' +
             out.filter(r => r[12] === true).length + ' ห้อง, ใบแจ้งซ่อมค้าง ' + board.tickets.length + ' ใบ');
}

function readRooms_() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_ROOMS);
  const map = {};
  if (!sh || sh.getLastRow() < 2) return map;
  const v = sh.getDataRange().getValues();
  const H = headerIndex_(v[0]);
  for (let i = 1; i < v.length; i++) {
    const no = String(v[i][H.roomNo] || '').trim();
    if (!no) continue;
    map[no] = {
      roomNo: no, room: String(v[i][H.room]), building: String(v[i][H.building]), floor: String(v[i][H.floor]),
      projector: String(v[i][H.projector]), amp: String(v[i][H.amp]),
      monitor: v[i][H.monitor] === true || String(v[i][H.monitor]).toUpperCase() === 'TRUE',
    };
  }
  return map;
}

/* ---------------- Web App ---------------- */
function doGet(e) {
  const p = (e && e.parameter) || {};
  try {
    if (p.action === 'report') return ContentService.createTextOutput(handleReport_(p));
    if (p.action === 'status') return json_(getStatus_());
    if (p.action === 'usage') return json_(getUsage_(Math.min(Number(p.days) || 7, 60)));
    return json_({ ok: true, msg: 'Classroom Power Monitor API' });
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/* ---------------- รับรายงานจากบอร์ด ---------------- */
function handleReport_(p) {
  if (p.key !== CONFIG.DEVICE_KEY) return 'error: bad key';
  const id = String(p.id || '').toUpperCase().replace(/[^0-9A-F]/g, '');
  if (id.length < 6) return 'error: bad id';

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sh = ss.getSheetByName(SHEET_DEVICES);
    const data = sh.getDataRange().getValues();
    const H = headerIndex_(data[0]);
    const now = new Date();

    let r = -1;
    for (let i = 1; i < data.length; i++) if (String(data[i][H.id]) === id) { r = i; break; }
    let row;
    if (r < 0) {                      // บอร์ดใหม่ → เพิ่มแถว ให้แอดมินไปใส่ roomNo
      row = new Array(data[0].length).fill('');
      row[H.id] = id;
      row[H.room] = 'ยังไม่ตั้งห้อง-' + id.slice(-4);
      r = data.length;
    } else {
      row = data[r];
    }
    const roomName = roomLabel_(row, H);
    const logs = [];
    var overAlert = null;

    // ---- คัตเอาต์ (บอร์ดที่มีแบตสำรองส่ง power=0 เมื่อไฟจากอะแดปเตอร์หาย) ----
    const powerOn = p.power !== '0';
    const powerKnown = H.power !== undefined && row[H.power] !== '' && row[H.power] !== null;
    const wasPowerOn = !powerKnown || Number(row[H.power]) !== 0;
    if (!powerOn) {
      // ตัดไฟทั้งที่โปรเจกเตอร์ยังเปิด → หลอดเสื่อมเร็ว บันทึกไว้
      if (wasPowerOn && (Number(row[H.proj]) === 1 || p.proj === '1')) logs.push([now, id, roomName, 'proj', 'CUT_ON', '']);
      p = Object.assign({}, p, { proj: '0', amp: '0' });     // ไฟถูกตัด = ทุกเครื่องดับ
    }
    if (H.power !== undefined && (!powerKnown || powerOn !== wasPowerOn)) {
      if (powerKnown || !powerOn) logs.push([now, id, roomName, 'cutout', powerOn ? 'POWER_ON' : 'POWER_OFF', '']);
      row[H.power] = powerOn ? 1 : 0;
      row[H.powerSince] = now;
    }

    ['proj', 'amp'].forEach(k => {
      const sinceK = k + 'Since';
      const known = row[H[k]] !== '' && row[H[k]] !== null;
      const oldOn = Number(row[H[k]]) === 1;
      const newOn = p[k] === '1';
      if (!known || oldOn !== newOn) {
        if (known && oldOn) {
          const since = row[H[sinceK]] instanceof Date ? row[H[sinceK]] : null;
          const dur = since ? Math.round((now - since) / 60000) : '';
          logs.push([now, id, roomName, k, 'OFF', dur]);
        }
        if (newOn) logs.push([now, id, roomName, k, 'ON', '']);
        row[H[k]] = newOn ? 1 : 0;
        row[H[sinceK]] = now;
      }
    });

    row[H.projA] = Number(p.projA) || 0;
    row[H.ampA] = Number(p.ampA) || 0;

    // ---- กระแสเกิน ----
    const peakA = Math.max(row[H.projA], row[H.ampA]);
    if (H.overSince !== undefined) {
      if (peakA >= CONFIG.OVER_AMPS) {
        const since = row[H.overSince] instanceof Date ? row[H.overSince] : null;
        if (!since) row[H.overSince] = now;
        else if (now - since >= CONFIG.OVER_MINUTES * 60000) {
          const today = Utilities.formatDate(now, CONFIG.TIMEZONE, 'yyyy-MM-dd');
          const last = row[H.overDate] instanceof Date
            ? Utilities.formatDate(row[H.overDate], CONFIG.TIMEZONE, 'yyyy-MM-dd') : String(row[H.overDate] || '');
          if (last !== today) {
            const which = row[H.projA] >= row[H.ampA] ? 'proj' : 'amp';
            logs.push([now, id, roomName, which, 'OVER', peakA.toFixed(2)]);
            row[H.overDate] = today;
            overAlert = { room: roomName, which, amps: peakA };
          }
        }
      } else {
        row[H.overSince] = '';
      }
    }
    row[H.rssi] = Number(p.rssi) || '';
    row[H.fw] = String(p.fw || '');
    row[H.lastSeen] = now;
    sh.getRange(r + 1, 1, 1, row.length).setValues([row]);

    if (logs.length) {
      const lg = ss.getSheetByName(SHEET_LOG);
      lg.getRange(lg.getLastRow() + 1, 1, logs.length, LOG_HEADERS.length).setValues(logs);
    }
    if (overAlert) { lock.releaseLock(); sendOverAlert_(overAlert, now); return 'ok'; }
    return 'ok';
  } finally {
    try { lock.releaseLock(); } catch (e) {}
  }
}

/* แจ้ง LINE เมื่อกระแสเกิน (ใช้โควตาแยกจากการแจ้ง "ยังไม่ปิดเครื่อง") */
function sendOverAlert_(a, now) {
  const today = Utilities.formatDate(now, CONFIG.TIMEZONE, 'yyyy-MM-dd');
  const props = PropertiesService.getScriptProperties();
  const key = 'LINE_OVER_' + today;
  const sent = Number(props.getProperty(key)) || 0;
  if (sent >= CONFIG.OVER_LINE_PER_DAY) return;
  const what = a.which === 'proj' ? DEVICE_LABEL.proj : 'เต้าเสียบ' + DEVICE_LABEL.amp;
  const amps = a.amps >= 4.8 ? 'มากกว่า 5' : a.amps.toFixed(1);
  let msg = '🔥 ใช้ไฟมากผิดปกติ\n• ' + a.room + ' — ' + what + ' ' + amps + ' A นานเกิน ' + CONFIG.OVER_MINUTES + ' นาที' +
            '\nอาจมีการเสียบเครื่องใช้ไฟฟ้ากำลังสูง (กาต้มน้ำ/เครื่องทำความร้อน) หรืออุปกรณ์ผิดปกติ กรุณาตรวจสอบ';
  if (CONFIG.DASHBOARD_URL) msg += '\n\nดูสถานะ: ' + CONFIG.DASHBOARD_URL;
  if (sendLine_(msg)) props.setProperty(key, String(sent + 1));
}

function roomLabel_(row, H) {
  const no = H.roomNo !== undefined ? String(row[H.roomNo] || '').trim() : '';
  return no ? no + ' ' + String(row[H.room] || '') : String(row[H.room] || '');
}

/* ---------------- สถานะทุกห้อง ---------------- */
function getStatus_() {
  const now = new Date();
  const rooms = readRooms_();
  const devices = readDevices_(rooms);
  const withSensor = {};
  devices.forEach(d => { if (d.roomNo) withSensor[d.roomNo] = true; });

  // ใบแจ้งซ่อมดึงสดจากระบบแจ้งซ่อม (แคช 60 วิ) ถ้าดึงไม่ได้ ยังแสดงสถานะเซนเซอร์ได้ตามปกติ
  let open = {}, repairError = '';
  try { open = ticketsByRoom_(fetchRepairBoard_(true)); } catch (e) { repairError = String(e); }
  const repairOf = no => {
    const x = rooms[no], t = open[no] || [];
    if (!x && !t.length) return null;
    return { projector: x ? x.projector : '', amp: x ? x.amp : '', tickets: t, state: t.length ? 'pending' : '' };
  };
  const out = devices.map(d => ({
    id: d.id, roomNo: d.roomNo, room: d.room, building: d.building, floor: d.floor, note: d.note,
    installed: true, online: d.online, over: d.online && d.over, cutoff: d.cutoff, cutSince: iso_(d.cutSince), proj: d.proj, amp: d.amp,
    projSince: iso_(d.projSince), ampSince: iso_(d.ampSince),
    projA: d.projA, ampA: d.ampA, rssi: d.rssi, lastSeen: iso_(d.lastSeen),
    repair: repairOf(d.roomNo),
  }));
  // ห้องที่อยู่ในแผน (monitor = TRUE) แต่ยังไม่มีบอร์ด → แสดงเป็น "ยังไม่ติดตั้ง"
  Object.keys(rooms).forEach(no => {
    const x = rooms[no];
    if (!x.monitor || withSensor[no]) return;
    out.push({ id: '', roomNo: no, room: x.room, building: x.building, floor: x.floor, note: '',
               installed: false, online: false, proj: false, amp: false, repair: repairOf(no) });
  });
  return { ok: true, now: now.toISOString(), afterHours: isAfterHours_(now), devices: out,
           repairWeb: CONFIG.REPAIR_WEB_URL, repairError };
}

function readDevices_(rooms) {
  rooms = rooms || readRooms_();
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_DEVICES);
  const data = sh.getDataRange().getValues();
  const H = headerIndex_(data[0]);
  const now = new Date();
  const out = [];
  for (let i = 1; i < data.length; i++) {
    const r = data[i];
    if (!r[H.id]) continue;
    const roomNo = H.roomNo !== undefined ? String(r[H.roomNo] || '').trim() : '';
    const info = rooms[roomNo];
    const lastSeen = r[H.lastSeen] instanceof Date ? r[H.lastSeen] : null;
    out.push({
      row: i + 1,
      id: String(r[H.id]),
      roomNo,
      room: info ? info.room : String(r[H.room] || ''),
      building: info ? info.building : String(r[H.building] || ''),
      floor: info ? info.floor : String(r[H.floor] || ''),
      note: String(r[H.note] || ''),
      proj: Number(r[H.proj]) === 1,
      amp: Number(r[H.amp]) === 1,
      projSince: r[H.projSince] instanceof Date ? r[H.projSince] : null,
      ampSince: r[H.ampSince] instanceof Date ? r[H.ampSince] : null,
      projA: Number(r[H.projA]) || 0,
      ampA: Number(r[H.ampA]) || 0,
      rssi: Number(r[H.rssi]) || null,
      lastSeen,
      online: !!lastSeen && (now - lastSeen) < CONFIG.OFFLINE_MINUTES * 60000,
      over: (Number(r[H.projA]) || 0) >= CONFIG.OVER_AMPS || (Number(r[H.ampA]) || 0) >= CONFIG.OVER_AMPS,
      cutoff: H.power !== undefined && r[H.power] !== '' && Number(r[H.power]) === 0,
      cutSince: H.powerSince !== undefined && r[H.powerSince] instanceof Date ? r[H.powerSince] : null,
      alertDate: r[H.alertDate] instanceof Date
        ? Utilities.formatDate(r[H.alertDate], CONFIG.TIMEZONE, 'yyyy-MM-dd')
        : String(r[H.alertDate] || ''),
    });
  }
  return out;
}

/* ---------------- สถิติการใช้งาน ---------------- */
function getUsage_(days) {
  const now = new Date();
  const from = new Date(now.getTime() - days * 86400000);
  const usage = {};
  const add = (id, k, min) => {
    usage[id] = usage[id] || { proj: 0, amp: 0 };
    usage[id][k] += min;
  };

  const lg = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_LOG);
  const last = lg.getLastRow();
  if (last > 1) {
    const logs = lg.getRange(2, 1, last - 1, LOG_HEADERS.length).getValues();
    for (let i = logs.length - 1; i >= 0; i--) {     // Log เรียงตามเวลา → อ่านจากท้ายแล้วหยุดเมื่อเก่าเกิน
      const [ts, id, , device, event, dur] = logs[i];
      if (!(ts instanceof Date) || ts < from) break;
      if (event === 'OFF' && dur !== '') add(String(id), device, Number(dur) || 0);
      if (event === 'CUT_ON') { add(String(id), 'proj', 0); usage[String(id)].cuts = (usage[String(id)].cuts || 0) + 1; }
    }
  }
  // รวมเวลาที่ยังเปิดค้างอยู่ตอนนี้ด้วย + ใส่ 0 ให้บอร์ดที่ไม่มีการใช้งานเลย (ใช้หา "อาจชำรุด")
  readDevices_().forEach(d => {
    usage[d.id] = usage[d.id] || { proj: 0, amp: 0 };
    ['proj', 'amp'].forEach(k => {
      const since = d[k + 'Since'];
      if (d[k] && since) add(d.id, k, Math.round((now - Math.max(since, from)) / 60000));
    });
  });
  return { ok: true, days, from: from.toISOString(), usage };
}

/* ---------------- แจ้งเตือน LINE (ตัวตั้งเวลาเรียกทุก 10 นาที) ---------------- */
function checkAlerts() {
  const now = new Date();
  markSilentAsCutoff_(now);
  cleanupCounters_(Utilities.formatDate(now, CONFIG.TIMEZONE, 'yyyy-MM-dd'));
  if (!isAfterHours_(now)) return;

  const today = Utilities.formatDate(now, CONFIG.TIMEZONE, 'yyyy-MM-dd');
  const props = PropertiesService.getScriptProperties();
  const countKey = 'LINE_COUNT_' + today;
  const sentToday = Number(props.getProperty(countKey)) || 0;
  if (sentToday >= CONFIG.MAX_LINE_PER_DAY) return;

  const devices = readDevices_();
  const stillOn = [], lostButOn = [];
  devices.forEach(d => {
    if (d.alertDate === today || !(d.proj || d.amp)) return;
    (d.online ? stillOn : lostButOn).push(d);
  });
  if (!stillOn.length && !lostButOn.length) return;

  const time = Utilities.formatDate(now, CONFIG.TIMEZONE, 'HH:mm');
  const line = d => {
    const what = [d.proj ? DEVICE_LABEL.proj : '', d.amp ? DEVICE_LABEL.amp : ''].filter(String).join(', ');
    const where = (d.roomNo ? d.roomNo + ' ' : '') + d.room + (d.building ? ' (' + d.building + ')' : '');
    return '• ' + where + ' — ' + what;
  };
  let msg = '⚠️ ยังไม่ปิดเครื่อง (' + time + ' น.)\n';
  if (stillOn.length) msg += '\n' + stillOn.map(line).join('\n');
  if (lostButOn.length) {
    msg += '\n\n❓ ขาดการติดต่อ แต่สถานะล่าสุดยังเปิดอยู่\n' + lostButOn.map(line).join('\n');
  }
  if (CONFIG.DASHBOARD_URL) msg += '\n\nดูสถานะทุกห้อง: ' + CONFIG.DASHBOARD_URL;

  if (sendLine_(msg)) {
    props.setProperty(countKey, String(sentToday + 1));
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_DEVICES);
    const col = DEV_HEADERS.indexOf('alertDate') + 1;
    stillOn.concat(lostButOn).forEach(d => sh.getRange(d.row, col).setValue(today));
  }
  cleanupCounters_(today);
}

/* บอร์ดที่ไม่มีแบตสำรองจะดับไปพร้อมคัตเอาต์ จึงส่งรายงานตอนไฟหายไม่ได้
   ถ้าเงียบเกิน OFFLINE_MINUTES ให้บันทึกว่าไฟถูกตัด ณ เวลาที่ได้ยินครั้งล่าสุด
   (และถ้าตอนนั้นโปรเจกเตอร์ยังเปิดอยู่ = ตัดไฟขณะเปิด) */
function markSilentAsCutoff_(now) {
  if (!CONFIG.SILENT_IS_CUTOFF) return;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return;
  try {
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_DEVICES);
    if (!sh || sh.getLastRow() < 2) return;
    const data = sh.getDataRange().getValues();
    const H = {}; data[0].forEach((h, i) => H[h] = i);
    if (H.power === undefined) return;
    const logs = [];
    for (let i = 1; i < data.length; i++) {
      const r = data[i];
      if (!r[H.id]) continue;
      const last = r[H.lastSeen] instanceof Date ? r[H.lastSeen] : null;
      if (!last || now - last < CONFIG.OFFLINE_MINUTES * 60000) continue;
      if (r[H.power] !== '' && Number(r[H.power]) === 0) continue;   // บันทึกไปแล้ว
      const id = String(r[H.id]), room = String(r[H.room] || '');
      if (Number(r[H.proj]) === 1) logs.push([last, id, room, 'proj', 'CUT_ON', '']);
      if (Number(r[H.proj]) === 1) logs.push([last, id, room, 'proj', 'OFF', minutesBetween_(r[H.projSince], last)]);
      if (Number(r[H.amp]) === 1) logs.push([last, id, room, 'amp', 'OFF', minutesBetween_(r[H.ampSince], last)]);
      logs.push([last, id, room, 'cutout', 'POWER_OFF', '']);
      r[H.proj] = 0; r[H.amp] = 0; r[H.power] = 0; r[H.powerSince] = last;
      sh.getRange(i + 1, 1, 1, r.length).setValues([r]);
    }
    if (logs.length) {
      const lg = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_LOG);
      lg.getRange(lg.getLastRow() + 1, 1, logs.length, logs[0].length).setValues(logs);
    }
  } finally { lock.releaseLock(); }
}

function minutesBetween_(a, b) {
  return a instanceof Date ? Math.max(0, Math.round((b - a) / 60000)) : '';
}

function sendLine_(text) {
  const props = PropertiesService.getScriptProperties();
  const token = props.getProperty('LINE_TOKEN');
  const to = props.getProperty('LINE_TO');
  if (!token || !to) { Logger.log('ยังไม่ได้ตั้ง LINE_TOKEN / LINE_TO\n' + text); return false; }
  const res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + token },
    payload: JSON.stringify({ to, messages: [{ type: 'text', text: text.slice(0, 4900) }] }),
    muteHttpExceptions: true,
  });
  const ok = res.getResponseCode() === 200;
  if (!ok) Logger.log('LINE error ' + res.getResponseCode() + ': ' + res.getContentText());
  return ok;
}

/** กด Run เพื่อทดสอบว่าส่ง LINE ได้ */
function testLine() {
  Logger.log(sendLine_('✅ ทดสอบระบบตรวจเช็คโปรเจกเตอร์/เครื่องเสียง — ส่งข้อความได้แล้ว') ? 'ส่งสำเร็จ' : 'ส่งไม่สำเร็จ ดู log');
}

function cleanupCounters_(today) {
  const props = PropertiesService.getScriptProperties();
  Object.keys(props.getProperties())
    .filter(k => (k.indexOf('LINE_COUNT_') === 0 && k !== 'LINE_COUNT_' + today) ||
                 (k.indexOf('LINE_OVER_') === 0 && k !== 'LINE_OVER_' + today))
    .forEach(k => props.deleteProperty(k));
}

/* ---------------- ตัวช่วย ---------------- */
function isAfterHours_(d) {
  const dow = Number(Utilities.formatDate(d, CONFIG.TIMEZONE, 'u')); // 1=จันทร์ ... 7=อาทิตย์
  const hm = Utilities.formatDate(d, CONFIG.TIMEZONE, 'HH:mm');
  if (dow >= 6) return true;
  return hm >= CONFIG.ALERT_AFTER || hm < CONFIG.SCHOOL_START;
}

function headerIndex_(headers) {
  const H = {};
  headers.forEach((h, i) => { H[String(h).trim()] = i; });
  return H;
}

function iso_(d) {
  return d instanceof Date ? d.toISOString() : null;
}
