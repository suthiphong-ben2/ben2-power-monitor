/**
 * ระบบตรวจเช็คการเปิด-ปิดโปรเจกเตอร์และเครื่องเสียง — โรงเรียนเบญจมราชรังสฤษฎิ์ ๒
 * Backend: Google Sheets + Apps Script (ผูกกับสเปรดชีต: ส่วนขยาย > Apps Script)
 *
 * ชีตที่ใช้ (setup() สร้างให้)
 *   Rooms   — รายชื่อห้อง ดึงจาก "แบบสำรวจสถานะอุปกรณ์สื่อภายในห้องเรียนและห้องปฎิบัติการ" (ระบบแจ้งซ่อม)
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
  OFFLINE_MINUTES: 12,           // ไม่ได้ยินจากบอร์ดเกินนี้ = ออฟไลน์ (บอร์ดส่ง heartbeat ทุก 5 นาที)
  MAX_LINE_PER_DAY: 2,           // จำกัดจำนวนข้อความ LINE ต่อวัน (ประหยัดโควตาแพ็กเกจฟรี)
  DASHBOARD_URL: '',             // ใส่ลิงก์แดชบอร์ด (GitHub Pages) เพื่อแนบท้ายข้อความ LINE

  // ---- เชื่อมกับระบบแจ้งซ่อม ----
  REPAIR_SPREADSHEET_ID: '1C2uPAOLOO_z491LHf6z6vI_sHh1fpDIGLGPzG8FNSE8', // แบบสำรวจสถานะอุปกรณ์สื่อฯ
  REPAIR_SHEET_NAME: '',         // เว้นว่าง = เลือกชีต "สำรวจ ณ เดือน ..." ที่ใหม่ที่สุดให้อัตโนมัติ
  SYNC_ROOMS_HOUR: 6,            // ซิงก์รายชื่อห้อง/สถานะซ่อมทุกวันตอน 06:xx
};

const SHEET_ROOMS = 'Rooms';
const SHEET_DEVICES = 'Devices';
const SHEET_LOG = 'Log';
const ROOM_HEADERS = ['roomNo', 'room', 'building', 'floor', 'projector', 'amp', 'speaker', 'hdmi',
                      'problem', 'reporter', 'repairStatus', 'repairState', 'monitor', 'sourceSheet', 'syncedAt'];
// ใส่ roomNo ไว้ท้ายสุด เพื่อไม่ให้ตำแหน่งคอลัมน์เดิม (alertDate = N) เลื่อน
const DEV_HEADERS = ['id', 'room', 'building', 'floor', 'proj', 'amp', 'projSince', 'ampSince',
                     'projA', 'ampA', 'rssi', 'fw', 'lastSeen', 'alertDate', 'note', 'roomNo'];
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
 *  ดึงข้อมูลจากระบบแจ้งซ่อม → ชีต Rooms
 * ================================================================ */
const THAI_MONTHS = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];

/** หาชีตสำรวจที่ใหม่ที่สุด จากชื่อชีต เช่น " สำรวจ ณ เดือน ก.พ.2569" (ข้ามชีตที่เป็น "สำเนาของ ...") */
function pickSurveySheet_(src) {
  if (CONFIG.REPAIR_SHEET_NAME) return src.getSheetByName(CONFIG.REPAIR_SHEET_NAME);
  let best = null, bestScore = -1;
  src.getSheets().forEach(sh => {
    const name = sh.getName().trim();
    if (name.indexOf('สำรวจ') < 0 || name.indexOf('สำเนา') >= 0) return;
    const y = (name.match(/25\d\d/) || [])[0];
    if (!y) return;
    const m = THAI_MONTHS.findIndex(mm => name.indexOf(mm) >= 0);
    const score = Number(y) * 12 + Math.max(m, 0);
    if (score > bestScore) { bestScore = score; best = sh; }
  });
  return best;
}

function syncRooms() {
  const src = SpreadsheetApp.openById(CONFIG.REPAIR_SPREADSHEET_ID);
  const sheet = pickSurveySheet_(src);
  if (!sheet) throw new Error('ไม่พบชีตสำรวจในไฟล์แจ้งซ่อม — ตั้ง CONFIG.REPAIR_SHEET_NAME เอง');
  const v = sheet.getDataRange().getDisplayValues();

  // หาแถวหัวตาราง ("เลขห้อง") และแถวหัวย่อย (โปรเจคเตอร์, เครื่องเสียง, ...)
  const hr = v.findIndex(r => String(r[0]).trim() === 'เลขห้อง');
  if (hr < 0) throw new Error('ไม่พบหัวตาราง "เลขห้อง" ในชีต ' + sheet.getName());
  const head = v[hr].map(s => String(s).trim()), sub = (v[hr + 1] || []).map(s => String(s).trim());
  const col = (row, kw) => row.findIndex(s => s.indexOf(kw) >= 0);
  const C = {
    room: 1,
    proj: col(sub, 'โปรเจค'), amp: col(sub, 'เครื่องเสียง'), speaker: col(sub, 'ลำโพง'), hdmi: col(sub, 'HDMI'),
    problem: col(head, 'หมายเหตุ'), reporter: col(head, 'ผู้แจ้ง'), status: col(head, 'สถานะการซ่อม'),
  };

  // เก็บค่า monitor เดิมไว้ (ซิงก์ใหม่ไม่ทับค่าที่แอดมินแก้)
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const dst = ensureSheet_(ss, SHEET_ROOMS, ROOM_HEADERS);
  const old = dst.getDataRange().getValues();
  const OH = headerIndex_(old[0]);
  const keepMonitor = {};
  for (let i = 1; i < old.length; i++) if (old[i][OH.roomNo] !== '') keepMonitor[String(old[i][OH.roomNo])] = old[i][OH.monitor];

  const now = new Date(), seen = {}, out = [];
  for (let i = hr + 2; i < v.length; i++) {
    const r = v[i];
    const roomNo = String(r[0] || '').trim();
    if (!/^\d{3}$/.test(roomNo) || seen[roomNo]) continue;       // ข้ามแถวไม่มีเลขห้อง / ซ้ำ
    seen[roomNo] = true;
    const get = c => (c >= 0 ? String(r[c] || '').trim() : '');
    const room = get(C.room) || ('ห้อง ' + roomNo);
    const proj = get(C.proj), amp = get(C.amp), status = get(C.status), problem = get(C.problem);
    const has = s => s === 'มี' || s === 'ชำรุด';
    const broken = [proj, amp].indexOf('ชำรุด') >= 0;
    const repairState = /รอ|ส่งซ่อม/.test(status) || ((broken || problem) && !status) ? 'pending'
                      : (broken || problem) ? 'done' : '';
    const monitor = roomNo in keepMonitor && keepMonitor[roomNo] !== ''
      ? keepMonitor[roomNo] === true || String(keepMonitor[roomNo]).toUpperCase() === 'TRUE'
      : /^ม\.\s?\d/.test(room) && (has(proj) || has(amp));          // ค่าเริ่มต้น: ห้องเรียน ม.x/x ที่มีอุปกรณ์
    out.push([roomNo, room, 'อาคาร ' + roomNo[0], roomNo[1], proj, amp, get(C.speaker), get(C.hdmi),
              problem, get(C.reporter), status, repairState, monitor, sheet.getName().trim(), now]);
  }

  if (old.length > 1) dst.getRange(2, 1, old.length - 1, dst.getLastColumn()).clearContent();
  if (out.length) dst.getRange(2, 1, out.length, ROOM_HEADERS.length).setValues(out);
  Logger.log('ซิงก์ ' + out.length + ' ห้องจากชีต "' + sheet.getName().trim() + '" — ติดเซนเซอร์ (monitor) ' +
             out.filter(r => r[12] === true).length + ' ห้อง');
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
      problem: String(v[i][H.problem]), reporter: String(v[i][H.reporter]),
      repairStatus: String(v[i][H.repairStatus]), repairState: String(v[i][H.repairState]),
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
    row[H.rssi] = Number(p.rssi) || '';
    row[H.fw] = String(p.fw || '');
    row[H.lastSeen] = now;
    sh.getRange(r + 1, 1, 1, row.length).setValues([row]);

    if (logs.length) {
      const lg = ss.getSheetByName(SHEET_LOG);
      lg.getRange(lg.getLastRow() + 1, 1, logs.length, LOG_HEADERS.length).setValues(logs);
    }
    return 'ok';
  } finally {
    lock.releaseLock();
  }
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

  const repairOf = no => {
    const x = rooms[no];
    return x ? { projector: x.projector, amp: x.amp, problem: x.problem, reporter: x.reporter,
                 status: x.repairStatus, state: x.repairState } : null;
  };
  const out = devices.map(d => ({
    id: d.id, roomNo: d.roomNo, room: d.room, building: d.building, floor: d.floor, note: d.note,
    installed: true, online: d.online, proj: d.proj, amp: d.amp,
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
  return { ok: true, now: now.toISOString(), afterHours: isAfterHours_(now), devices: out };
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
    .filter(k => k.indexOf('LINE_COUNT_') === 0 && k !== 'LINE_COUNT_' + today)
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
