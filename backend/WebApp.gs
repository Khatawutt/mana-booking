/**
 * WebApp.gs - Mana Garden + Mana Ratchayothin web booking / food ordering app.
 *
 * doGet(e)  ?b=garden (default) | ?b=ratch   -> HtmlService page (Index.html)
 * doGet(e)  ?api=ping | availability         -> JSON API for the GitHub Pages frontend
 * webApiPost_(e)  POST {api:'submit',...}     -> JSON API (called from doPost in Ratchayothin.gs)
 * webGetAvailability(branch, isoDate, guests)  -> live availability (google.script.run)
 * webSubmitBooking(payload)                    -> validates, re-checks capacity inside the lock,
 *                                                 writes Master Database, sends LINE
 *
 * Needs: WebMenuData.gs (menus), WebQr.gs (QR), Index.html.
 * Both branches write to ONE tab: 'Master Database' of "Mana Group Booking System"
 * (Script property RT_SHEET_ID, or BOOKING_SHEET_ID if set). Column 'สาขา' says which branch a row
 * belongs to (Mana Ratchayothin / Mana Garden). Columns are found by their header text (WEB_COLS),
 * so they may be moved around, but the header text must stay exactly the same.
 * webSetupMasterHeader() writes the header + branch dropdown; webCheckSetup() checks everything.
 * webMigrateGardenUpcoming() copies upcoming Garden bookings from the old Garden sheet
 * (SHEET_ID in SlotBlocking.gs or Script property GARDEN_SHEET_ID) - run once.
 * Script properties: LINE_CHANNEL_ACCESS_TOKEN / CHANNEL_ACCESS_TOKEN, TARGET_GROUP_ID,
 * TARGET_USER_ID, RT_SHEET_ID (or BOOKING_SHEET_ID), RT_TARGET_GROUP_ID.
 * Every top-level name starts with web / WEB_ to avoid clashing with the other files.
 */

var WEB_TZ = 'Asia/Bangkok';
var WEB_DAYS_AHEAD = 30;
var WEB_MASTER = 'Master Database';
var WEB_CHANNEL = '\u0e40\u0e27\u0e47\u0e1a Web';
var WEB_RECORDER = 'Web';
var WEB_STATUS_PENDING = '\u0e23\u0e2d\u0e22\u0e37\u0e19\u0e22\u0e31\u0e19';
var WEB_DEPOSIT_WAIT = '\u0e23\u0e2d\u0e15\u0e23\u0e27\u0e08\u0e2a\u0e2d\u0e1a\u0e2a\u0e25\u0e34\u0e1b';
var WEB_DEPOSIT_NONE = '\u0e44\u0e21\u0e48\u0e15\u0e49\u0e2d\u0e07\u0e21\u0e31\u0e14\u0e08\u0e33';
var WEB_CANCEL_WORD = '\u0e22\u0e01\u0e40\u0e25\u0e34\u0e01';
var WEB_DUP_WINDOW_MS = 5 * 60 * 1000;
var WEB_MAX_QTY = 99;
var WEB_MAX_LINES = 120;
var WEB_DEPOSIT_PER_TABLE = [300, 500];
var WEB_PREORDER_YES = '\u0e2a\u0e31\u0e48\u0e07';
var WEB_PREORDER_NO = '\u0e44\u0e21\u0e48\u0e2a\u0e31\u0e48\u0e07';

// ONE booking database for both branches: [field, header text in row 1 of 'Master Database'], in sheet order
var WEB_COLS = [
  ['ts', '\u0e40\u0e27\u0e25\u0e32\u0e17\u0e35\u0e48\u0e08\u0e2d\u0e07'],  // เวลาที่จอง
  ['code', '\u0e23\u0e2b\u0e31\u0e2a\u0e08\u0e2d\u0e07'],  // รหัสจอง
  ['queue', '\u0e40\u0e25\u0e02\u0e04\u0e34\u0e27'],  // เลขคิว
  ['branch', '\u0e2a\u0e32\u0e02\u0e32'],  // สาขา
  ['channel', '\u0e0a\u0e48\u0e2d\u0e07\u0e17\u0e32\u0e07\u0e01\u0e32\u0e23\u0e08\u0e2d\u0e07'],  // ช่องทางการจอง
  ['staff', '\u0e1e\u0e19\u0e31\u0e01\u0e07\u0e32\u0e19\u0e17\u0e35\u0e48\u0e23\u0e31\u0e1a'],  // พนักงานที่รับ
  ['date', '\u0e27\u0e31\u0e19\u0e17\u0e35\u0e48'],  // วันที่
  ['slot', '\u0e23\u0e2d\u0e1a\u0e40\u0e27\u0e25\u0e32'],  // รอบเวลา
  ['zone', '\u0e42\u0e0b\u0e19\u0e17\u0e35\u0e48\u0e19\u0e31\u0e48\u0e07'],  // โซนที่นั่ง
  ['name', '\u0e0a\u0e37\u0e48\u0e2d'],  // ชื่อ
  ['phone', '\u0e40\u0e1a\u0e2d\u0e23\u0e4c\u0e42\u0e17\u0e23'],  // เบอร์โทร
  ['line', 'LINE ID'],  // LINE ID
  ['guests', '\u0e08\u0e33\u0e19\u0e27\u0e19\u0e17\u0e48\u0e32\u0e19'],  // จำนวนท่าน
  ['tables', '\u0e42\u0e15\u0e4a\u0e30\u0e17\u0e35\u0e48\u0e43\u0e0a\u0e49'],  // โต๊ะที่ใช้
  ['special', '\u0e04\u0e27\u0e32\u0e21\u0e15\u0e49\u0e2d\u0e07\u0e01\u0e32\u0e23\u0e1e\u0e34\u0e40\u0e28\u0e29'],  // ความต้องการพิเศษ
  ['preorder', '\u0e2a\u0e31\u0e48\u0e07\u0e25\u0e48\u0e27\u0e07\u0e2b\u0e19\u0e49\u0e32'],  // สั่งล่วงหน้า
  ['depStatus', '\u0e2a\u0e16\u0e32\u0e19\u0e30\u0e01\u0e32\u0e23\u0e21\u0e31\u0e14\u0e08\u0e33'],  // สถานะการมัดจำ
  ['depAmount', '\u0e08\u0e33\u0e19\u0e27\u0e19\u0e40\u0e07\u0e34\u0e19\u0e21\u0e31\u0e14\u0e08\u0e33 (\u0e1a\u0e32\u0e17)'],  // จำนวนเงินมัดจำ (บาท)
  ['ref', '\u0e2d\u0e49\u0e32\u0e07\u0e2d\u0e34\u0e07\u0e01\u0e32\u0e23\u0e42\u0e2d\u0e19'],  // อ้างอิงการโอน
  ['status', '\u0e2a\u0e16\u0e32\u0e19\u0e30\u0e01\u0e32\u0e23\u0e08\u0e2d\u0e07'],  // สถานะการจอง
  ['tableNo', '\u0e2b\u0e21\u0e32\u0e22\u0e40\u0e25\u0e02\u0e42\u0e15\u0e4a\u0e30'],  // หมายเลขโต๊ะ
  ['note', '\u0e1a\u0e31\u0e19\u0e17\u0e36\u0e01\u0e02\u0e2d\u0e07\u0e1e\u0e19\u0e31\u0e01\u0e07\u0e32\u0e19'],  // บันทึกของพนักงาน
  ['recorder', '\u0e1c\u0e39\u0e49\u0e25\u0e07\u0e02\u0e49\u0e2d\u0e21\u0e39\u0e25'],  // ผู้ลงข้อมูล
  ['foodTotal', '\u0e22\u0e2d\u0e14\u0e2d\u0e32\u0e2b\u0e32\u0e23\u0e23\u0e27\u0e21 (\u0e1a\u0e32\u0e17)'],  // ยอดอาหารรวม (บาท)
  ['foodLines', '\u0e23\u0e32\u0e22\u0e01\u0e32\u0e23\u0e2d\u0e32\u0e2b\u0e32\u0e23\u0e17\u0e35\u0e48\u0e2a\u0e31\u0e48\u0e07']  // รายการอาหารที่สั่ง
];
// stored as plain text so Sheets does not turn them into numbers / dates
var WEB_TEXT_FIELDS = ['code', 'phone', 'date', 'slot', 'ref'];

var WEB_BRANCHES = {
  garden: {
    key: 'garden',
    name: 'Mana Garden',
    title: 'Mana Garden | \u0e08\u0e2d\u0e07\u0e42\u0e15\u0e4a\u0e30 & \u0e2a\u0e31\u0e48\u0e07\u0e2d\u0e32\u0e2b\u0e32\u0e23',
    slots: ['17:00 - 19:00', '19:00 - 21:00', '21:00 - 23:00'],
    maxGuests: 50,
    slotGuestCap: 0,
    zones: [
      { key: 'PITI', label: '\u0e1a\u0e49\u0e32\u0e19\u0e1b\u0e34\u0e15\u0e34 Baan Piti', cap: 50, unit: 'seats', note: '\u0e1a\u0e49\u0e32\u0e19\u0e2b\u0e25\u0e31\u0e07\u0e43\u0e2b\u0e0d\u0e48 \u0e08\u0e38\u0e1b\u0e23\u0e30\u0e21\u0e32\u0e13 50 \u0e17\u0e48\u0e32\u0e19 / Large house, about 50 guests' },
      { key: 'MANA', label: 'Mana Garden Cafe', cap: 15, unit: 'tables', note: '\u0e04\u0e32\u0e40\u0e1f\u0e48 15 \u0e42\u0e15\u0e4a\u0e30 \u0e15\u0e48\u0e2d\u0e42\u0e15\u0e4a\u0e30\u0e23\u0e27\u0e21\u0e01\u0e31\u0e19\u0e44\u0e14\u0e49 / Cafe, 15 tables (joinable)' },
      { key: 'OUT', label: 'Outdoor Zone \u0e42\u0e0b\u0e19\u0e14\u0e49\u0e32\u0e19\u0e19\u0e2d\u0e01', cap: 40, unit: 'seats', note: '\u0e42\u0e0b\u0e19\u0e14\u0e49\u0e32\u0e19\u0e19\u0e2d\u0e01 \u0e1b\u0e23\u0e30\u0e21\u0e32\u0e13 40 \u0e17\u0e35\u0e48\u0e19\u0e31\u0e48\u0e07 / Outdoor, about 40 seats' }
    ]
  },
  ratch: {
    key: 'ratch',
    name: 'Mana Ratchayothin',
    title: 'Mana Ratchayothin | \u0e08\u0e2d\u0e07\u0e42\u0e15\u0e4a\u0e30 & \u0e2a\u0e31\u0e48\u0e07\u0e2d\u0e32\u0e2b\u0e32\u0e23',
    slots: ['11:00 - 13:00', '13:00 - 15:00', '15:00 - 17:00', '17:00 - 19:00', '19:00 - 21:00'],
    maxGuests: 18,
    slotGuestCap: 50,
    zones: [
      { key: 'RT', label: '\u0e2b\u0e49\u0e2d\u0e07\u0e41\u0e2d\u0e23\u0e4c Air-conditioned Room', short: '\u0e2b\u0e49\u0e2d\u0e07\u0e41\u0e2d\u0e23\u0e4c', cap: 15, unit: 'tables', note: '\u0e2b\u0e49\u0e2d\u0e07\u0e41\u0e2d\u0e23\u0e4c 15 \u0e42\u0e15\u0e4a\u0e30 \u0e15\u0e48\u0e2d\u0e44\u0e14\u0e49\u0e2a\u0e39\u0e07\u0e2a\u0e38\u0e14 4 \u0e42\u0e15\u0e4a\u0e30 (18 \u0e17\u0e48\u0e32\u0e19) / 15 tables, join up to 4 (18 guests)' }
    ]
  }
};

// ------------------------------------------------------------------ small helpers

function webCfg_(branch) {
  return WEB_BRANCHES[branch === 'ratch' ? 'ratch' : 'garden'];
}

function webUserError_(msg) {
  var e = new Error(msg);
  e.webUser = true;
  return e;
}

function webPad2_(n) { n = String(n); return n.length < 2 ? '0' + n : n; }

function webIsoToDmy_(iso) {
  var m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? (+m[3]) + '/' + (+m[2]) + '/' + m[1] : '';
}

// Date | 'd/M/yyyy' | 'dd/MM/yyyy' | 'yyyy-MM-dd'  ->  'd/M/yyyy'  ('' if unknown)
function webNormDate_(v) {
  if (v === null || v === undefined || v === '') return '';
  if (Object.prototype.toString.call(v) === '[object Date]') {
    return isNaN(v.getTime()) ? '' : Utilities.formatDate(v, WEB_TZ, 'd/M/yyyy');
  }
  var s = String(v).trim(), m;
  if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) return (+m[3]) + '/' + (+m[2]) + '/' + m[1];
  if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/))) return (+m[1]) + '/' + (+m[2]) + '/' + m[3];
  return '';
}

function webNormSlot_(v) {
  var m = String(v === null || v === undefined ? '' : v).match(/(\d{1,2}):(\d{2})\s*[-\u2013\u2014]\s*(\d{1,2}):(\d{2})/);
  return m ? webPad2_(m[1]) + ':' + m[2] + ' - ' + webPad2_(m[3]) + ':' + m[4] : '';
}

function webSeats_(g) {
  var s = String(g === null || g === undefined ? '' : g);
  if (/\u0e21\u0e32\u0e01\u0e01\u0e27\u0e48\u0e32|>|more/i.test(s)) return 12;
  var nums = s.match(/\d+/g);
  if (!nums) return 2;
  return Math.max.apply(null, nums.map(Number));
}

function webGardenZoneKey_(text) {
  var t = String(text === null || text === undefined ? '' : text).toLowerCase();
  if (t.indexOf('piti') > -1 || t.indexOf('\u0e1b\u0e34\u0e15\u0e34') > -1 || t.indexOf('vip') > -1 || t.indexOf('\u0e1a\u0e49\u0e32\u0e19') > -1) return 'PITI';
  if (t.indexOf('out') > -1 || t.indexOf('\u0e19\u0e2d\u0e01') > -1) return 'OUT';
  return 'MANA';
}

function webTablesFor_(guests) {
  var g = Number(guests);
  return (isFinite(g) && g > 0) ? Math.ceil(g / 4) : 0;
}

function webMinSpend_(guests) { return Number(guests) <= 2 ? 300 : 500; }

function webSlotStartMin_(slot) {
  var m = String(slot).match(/^(\d{1,2}):(\d{2})/);
  return m ? (+m[1]) * 60 + (+m[2]) : 0;
}

function webNowParts_(now) {
  return {
    iso: Utilities.formatDate(now, WEB_TZ, 'yyyy-MM-dd'),
    min: (+Utilities.formatDate(now, WEB_TZ, 'H')) * 60 + (+Utilities.formatDate(now, WEB_TZ, 'm'))
  };
}

// today .. today+30 as yyyy-MM-dd
function webDates_(now) {
  var out = [];
  for (var d = 0; d <= WEB_DAYS_AHEAD; d++) {
    out.push(Utilities.formatDate(new Date(now.getTime() + d * 86400000), WEB_TZ, 'yyyy-MM-dd'));
  }
  return out;
}

function webDayOfWeek_(iso) {
  var m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDay() : 0;
}

// strings from the client: no control chars, trimmed, length-limited
function webClean_(s, max) {
  var t = String(s === null || s === undefined ? '' : s)
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return t.length > max ? t.substring(0, max) : t;
}

// value for a spreadsheet cell: stop formula injection (= + - @)
function webCell_(s) {
  var t = String(s === null || s === undefined ? '' : s);
  return /^[=+\-@]/.test(t) ? "'" + t : t;
}

// ------------------------------------------------------------------ menu

var WEB_MENU_INDEX_CACHE_ = {};

function webMenu_(branch) {
  return branch === 'ratch' ? WEB_MENU_RATCH : WEB_MENU_GARDEN;
}

// id -> {id, th, en, zh, price}
function webMenuIndex_(branch) {
  if (WEB_MENU_INDEX_CACHE_[branch]) return WEB_MENU_INDEX_CACHE_[branch];
  var idx = {};
  webMenu_(branch).forEach(function (c) {
    c.items.forEach(function (it) {
      idx[it[0]] = { id: it[0], th: it[1], en: it[2], zh: it[3], price: it[4] };
    });
  });
  WEB_MENU_INDEX_CACHE_[branch] = idx;
  return idx;
}

// cart from the client = {itemId: qty}. Only ids and quantities are used; prices come from the server menu.
function webPriceCart_(branch, cart) {
  var idx = webMenuIndex_(branch);
  var lines = [], total = 0, count = 0;
  if (!cart || typeof cart !== 'object') return { lines: lines, total: 0, count: 0 };
  Object.keys(cart).forEach(function (id) {
    if (!Object.prototype.hasOwnProperty.call(idx, id)) return;
    var q = Math.floor(Number(cart[id]));
    if (!isFinite(q) || q <= 0) return;
    if (q > WEB_MAX_QTY) throw webUserError_('\u0e08\u0e33\u0e19\u0e27\u0e19\u0e15\u0e48\u0e2d\u0e23\u0e32\u0e22\u0e01\u0e32\u0e23\u0e2a\u0e39\u0e07\u0e2a\u0e38\u0e14 ' + WEB_MAX_QTY + ' / Max ' + WEB_MAX_QTY + ' per item');
    var it = idx[id];
    lines.push({ id: id, name: it.th, qty: q, price: it.price, sub: q * it.price });
    total += q * it.price;
    count += q;
  });
  if (lines.length > WEB_MAX_LINES) throw webUserError_('\u0e23\u0e32\u0e22\u0e01\u0e32\u0e23\u0e2d\u0e32\u0e2b\u0e32\u0e23\u0e21\u0e32\u0e01\u0e40\u0e01\u0e34\u0e19\u0e44\u0e1b / Too many menu lines');
  return { lines: lines, total: total, count: count };
}

// ------------------------------------------------------------------ usage / capacity

// which branch a sheet row belongs to ('' if the สาขา cell is empty / unknown)
function webRowBranch_(v) {
  var t = String(v === null || v === undefined ? '' : v).toLowerCase();
  if (t.indexOf('ratch') > -1 || t.indexOf('\u0e23\u0e31\u0e0a') > -1) return 'ratch';
  if (t.indexOf('garden') > -1 || t.indexOf('\u0e01\u0e32\u0e23\u0e4c\u0e40\u0e14') > -1) return 'garden';
  return '';
}

function webNum_(v) {
  return (v !== '' && v !== null && v !== undefined && isFinite(Number(v)) && Number(v) > 0) ? Number(v) : 0;
}

// records (both branches) -> usage of one branch {'d/M/yyyy|slot|ZONEKEY': {units, guests}}
function webUsageFromRows_(cfg, recs) {
  var usage = {};
  recs.forEach(function (r) {
    if (r.branchKey !== cfg.key) return;
    if (String(r.status).indexOf(WEB_CANCEL_WORD) > -1) return;
    var d = webNormDate_(r.date), s = webNormSlot_(r.slot);
    if (!d || !s) return;
    var zk = cfg.key === 'ratch' ? 'RT' : webGardenZoneKey_(r.zone);
    var z = webZoneByKey_(cfg, zk);
    var guests = cfg.key === 'ratch' ? webNum_(r.guests) : webSeats_(r.guests);
    var units;
    if (z.unit === 'tables') {
      units = webNum_(r.tables) ? Math.ceil(webNum_(r.tables)) : webTablesFor_(guests);
      if (!units) return;
    } else {
      units = guests;
    }
    var k = d + '|' + s + '|' + zk;
    var cur = usage[k] || { units: 0, guests: 0 };
    cur.units += units;
    cur.guests += guests;
    usage[k] = cur;
  });
  return usage;
}

function webZoneByKey_(cfg, key) {
  for (var i = 0; i < cfg.zones.length; i++) if (cfg.zones[i].key === key) return cfg.zones[i];
  return cfg.zones[0];
}

// Script property BOOKING_SHEET_ID / RT_SHEET_ID; if neither is set and the script is bound to a
// spreadsheet (Extensions > Apps Script from inside the sheet), that spreadsheet is used.
function webSheetId_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('BOOKING_SHEET_ID') || props.getProperty('RT_SHEET_ID') || '';
  if (id) return id;
  try {
    var active = SpreadsheetApp.getActiveSpreadsheet();
    if (active) return active.getId();
  } catch (e) { /* standalone script: no active spreadsheet */ }
  return '';
}

// header row -> {field: 0-based column} for every field in WEB_COLS (throws if one is missing)
function webHeaderIndex_(header) {
  var pos = {};
  header.forEach(function (h, i) { var k = String(h).trim(); if (k && !(k in pos)) pos[k] = i; });
  var idx = {}, missing = [];
  WEB_COLS.forEach(function (c) {
    if (c[1] in pos) idx[c[0]] = pos[c[1]];
    else missing.push(c[1]);
  });
  if (missing.length) throw new Error('Master Database is missing column(s): ' + missing.join(', ') + ' (run webSetupMasterHeader)');
  return idx;
}

function webOpenMaster_() {
  var id = webSheetId_();
  if (!id) throw new Error('Spreadsheet id not configured: Project Settings > Script properties > add RT_SHEET_ID = the id in the sheet URL (between /d/ and /edit)');
  var ss = SpreadsheetApp.openById(id);
  var sh = ss.getSheetByName(WEB_MASTER);
  if (!sh) throw new Error('Tab "' + WEB_MASTER + '" not found');
  var width = Math.max(sh.getLastColumn(), WEB_COLS.length);
  var header = sh.getRange(1, 1, 1, width).getValues()[0];
  return { ss: ss, sheet: sh, id: id, idx: webHeaderIndex_(header), width: width };
}

// every booking row (both branches) as {field: value, ..., branchKey}
function webReadRows_(m) {
  var last = m.sheet.getLastRow();
  if (last < 2) return [];
  return m.sheet.getRange(2, 1, last - 1, m.width).getValues().map(function (raw) {
    var r = {};
    WEB_COLS.forEach(function (c) { r[c[0]] = raw[m.idx[c[0]]]; });
    r.branchKey = webRowBranch_(r.branch);
    return r;
  });
}

// record {field: value} -> array laid out like the sheet's columns
function webRecordToRow_(m, rec) {
  var row = [];
  for (var i = 0; i < m.width; i++) row.push('');
  WEB_COLS.forEach(function (c) {
    if (rec[c[0]] !== undefined && rec[c[0]] !== null) row[m.idx[c[0]]] = rec[c[0]];
  });
  return row;
}

// append records after the last row (keeps code/phone/date/slot/ref as text); returns the first row number
function webAppendRecords_(m, recs) {
  if (!recs.length) return 0;
  var start = m.sheet.getLastRow() + 1;
  WEB_TEXT_FIELDS.forEach(function (f) { m.sheet.getRange(start, m.idx[f] + 1, recs.length, 1).setNumberFormat('@'); });
  m.sheet.getRange(start, 1, recs.length, m.width).setValues(recs.map(function (r) { return webRecordToRow_(m, r); }));
  SpreadsheetApp.flush();
  return start;
}

// both branches count seats from their own tab in the booking spreadsheet only
function webLoadUsage_(cfg, rows) {
  return webUsageFromRows_(cfg, rows);
}

// state of one zone in one slot for a party of `guests`
function webZoneStatus_(cfg, zone, usage, dmy, slot, guests) {
  var u = usage[dmy + '|' + slot + '|' + zone.key] || { units: 0, guests: 0 };
  var need = zone.unit === 'tables' ? webTablesFor_(guests) : guests;
  var remaining = Math.max(0, zone.cap - u.units);
  var state = 'open';
  if (u.units >= zone.cap || (cfg.slotGuestCap && u.guests >= cfg.slotGuestCap)) state = 'full';
  else if (need > remaining || (cfg.slotGuestCap && u.guests + guests > cfg.slotGuestCap)) state = 'nofit';
  var out = { key: zone.key, label: zone.label, unit: zone.unit, cap: zone.cap, used: u.units, remaining: remaining, need: need, state: state };
  if (cfg.slotGuestCap) out.guestsLeft = Math.max(0, cfg.slotGuestCap - u.guests);
  return out;
}

function webSlotStatus_(cfg, usage, iso, slot, guests, nowP) {
  var dmy = webIsoToDmy_(iso);
  var zones = cfg.zones.map(function (z) { return webZoneStatus_(cfg, z, usage, dmy, slot, guests); });
  var state;
  if (iso === nowP.iso && webSlotStartMin_(slot) <= nowP.min) state = 'past';
  else if (zones.some(function (z) { return z.state === 'open'; })) state = 'open';
  else if (zones.every(function (z) { return z.state === 'full'; })) state = 'full';
  else state = 'nofit';
  return { slot: slot, state: state, zones: zones };
}

// pure: availability for all dates + the slots of one date
function webBuildAvailability_(cfg, usage, isoSel, guests, now) {
  var nowP = webNowParts_(now);
  var dates = webDates_(now);
  if (dates.indexOf(isoSel) < 0) isoSel = dates[0];
  var days = dates.map(function (iso) {
    var open = cfg.slots.some(function (s) { return webSlotStatus_(cfg, usage, iso, s, guests, nowP).state === 'open'; });
    return { iso: iso, dow: webDayOfWeek_(iso), open: open };
  });
  var slots = cfg.slots.map(function (s) { return webSlotStatus_(cfg, usage, isoSel, s, guests, nowP); });
  return { date: isoSel, today: nowP.iso, days: days, slots: slots };
}

// google.script.run entry point
function webGetAvailability(branch, isoDate, guests) {
  try {
    var cfg = webCfg_(branch);
    var g = Math.floor(Number(guests));
    if (!isFinite(g) || g < 1) g = 1;
    if (g > cfg.maxGuests) g = cfg.maxGuests;
    var m = webOpenMaster_();
    var usage = webLoadUsage_(cfg, webReadRows_(m));
    var res = webBuildAvailability_(cfg, usage, String(isoDate || ''), g, new Date());
    res.ok = true;
    res.guests = g;
    return res;
  } catch (err) {
    Logger.log('webGetAvailability failed: ' + err);
    return { ok: false, error: '\u0e42\u0e2b\u0e25\u0e14\u0e02\u0e49\u0e2d\u0e21\u0e39\u0e25\u0e23\u0e2d\u0e1a\u0e27\u0e48\u0e32\u0e07\u0e44\u0e21\u0e48\u0e2a\u0e33\u0e40\u0e23\u0e47\u0e08 \u0e25\u0e2d\u0e07\u0e43\u0e2b\u0e21\u0e48\u0e2d\u0e35\u0e01\u0e04\u0e23\u0e31\u0e49\u0e07 / Could not load availability' };
  }
}

// ------------------------------------------------------------------ validation (pure)

function webValidate_(cfg, p, now) {
  p = p || {};
  if (p.hp) throw webUserError_('\u0e2a\u0e48\u0e07\u0e02\u0e49\u0e2d\u0e21\u0e39\u0e25\u0e44\u0e21\u0e48\u0e2a\u0e33\u0e40\u0e23\u0e47\u0e08 / Submission rejected');
  var v = {};
  v.name = webClean_(p.name, 80);
  if (v.name.length < 2) throw webUserError_('\u0e01\u0e23\u0e38\u0e13\u0e32\u0e01\u0e23\u0e2d\u0e01\u0e0a\u0e37\u0e48\u0e2d-\u0e19\u0e32\u0e21\u0e2a\u0e01\u0e38\u0e25 / Please enter your name');
  var phone = webClean_(p.phone, 30).replace(/[\s\-().]/g, '');
  if (/^\+66\d{9}$/.test(phone)) phone = '0' + phone.substring(3);
  if (!/^0\d{9}$/.test(phone)) throw webUserError_('\u0e40\u0e1a\u0e2d\u0e23\u0e4c\u0e42\u0e17\u0e23\u0e15\u0e49\u0e2d\u0e07\u0e40\u0e1b\u0e47\u0e19\u0e15\u0e31\u0e27\u0e40\u0e25\u0e02 10 \u0e2b\u0e25\u0e31\u0e01 \u0e40\u0e0a\u0e48\u0e19 0812345678 / Phone must be 10 digits');
  v.phone = phone;
  v.line = webClean_(p.line, 60);
  v.special = webClean_(p.special, 500);

  var iso = String(p.iso || '');
  if (webDates_(now).indexOf(iso) < 0) throw webUserError_('\u0e27\u0e31\u0e19\u0e17\u0e35\u0e48\u0e44\u0e21\u0e48\u0e2d\u0e22\u0e39\u0e48\u0e43\u0e19\u0e0a\u0e48\u0e27\u0e07\u0e17\u0e35\u0e48\u0e08\u0e2d\u0e07\u0e44\u0e14\u0e49 (30 \u0e27\u0e31\u0e19\u0e25\u0e48\u0e27\u0e07\u0e2b\u0e19\u0e49\u0e32) / Date out of range');
  v.iso = iso;
  v.dmy = webIsoToDmy_(iso);
  var slot = webNormSlot_(p.slot);
  if (cfg.slots.indexOf(slot) < 0) throw webUserError_('\u0e01\u0e23\u0e38\u0e13\u0e32\u0e40\u0e25\u0e37\u0e2d\u0e01\u0e23\u0e2d\u0e1a\u0e40\u0e27\u0e25\u0e32 / Please choose a time slot');
  v.slot = slot;
  var nowP = webNowParts_(now);
  if (iso === nowP.iso && webSlotStartMin_(slot) <= nowP.min) throw webUserError_('\u0e23\u0e2d\u0e1a\u0e40\u0e27\u0e25\u0e32\u0e19\u0e35\u0e49\u0e40\u0e23\u0e34\u0e48\u0e21\u0e44\u0e1b\u0e41\u0e25\u0e49\u0e27 / This slot has already started');

  var g = Number(p.guests);
  if (!isFinite(g) || Math.floor(g) !== g || g < 1) throw webUserError_('\u0e01\u0e23\u0e38\u0e13\u0e32\u0e23\u0e30\u0e1a\u0e38\u0e08\u0e33\u0e19\u0e27\u0e19\u0e1c\u0e39\u0e49\u0e43\u0e0a\u0e49\u0e1a\u0e23\u0e34\u0e01\u0e32\u0e23 / Please enter number of guests');
  if (g > cfg.maxGuests) throw webUserError_('\u0e08\u0e2d\u0e07\u0e44\u0e14\u0e49\u0e2a\u0e39\u0e07\u0e2a\u0e38\u0e14 ' + cfg.maxGuests + ' \u0e17\u0e48\u0e32\u0e19\u0e15\u0e48\u0e2d\u0e04\u0e23\u0e31\u0e49\u0e07 / Max ' + cfg.maxGuests + ' guests per booking');
  v.guests = g;
  v.tables = webTablesFor_(g);

  var zoneKey = cfg.key === 'ratch' ? 'RT' : String(p.zone || '');
  var zone = null;
  cfg.zones.forEach(function (z) { if (z.key === zoneKey) zone = z; });
  if (!zone) throw webUserError_('\u0e01\u0e23\u0e38\u0e13\u0e32\u0e40\u0e25\u0e37\u0e2d\u0e01\u0e42\u0e0b\u0e19\u0e17\u0e35\u0e48\u0e19\u0e31\u0e48\u0e07 / Please choose a seating zone');
  v.zone = zone;

  v.preorder = p.preorder === true || p.preorder === 'true';
  v.minSpend = webMinSpend_(g);
  var order = v.preorder ? webPriceCart_(cfg.key, p.cart) : { lines: [], total: 0, count: 0 };
  v.lines = order.lines;
  v.foodTotal = order.total;
  v.depositRange = [v.tables * WEB_DEPOSIT_PER_TABLE[0], v.tables * WEB_DEPOSIT_PER_TABLE[1]];
  v.amount = 0;
  v.reference = '';
  if (v.preorder) {
    if (!order.lines.length) throw webUserError_('\u0e01\u0e23\u0e38\u0e13\u0e32\u0e40\u0e25\u0e37\u0e2d\u0e01\u0e2d\u0e32\u0e2b\u0e32\u0e23\u0e2d\u0e22\u0e48\u0e32\u0e07\u0e19\u0e49\u0e2d\u0e22 1 \u0e23\u0e32\u0e22\u0e01\u0e32\u0e23 \u0e2b\u0e23\u0e37\u0e2d\u0e40\u0e25\u0e37\u0e2d\u0e01 "\u0e44\u0e21\u0e48\u0e2a\u0e31\u0e48\u0e07\u0e2d\u0e32\u0e2b\u0e32\u0e23\u0e25\u0e48\u0e27\u0e07\u0e2b\u0e19\u0e49\u0e32" / Choose at least one dish or select no pre-order');
    var amt = Number(String(p.amount === null || p.amount === undefined ? '' : p.amount).replace(/[,\s]/g, ''));
    if (!isFinite(amt) || amt <= 0 || amt > 1000000) throw webUserError_('\u0e01\u0e23\u0e38\u0e13\u0e32\u0e01\u0e23\u0e2d\u0e01\u0e22\u0e2d\u0e14\u0e17\u0e35\u0e48\u0e42\u0e2d\u0e19 (\u0e1a\u0e32\u0e17) / Please enter the amount transferred');
    v.amount = Math.round(amt * 100) / 100;
    v.reference = webClean_(p.reference, 120);
    if (!v.reference) throw webUserError_('\u0e01\u0e23\u0e38\u0e13\u0e32\u0e01\u0e23\u0e2d\u0e01\u0e40\u0e27\u0e25\u0e32\u0e17\u0e35\u0e48\u0e42\u0e2d\u0e19\u0e41\u0e25\u0e30\u0e40\u0e25\u0e02\u0e2d\u0e49\u0e32\u0e07\u0e2d\u0e34\u0e07 / Please enter transfer time & reference no.');
    if (p.confirm !== true && p.confirm !== 'true') throw webUserError_('\u0e01\u0e23\u0e38\u0e13\u0e32\u0e22\u0e37\u0e19\u0e22\u0e31\u0e19\u0e27\u0e48\u0e32\u0e42\u0e2d\u0e19\u0e21\u0e31\u0e14\u0e08\u0e33\u0e41\u0e25\u0e49\u0e27 / Please confirm the deposit transfer');
  }
  return v;
}

function webOrderNote_(v) {
  if (v.preorder) {
    var parts = ['\u0e22\u0e2d\u0e14\u0e2d\u0e32\u0e2b\u0e32\u0e23 ' + v.foodTotal + ' \u0e1a\u0e32\u0e17: ' + v.lines.map(function (l) { return l.name + ' x ' + l.qty; }).join(' ; ')];
    parts.push('\u0e2d\u0e49\u0e32\u0e07\u0e2d\u0e34\u0e07\u0e42\u0e2d\u0e19: ' + v.reference);
    return parts.join(' | ');
  }
  return '\u0e44\u0e21\u0e48\u0e2a\u0e31\u0e48\u0e07\u0e2d\u0e32\u0e2b\u0e32\u0e23\u0e25\u0e48\u0e27\u0e07\u0e2b\u0e19\u0e49\u0e32 (\u0e02\u0e31\u0e49\u0e19\u0e15\u0e48\u0e33 ' + v.minSpend + ' \u0e1a\u0e32\u0e17 \u0e08\u0e48\u0e32\u0e22\u0e17\u0e35\u0e48\u0e23\u0e49\u0e32\u0e19)';
}

// ------------------------------------------------------------------ rows

function webBookingCode_(cfg, now, existingCodes) {
  var prefix = (cfg.key === 'ratch' ? 'RT-' : 'MN-') + Utilities.formatDate(now, WEB_TZ, 'yyMMdd') + '-';
  var max = 0;
  for (var i = 0; i < existingCodes.length; i++) {
    var c = String(existingCodes[i] || '');
    if (c.indexOf(prefix) === 0) {
      var n = parseInt(c.substring(prefix.length), 10);
      if (n > max) max = n;
    }
  }
  var s = String(max + 1);
  while (s.length < 3) s = '0' + s;
  return prefix + s;
}

// queue number = running number per branch per visit date (1, 2, 3 ...)
function webQueueNo_(cfg, recs, dmy) {
  var count = 0, max = 0;
  recs.forEach(function (r) {
    if (r.branchKey !== cfg.key || webNormDate_(r.date) !== dmy) return;
    count++;
    var n = parseInt(r.queue, 10);
    if (isFinite(n) && n > max) max = n;
  });
  return Math.max(count, max) + 1;
}

function webBuildRecord_(cfg, v, now, code, queue) {
  return {
    ts: now,
    code: code,
    queue: queue,
    branch: cfg.name,
    channel: WEB_CHANNEL,
    staff: '',
    date: v.dmy,
    slot: v.slot,
    zone: v.zone.short || v.zone.label,
    name: webCell_(v.name),
    phone: v.phone,
    line: webCell_(v.line),
    guests: v.guests,
    tables: v.tables,
    special: webCell_(v.special),
    preorder: v.preorder ? WEB_PREORDER_YES : WEB_PREORDER_NO,
    depStatus: v.preorder ? WEB_DEPOSIT_WAIT : WEB_DEPOSIT_NONE,
    depAmount: v.amount || 0,
    ref: webCell_(v.reference),
    status: WEB_STATUS_PENDING,
    tableNo: '',
    note: v.preorder ? '' : webOrderNote_(v),
    recorder: WEB_RECORDER,
    foodTotal: v.foodTotal,
    foodLines: v.lines.map(function (l) { return l.name + ' x ' + l.qty; }).join('\n')
  };
}

// same booking (branch + phone + name + date + slot) written in the last 5 minutes -> treat as double tap
function webFindDuplicate_(cfg, recs, v, nowMs) {
  var pk = v.phone.slice(-9);
  for (var i = recs.length - 1; i >= 0; i--) {
    var r = recs[i];
    if (r.branchKey !== cfg.key) continue;
    if (webNormDate_(r.date) !== v.dmy) continue;
    if (webNormSlot_(r.slot) !== v.slot) continue;
    if (String(r.phone).replace(/\D/g, '').slice(-9) !== pk) continue;
    if (String(r.name).replace(/^'/, '').trim() !== v.name) continue;
    var t = (Object.prototype.toString.call(r.ts) === '[object Date]') ? r.ts.getTime() : NaN;
    if (isFinite(t) && Math.abs(nowMs - t) <= WEB_DUP_WINDOW_MS) return String(r.code);
  }
  return '';
}

// ------------------------------------------------------------------ LINE

function webLineText_(cfg, v, code, sheetId) {
  var t = [];
  t.push('\ud83d\udd14 \u0e08\u0e2d\u0e07\u0e43\u0e2b\u0e21\u0e48 ' + cfg.name);
  t.push('\u0e23\u0e2b\u0e31\u0e2a: ' + code);
  t.push('\u0e0a\u0e37\u0e48\u0e2d: ' + v.name);
  t.push('\u0e42\u0e17\u0e23: ' + v.phone);
  if (cfg.key === 'garden') {
    t.push('\u0e27\u0e31\u0e19\u0e40\u0e27\u0e25\u0e32: ' + v.dmy + ' | ' + v.slot + ' | ' + v.zone.label);
    t.push('\u0e08\u0e33\u0e19\u0e27\u0e19: ' + v.guests + ' \u0e17\u0e48\u0e32\u0e19');
  } else {
    t.push('\u0e27\u0e31\u0e19\u0e40\u0e27\u0e25\u0e32: ' + v.dmy + ' | ' + v.slot);
    t.push('\u0e08\u0e33\u0e19\u0e27\u0e19: ' + v.guests + ' \u0e17\u0e48\u0e32\u0e19 (' + v.tables + ' \u0e42\u0e15\u0e4a\u0e30)');
  }
  t.push('\u0e0a\u0e48\u0e2d\u0e07\u0e17\u0e32\u0e07: ' + WEB_CHANNEL);
  if (v.special) t.push('\u0e04\u0e27\u0e32\u0e21\u0e15\u0e49\u0e2d\u0e07\u0e01\u0e32\u0e23\u0e1e\u0e34\u0e40\u0e28\u0e29: ' + v.special);
  if (v.preorder) {
    t.push('\u0e22\u0e2d\u0e14\u0e2d\u0e32\u0e2b\u0e32\u0e23: ' + v.foodTotal + ' \u0e1a\u0e32\u0e17');
    var o = v.lines.map(function (l) { return l.name + ' x ' + l.qty; }).join('\n');
    if (o.length > 3000) o = o.substring(0, 3000) + '...';
    if (o) t.push(o);
    t.push('\u0e21\u0e31\u0e14\u0e08\u0e33: ' + (v.amount || 0) + ' \u0e1a\u0e32\u0e17');
    t.push('\u0e2d\u0e49\u0e32\u0e07\u0e2d\u0e34\u0e07\u0e01\u0e32\u0e23\u0e42\u0e2d\u0e19: ' + v.reference);
  } else {
    t.push('\u0e2d\u0e32\u0e2b\u0e32\u0e23: \u0e44\u0e21\u0e48\u0e2a\u0e31\u0e48\u0e07\u0e25\u0e48\u0e27\u0e07\u0e2b\u0e19\u0e49\u0e32 (\u0e02\u0e31\u0e49\u0e19\u0e15\u0e48\u0e33 ' + v.minSpend + ' \u0e1a\u0e32\u0e17 \u0e08\u0e48\u0e32\u0e22\u0e17\u0e35\u0e48\u0e23\u0e49\u0e32\u0e19)');
  }
  t.push('');
  t.push('\ud83d\udccb Sheet: https://docs.google.com/spreadsheets/d/' + sheetId + '/edit');
  return t.join('\n');
}

function webPushLine_(cfg, v, code, sheetId) {
  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty('LINE_CHANNEL_ACCESS_TOKEN') || props.getProperty('CHANNEL_ACCESS_TOKEN');
  var to = cfg.key === 'ratch'
    ? (props.getProperty('RT_TARGET_GROUP_ID') || props.getProperty('TARGET_USER_ID'))
    : (props.getProperty('TARGET_GROUP_ID') || props.getProperty('TARGET_USER_ID'));
  if (!token || !to) {
    Logger.log('webPushLine_: skipped (missing token or target)');
    return 0;
  }
  var res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + token },
    payload: JSON.stringify({ to: to, messages: [{ type: 'text', text: webLineText_(cfg, v, code, sheetId) }] }),
    muteHttpExceptions: true
  });
  var rc = res.getResponseCode();
  Logger.log('webPushLine_ HTTP ' + rc + ' ' + res.getContentText());
  return rc;
}

// The old Google Forms read the old sheet layouts, so they are no longer synced (kept as a no-op).
function webSyncForms_(cfg) {}

// ------------------------------------------------------------------ submit

function webSummary_(cfg, v, code, duplicate) {
  return {
    ok: true,
    duplicate: !!duplicate,
    code: code,
    branch: cfg.name,
    name: v.name,
    phone: v.phone,
    dmy: v.dmy,
    slot: v.slot,
    zone: v.zone.label,
    guests: v.guests,
    tables: v.tables,
    preorder: v.preorder,
    lines: v.lines,
    foodTotal: v.foodTotal,
    amount: v.amount,
    reference: v.reference,
    minSpend: v.minSpend,
    depositRange: v.depositRange
  };
}

// google.script.run entry point
function webSubmitBooking(payload) {
  var cfg = webCfg_(payload && payload.branch);
  var v, code = '', duplicate = false, sheetId = '';
  try {
    var now = new Date();
    v = webValidate_(cfg, payload, now);
    var lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      var m = webOpenMaster_();
      sheetId = m.id;
      var rows = webReadRows_(m);
      now = new Date();
      var dupCode = webFindDuplicate_(cfg, rows, v, now.getTime());
      if (dupCode) {
        code = dupCode;
        duplicate = true;
      } else {
        // capacity is checked again here, inside the lock
        var usage = webLoadUsage_(cfg, rows);
        var zs = webZoneStatus_(cfg, v.zone, usage, v.dmy, v.slot, v.guests);
        if (zs.state === 'full') throw webUserError_('\u0e23\u0e2d\u0e1a\u0e19\u0e35\u0e49\u0e40\u0e15\u0e47\u0e21\u0e41\u0e25\u0e49\u0e27 \u0e01\u0e23\u0e38\u0e13\u0e32\u0e40\u0e25\u0e37\u0e2d\u0e01\u0e23\u0e2d\u0e1a/\u0e42\u0e0b\u0e19\u0e2d\u0e37\u0e48\u0e19 / This slot is full, please pick another');
        if (zs.state === 'nofit') throw webUserError_('\u0e17\u0e35\u0e48\u0e19\u0e31\u0e48\u0e07\u0e40\u0e2b\u0e25\u0e37\u0e2d\u0e44\u0e21\u0e48\u0e1e\u0e2d\u0e2a\u0e33\u0e2b\u0e23\u0e31\u0e1a ' + v.guests + ' \u0e17\u0e48\u0e32\u0e19 (\u0e40\u0e2b\u0e25\u0e37\u0e2d ' + zs.remaining + ' ' + (zs.unit === 'tables' ? '\u0e42\u0e15\u0e4a\u0e30' : '\u0e17\u0e35\u0e48\u0e19\u0e31\u0e48\u0e07') + ') / Not enough capacity left for this party');
        code = webBookingCode_(cfg, now, rows.map(function (r) { return r.code; }));
        var target = webAppendRecords_(m, [webBuildRecord_(cfg, v, now, code, webQueueNo_(cfg, rows, v.dmy))]);
        Logger.log('webSubmitBooking: saved ' + code + ' row ' + target + ' (' + cfg.key + ')');
      }
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    if (err && err.webUser) return { ok: false, error: err.message };
    Logger.log('webSubmitBooking failed: ' + err + (err && err.stack ? '\n' + err.stack : ''));
    return { ok: false, error: '\u0e23\u0e30\u0e1a\u0e1a\u0e02\u0e31\u0e14\u0e02\u0e49\u0e2d\u0e07 \u0e44\u0e21\u0e48\u0e2a\u0e32\u0e21\u0e32\u0e23\u0e16\u0e1a\u0e31\u0e19\u0e17\u0e36\u0e01\u0e01\u0e32\u0e23\u0e08\u0e2d\u0e07\u0e44\u0e14\u0e49 \u0e01\u0e23\u0e38\u0e13\u0e32\u0e25\u0e2d\u0e07\u0e43\u0e2b\u0e21\u0e48\u0e2b\u0e23\u0e37\u0e2d\u0e15\u0e34\u0e14\u0e15\u0e48\u0e2d\u0e23\u0e49\u0e32\u0e19\u0e17\u0e32\u0e07 LINE / System error, please try again or contact us on LINE' };
  }
  if (!duplicate) {
    try { webPushLine_(cfg, v, code, sheetId); } catch (e2) { Logger.log('LINE push failed: ' + e2); }
    webSyncForms_(cfg);
  }
  return webSummary_(cfg, v, code, duplicate);
}

// google.script.run entry point (loaded on step 3 only, keeps the first page light)
function webGetQr() {
  return typeof WEB_QR_DATA_URI === 'string' ? WEB_QR_DATA_URI : '';
}

// ------------------------------------------------------------------ page

function webBootJson_(branch) {
  var cfg = webCfg_(branch);
  var now = new Date();
  var boot = {
    branch: cfg.key,
    name: cfg.name,
    slots: cfg.slots,
    maxGuests: cfg.maxGuests,
    slotGuestCap: cfg.slotGuestCap,
    zones: cfg.zones.map(function (z) { return { key: z.key, label: z.label, cap: z.cap, unit: z.unit, note: z.note }; }),
    today: webNowParts_(now).iso,
    dates: webDates_(now).map(function (iso) { return { iso: iso, dow: webDayOfWeek_(iso) }; }),
    depositPerTable: WEB_DEPOSIT_PER_TABLE,
    menu: webMenu_(cfg.key)
  };
  return webJsonSafe_(JSON.stringify(boot));
}

// JSON that is safe inside <script> and pure ASCII
function webJsonSafe_(json) {
  return json.replace(/[\u007f-\uffff]/g, function (c) {
    return '\\u' + ('0000' + c.charCodeAt(0).toString(16)).slice(-4);
  }).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

// ------------------------------------------------------------------ public JSON API
// Used by the static frontend (GitHub Pages). GET  ?api=ping | availability
//                                              POST text/plain JSON {api:'submit', ...booking}
// POST arrives in doPost (Ratchayothin.gs) which delegates here when webIsApiPost_(e) is true.

var WEB_API_VERSION = '2026-10-04-api1';
var WEB_RATE_SUBMIT_PER_MIN = 20;      // all visitors together
var WEB_RATE_PHONE_PER_10MIN = 5;      // one phone number
var WEB_RATE_AVAIL_PER_MIN = 150;      // all visitors together (cache hits are not counted)
var WEB_AVAIL_CACHE_SEC = 8;

function webJsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// short checksum of "id:price" for every item; lets the static page notice an outdated menu copy
function webMenuVersion_(branch) {
  var h = 5381, s = '';
  webMenu_(branch).forEach(function (c) { c.items.forEach(function (it) { s += it[0] + ':' + it[4] + ';'; }); });
  for (var i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

// true = allowed. Best effort counter in CacheService (not atomic, fine as a brake).
function webRateAllow_(key, limit, ttlSec) {
  try {
    var cache = CacheService.getScriptCache();
    var n = Number(cache.get(key) || 0);
    if (n >= limit) return false;
    cache.put(key, String(n + 1), ttlSec);
    return true;
  } catch (err) {
    Logger.log('webRateAllow_ skipped: ' + err);
    return true;
  }
}

function webMinuteKey_(prefix) {
  return prefix + Math.floor(new Date().getTime() / 60000);
}

function webAvailVersion_() {
  try { return CacheService.getScriptCache().get('web_av_ver') || '0'; } catch (err) { return '0'; }
}

function webBumpAvailVersion_() {
  try { CacheService.getScriptCache().put('web_av_ver', String(new Date().getTime()), 21600); } catch (err) { Logger.log('bump skipped: ' + err); }
}

function webNormBranch_(b) {
  b = String(b || '').toLowerCase();
  return (b === 'ratch' || b === 'ratchayothin') ? 'ratch' : 'garden';
}

function webApiGet_(e) {
  var p = (e && e.parameter) || {};
  var api = String(p.api || '').toLowerCase();
  try {
    if (api === 'ping') {
      return webJsonOut_({ ok: true, api: WEB_API_VERSION, time: Utilities.formatDate(new Date(), WEB_TZ, "yyyy-MM-dd'T'HH:mm:ss"), menu: { garden: webMenuVersion_('garden'), ratch: webMenuVersion_('ratch') } });
    }
    if (api === 'availability') {
      var branch = webNormBranch_(p.b);
      var g = Math.floor(Number(p.guests));
      if (!isFinite(g) || g < 1) g = 1;
      var date = String(p.date || '').replace(/[^0-9\-]/g, '').slice(0, 10);
      var cacheKey = 'web_av_' + webAvailVersion_() + '_' + branch + '_' + date + '_' + g;
      var cache = null, hit = null;
      try { cache = CacheService.getScriptCache(); hit = cache.get(cacheKey); } catch (err0) { cache = null; }
      if (hit) return ContentService.createTextOutput(hit).setMimeType(ContentService.MimeType.JSON);
      if (!webRateAllow_(webMinuteKey_('web_rl_av_'), WEB_RATE_AVAIL_PER_MIN, 120)) {
        return webJsonOut_({ ok: false, error: '\u0e21\u0e35\u0e1c\u0e39\u0e49\u0e43\u0e0a\u0e49\u0e07\u0e32\u0e19\u0e08\u0e33\u0e19\u0e27\u0e19\u0e21\u0e32\u0e01 \u0e01\u0e23\u0e38\u0e13\u0e32\u0e23\u0e2d\u0e2a\u0e31\u0e01\u0e04\u0e23\u0e39\u0e48\u0e41\u0e25\u0e49\u0e27\u0e25\u0e2d\u0e07\u0e43\u0e2b\u0e21\u0e48 / Busy, please retry in a moment' });
      }
      var res = webGetAvailability(branch, date, g);
      res.menuVersion = webMenuVersion_(branch);
      var out = JSON.stringify(res);
      if (res.ok && cache) { try { cache.put(cacheKey, out, WEB_AVAIL_CACHE_SEC); } catch (err1) { /* too big or quota: ignore */ } }
      return ContentService.createTextOutput(out).setMimeType(ContentService.MimeType.JSON);
    }
    return webJsonOut_({ ok: false, error: 'unknown api' });
  } catch (err) {
    Logger.log('webApiGet_ failed: ' + err);
    return webJsonOut_({ ok: false, error: '\u0e23\u0e30\u0e1a\u0e1a\u0e02\u0e31\u0e14\u0e02\u0e49\u0e2d\u0e07 \u0e25\u0e2d\u0e07\u0e43\u0e2b\u0e21\u0e48\u0e2d\u0e35\u0e01\u0e04\u0e23\u0e31\u0e49\u0e07 / Server error' });
  }
}

function webParseBody_(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) return null;
    var o = JSON.parse(e.postData.contents);
    return (o && typeof o === 'object') ? o : null;
  } catch (err) {
    return null;
  }
}

// used by doPost in Ratchayothin.gs to tell a booking call from a LINE webhook
function webIsApiPost_(e) {
  var o = webParseBody_(e);
  return !!(o && o.api === 'submit');
}

function webApiPost_(e) {
  try {
    var o = webParseBody_(e);
    if (!o || o.api !== 'submit') return webJsonOut_({ ok: false, error: 'bad request' });
    var payload = (o.payload && typeof o.payload === 'object') ? o.payload : o;
    if (!webRateAllow_(webMinuteKey_('web_rl_sub_'), WEB_RATE_SUBMIT_PER_MIN, 120)) {
      return webJsonOut_({ ok: false, error: '\u0e21\u0e35\u0e1c\u0e39\u0e49\u0e43\u0e0a\u0e49\u0e07\u0e32\u0e19\u0e08\u0e33\u0e19\u0e27\u0e19\u0e21\u0e32\u0e01 \u0e01\u0e23\u0e38\u0e13\u0e32\u0e23\u0e2d\u0e2a\u0e31\u0e01\u0e04\u0e23\u0e39\u0e48\u0e41\u0e25\u0e49\u0e27\u0e25\u0e2d\u0e07\u0e43\u0e2b\u0e21\u0e48 / Busy, please retry in a moment' });
    }
    var digits = String(payload.phone || '').replace(/\D/g, '').slice(0, 15);
    if (digits && !webRateAllow_('web_rl_ph_' + digits, WEB_RATE_PHONE_PER_10MIN, 600)) {
      return webJsonOut_({ ok: false, error: '\u0e2a\u0e48\u0e07\u0e04\u0e33\u0e02\u0e2d\u0e1a\u0e48\u0e2d\u0e22\u0e40\u0e01\u0e34\u0e19\u0e44\u0e1b \u0e01\u0e23\u0e38\u0e13\u0e32\u0e23\u0e2d 10 \u0e19\u0e32\u0e17\u0e35\u0e2b\u0e23\u0e37\u0e2d\u0e15\u0e34\u0e14\u0e15\u0e48\u0e2d\u0e23\u0e49\u0e32\u0e19\u0e17\u0e32\u0e07 LINE / Too many attempts, please wait 10 minutes or contact us on LINE' });
    }
    var res = webSubmitBooking(payload);
    if (res && res.ok && !res.duplicate) webBumpAvailVersion_();
    return webJsonOut_(res);
  } catch (err) {
    Logger.log('webApiPost_ failed: ' + err + (err && err.stack ? '\n' + err.stack : ''));
    return webJsonOut_({ ok: false, error: '\u0e23\u0e30\u0e1a\u0e1a\u0e02\u0e31\u0e14\u0e02\u0e49\u0e2d\u0e07 \u0e25\u0e2d\u0e07\u0e43\u0e2b\u0e21\u0e48\u0e2d\u0e35\u0e01\u0e04\u0e23\u0e31\u0e49\u0e07 / Server error' });
  }
}

function doGet(e) {
  if (e && e.parameter && e.parameter.api) return webApiGet_(e);
  var b = (e && e.parameter && e.parameter.b) ? String(e.parameter.b).toLowerCase() : 'garden';
  var cfg = webCfg_(b === 'ratch' || b === 'ratchayothin' ? 'ratch' : 'garden');
  var t = HtmlService.createTemplateFromFile('Index');
  t.bootJson = webBootJson_(cfg.key);
  return t.evaluate()
    .setTitle(cfg.title)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

// Run once from the editor: writes the header row of 'Master Database' (only if row 1 does not match)
// and adds the branch dropdown. Never touches booking rows.
function webSetupMasterHeader() {
  var ss = SpreadsheetApp.openById(webSheetId_());
  var sh = ss.getSheetByName(WEB_MASTER) || ss.insertSheet(WEB_MASTER);
  var names = WEB_COLS.map(function (c) { return c[1]; });
  var cur = sh.getRange(1, 1, 1, names.length).getValues()[0].map(function (h) { return String(h).trim(); });
  if (cur.join('|') !== names.join('|')) sh.getRange(1, 1, 1, names.length).setValues([names]);
  sh.setFrozenRows(1);
  var idx = webHeaderIndex_(sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), names.length)).getValues()[0]);
  var rule = SpreadsheetApp.newDataValidation()
    .requireValueInList([WEB_BRANCHES.ratch.name, WEB_BRANCHES.garden.name], true).setAllowInvalid(false).build();
  sh.getRange(2, idx.branch + 1, sh.getMaxRows() - 1, 1).setDataValidation(rule);
  Logger.log('Master Database header OK (' + names.length + ' columns)');
}

// Run once from the editor after pasting: checks the files, the sheet, properties and the menu
function webCheckSetup() {
  var files = [
    ['WebMenuData.gs', typeof WEB_MENU_GARDEN !== 'undefined' && typeof WEB_MENU_RATCH !== 'undefined'],
    ['WebQr.gs (only for the old Apps Script page)', typeof WEB_QR_DATA_URI === 'string'],
    ['doPost(e) -> webApiPost_ (Ratchayothin.gs or own file)', typeof doPost === 'function']
  ];
  files.forEach(function (f) { Logger.log((f[1] ? 'OK      ' : 'MISSING ') + f[0]); });
  Logger.log('spreadsheet id: ' + (webSheetId_() ? webSheetId_() : 'MISSING (set Script property RT_SHEET_ID)'));
  try {
    var m = webOpenMaster_();
    var rows = webReadRows_(m);
    var count = { ratch: 0, garden: 0, none: 0 };
    rows.forEach(function (r) { count[r.branchKey || 'none']++; });
    Logger.log('Master Database OK: ' + rows.length + ' rows (Ratchayothin ' + count.ratch + ', Garden ' + count.garden + ', no branch ' + count.none + ')');
  } catch (err) {
    Logger.log('Master Database PROBLEM ' + err);
  }
  ['garden', 'ratch'].forEach(function (b) {
    var cfg = webCfg_(b);
    var menu = 'menu MISSING (paste WebMenuData.gs)';
    try { menu = Object.keys(webMenuIndex_(b)).length + ' menu items'; } catch (e) { /* reported above */ }
    var av = webGetAvailability(b, '', 2);
    Logger.log(cfg.name + ': ' + menu + ', availability ok=' + av.ok + (av.ok ? ' open days=' + av.days.filter(function (d) { return d.open; }).length : ' ' + av.error));
  });
  var props = PropertiesService.getScriptProperties();
  ['LINE_CHANNEL_ACCESS_TOKEN', 'TARGET_GROUP_ID', 'TARGET_USER_ID', 'RT_SHEET_ID', 'RT_TARGET_GROUP_ID', 'BOOKING_SHEET_ID'].forEach(function (k) {
    Logger.log('property ' + k + ': ' + (props.getProperty(k) ? 'set' : 'MISSING'));
  });
}

// Run ONCE from the editor after deploying: copies upcoming (today or later, not cancelled) Garden
// bookings from the old Garden sheet's 'Master Database' (18 columns) into the shared Master Database
// with branch = Mana Garden. Safe to run again: rows already copied (same code, or same
// date+slot+phone+name) are skipped.
function webMigrateGardenUpcoming() {
  var cfg = webCfg_('garden');
  var props = PropertiesService.getScriptProperties();
  var oldId = (typeof SHEET_ID !== 'undefined' && SHEET_ID) ? SHEET_ID : (props.getProperty('GARDEN_SHEET_ID') || '');
  if (!oldId) throw new Error('Old Garden sheet id not found (SHEET_ID or GARDEN_SHEET_ID)');
  var m = webOpenMaster_();
  if (oldId === m.id) throw new Error('Old Garden sheet is the booking spreadsheet itself');
  var oldSh = SpreadsheetApp.openById(oldId).getSheetByName(WEB_MASTER);
  if (!oldSh) throw new Error('Old Garden sheet has no Master Database tab');
  var last = oldSh.getLastRow();
  var oldRows = last >= 2 ? oldSh.getRange(2, 1, last - 1, 18).getValues() : [];

  var keyOf = function (dmy, slot, phone, name) {
    return dmy + '|' + slot + '|' + String(phone).replace(/\D/g, '').slice(-9) + '|' + String(name).replace(/^'/, '').trim();
  };
  var recs = webReadRows_(m);
  var have = {};
  recs.forEach(function (r) {
    if (r.branchKey !== 'garden') return;
    if (r.code) have['code:' + String(r.code)] = true;
    have[keyOf(webNormDate_(r.date), webNormSlot_(r.slot), r.phone, r.name)] = true;
  });

  var todayIso = Utilities.formatDate(new Date(), WEB_TZ, 'yyyy-MM-dd');
  var out = [];
  oldRows.forEach(function (r) {
    // old Garden layout: A ts, B channel, C code, D name, E phone, F LINE, G date, H slot, I guests,
    // J zone, K special, L deposit status, M amount, N -, O status, P -, Q note, R recorder
    var status = String(r[14] === null || r[14] === undefined ? '' : r[14]);
    if (status.indexOf(WEB_CANCEL_WORD) > -1) return;
    var dmy = webNormDate_(r[6]), slot = webNormSlot_(r[7]);
    if (!dmy || !slot) return;
    var p = dmy.split('/');
    if (p[2] + '-' + webPad2_(p[1]) + '-' + webPad2_(p[0]) < todayIso) return;
    if (r[2] && have['code:' + String(r[2])]) return;
    var k = keyOf(dmy, slot, r[4], r[3]);
    if (have[k]) return;
    have[k] = true;
    var guests = webSeats_(r[8]);
    var zoneText = String(r[9] || '');
    var zone = webZoneByKey_(cfg, webGardenZoneKey_(zoneText));
    var rec = {
      ts: r[0], code: r[2], branch: cfg.name, channel: r[1], date: dmy, slot: slot,
      zone: zoneText || zone.label, name: r[3], phone: String(r[4] === null || r[4] === undefined ? '' : r[4]),
      line: r[5], guests: r[8], tables: zone.unit === 'tables' ? webTablesFor_(guests) : '',
      special: r[10], depStatus: r[11], depAmount: r[12] || 0, status: status,
      note: [r[16], (r[13] && r[13] !== '-') ? r[13] : '', (r[15] && r[15] !== '-') ? r[15] : '']
        .filter(function (x) { return x !== '' && x !== null && x !== undefined; }).join(' | '),
      recorder: r[17] || 'migrated'
    };
    rec.queue = webQueueNo_(cfg, recs, dmy);
    recs.push({ branchKey: 'garden', date: dmy, queue: rec.queue });
    out.push(rec);
  });
  webAppendRecords_(m, out);
  Logger.log('webMigrateGardenUpcoming: copied ' + out.length + ' upcoming Garden booking(s) of ' + oldRows.length + ' old rows');
  return out.length;
}
