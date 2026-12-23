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
 * Soft dependencies (used only if present): SHEET_ID + loadUsage_() (SlotBlocking.gs),
 * updateAvailableSlots(), updateSlotsRatch().
 * Script properties: LINE_CHANNEL_ACCESS_TOKEN / CHANNEL_ACCESS_TOKEN, TARGET_GROUP_ID,
 * TARGET_USER_ID, RT_SHEET_ID, RT_TARGET_GROUP_ID (optional GARDEN_SHEET_ID if SHEET_ID is missing).
 * Every top-level name starts with web / WEB_ to avoid clashing with the other files.
 */

var WEB_TZ = 'Asia/Bangkok';
var WEB_DAYS_AHEAD = 30;
var WEB_MASTER = 'Master Database';
var WEB_CHANNEL = '\u0e40\u0e27\u0e47\u0e1a Web';
var WEB_RECORDER = 'Web';
var WEB_STATUS_PENDING = '\u0e23\u0e2d\u0e22\u0e37\u0e19\u0e22\u0e31\u0e19';
var WEB_STATUS_CONFIRMED = '\u0e22\u0e37\u0e19\u0e22\u0e31\u0e19\u0e41\u0e25\u0e49\u0e27';
var WEB_STATUS_CANCELLED = '\u0e22\u0e01\u0e40\u0e25\u0e34\u0e01';
var WEB_DEPOSIT_WAIT = '\u0e23\u0e2d\u0e15\u0e23\u0e27\u0e08\u0e2a\u0e2d\u0e1a\u0e2a\u0e25\u0e34\u0e1b';
var WEB_DEPOSIT_NONE = '\u0e44\u0e21\u0e48\u0e15\u0e49\u0e2d\u0e07\u0e21\u0e31\u0e14\u0e08\u0e33';
var WEB_CANCEL_WORD = '\u0e22\u0e01\u0e40\u0e25\u0e34\u0e01';
var WEB_SLIP_FOLDER_NAME = 'MANA Booking Slips';
var WEB_SLIP_MAX_BYTES = 5 * 1024 * 1024;
var WEB_SLIP_MIMES = ['image/jpeg', 'image/png', 'image/webp'];
var WEB_DEFAULT_RT_SHEET_ID = '1T-gB3TEeho61NTtK35bBNTmsML5DL8dm7s956yqu1n8';
var WEB_DEFAULT_KDS_URL = 'https://script.google.com/macros/s/AKfycbwXXEVJVTPfU4jF4Uh4ZMD-Je3wmGibKjgNpbv8CZ-JVAKJMdzHj350H1JzS8FbWzB_/exec';
var WEB_DUP_WINDOW_MS = 5 * 60 * 1000;
var WEB_MAX_QTY = 99;
var WEB_MAX_LINES = 120;
var WEB_DEPOSIT_PER_TABLE = [300, 500];

var WEB_BRANCHES = {
  garden: {
    key: 'garden',
    name: 'Mana Garden',
    title: 'Mana Garden | \u0e08\u0e2d\u0e07\u0e42\u0e15\u0e4a\u0e30 & \u0e2a\u0e31\u0e48\u0e07\u0e2d\u0e32\u0e2b\u0e32\u0e23',
    slots: ['17:00 - 19:00', '19:00 - 21:00', '21:00 - 23:00'],
    maxGuests: 50,
    slotGuestCap: 0,
    statusIdx: 14,
    cols: 18,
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
    statusIdx: 15,
    cols: 21,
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

// id -> {id, th, en, zh, price, station}
function webStationForCat_(c, itemName) {
  var name = String(itemName || '');
  var catText = String((c && (c.th || '') + ' ' + (c.en || '')) || '');
  if (/pizza|พิซซ่า|披萨/i.test(catText + ' ' + name)) return 'PIZZA';
  if ((c && c.type === 'drink') || /cake|bakery|dessert|beverage|drink|น้ำ|เค้ก|เบเกอรี่|กาแฟ|ชา|ไวน์|เบียร์/i.test(catText)) return 'BAR';
  return 'KITCHEN';
}

function webMenuIndex_(branch) {
  if (WEB_MENU_INDEX_CACHE_[branch]) return WEB_MENU_INDEX_CACHE_[branch];
  var idx = {};
  webMenu_(branch).forEach(function (c) {
    c.items.forEach(function (it) {
      idx[it[0]] = { id: it[0], th: it[1], en: it[2], zh: it[3], price: it[4], station: webStationForCat_(c, it[1] + ' ' + it[2]) };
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
    lines.push({ id: id, name: it.th, en: it.en, qty: q, price: it.price, sub: q * it.price, station: it.station || 'KITCHEN' });
    total += q * it.price;
    count += q;
  });
  if (lines.length > WEB_MAX_LINES) throw webUserError_('\u0e23\u0e32\u0e22\u0e01\u0e32\u0e23\u0e2d\u0e32\u0e2b\u0e32\u0e23\u0e21\u0e32\u0e01\u0e40\u0e01\u0e34\u0e19\u0e44\u0e1b / Too many menu lines');
  return { lines: lines, total: total, count: count };
}

// ------------------------------------------------------------------ dynamic Master Database layout (supports 25-col Ratchayothin, 21-col legacy Ratchayothin, and 18-col Garden)

function webMasterLayout_(cfg, sheet) {
  var lastCol = sheet && typeof sheet.getLastColumn === 'function' ? sheet.getLastColumn() : 0;
  var headerWidth = Math.max(lastCol || 0, cfg.cols);
  var rawHeaders = [];
  if (sheet && sheet.getLastRow() >= 1 && headerWidth > 0) {
    try {
      var hdrRange = sheet.getRange(1, 1, 1, headerWidth);
      rawHeaders = typeof hdrRange.getDisplayValues === 'function'
        ? hdrRange.getDisplayValues()[0]
        : hdrRange.getValues()[0];
    } catch (e) {
      rawHeaders = [];
    }
  }
  var col = {};
  var matchers = [
    ['timestamp', /(timestamp|ประทับเวลา|เวลาที่บันทึก|วันที่บันทึก|^เวลาที่จอง$)/i],
    ['code', /(bookingcode|รหัสการจอง|รหัสจอง|เลขที่จอง|orderid|^code$|^รหัส$)/i],
    ['queueNo', /(queueno|เลขคิว|หมายเลขคิว|^คิว$)/i],
    ['branch', /(สาขา|branch)/i],
    ['channel', /(channel|ช่องทางการจอง|ช่องทาง|source)/i],
    ['staff', /(พนักงานที่รับ|staff)/i],
    ['date', /(bookingdate|วันที่จอง|วันที่ใช้บริการ|วันที่มารับประทาน|วันจอง|วันเดือนปี|^date$|^วันที่$)/i],
    ['slot', /(timeslot|รอบเวลา|ช่วงเวลา|เวลาจอง|เวลาที่มารับประทาน|^slot$|^รอบ$|^เวลา$)/i],
    ['zone', /(โซนที่นั่ง|โซน|zone|area)/i],
    ['name', /(ชื่อลูกค้า|ชื่อผู้จอง|ชื่อนามสกุล|customer|guest|^name$|^ชื่อ$)/i],
    ['phone', /(เบอร์โทรศัพท์|เบอร์โทร|เบอร์มือถือ|เบอร์ติดต่อ|หมายเลขโทรศัพท์|telephone|mobile|phone|^tel$|^เบอร์$|^โทร$)/i],
    ['line', /(lineid|^line$|ไลน์)/i],
    ['guests', /(จำนวนท่าน|จำนวนคน|จำนวนผู้ใช้บริการ|จำนวนแขก|guests|pax|party|^จำนวน$)/i],
    ['tables', /(จำนวนโต๊ะ|โต๊ะที่ใช้|tables|^โต๊ะ$)/i],
    ['special', /(ความต้องการพิเศษ|หมายเหตุพิเศษ|special|request)/i],
    ['preorderFlag', /(^สั่งล่วงหน้า$|การสั่งล่วงหน้า|สั่งอาหารล่วงหน้าหรือไม่|preorderflag)/i],
    ['depositStatus', /(สถานะการมัดจำ|สถานะมัดจำ|depositstatus)/i],
    ['depositAmount', /(จำนวนเงินมัดจำ|ยอดมัดจำ|ยอดโอน|depositamount|deposit|^มัดจำ$|^amount$)/i],
    ['reference', /(เลขอ้างอิง|อ้างอิงการโอน|reference|^อ้างอิง$|^ref$)/i],
    ['status', /(สถานะการจอง|^status$|^สถานะ$)/i],
    ['tableNo', /(หมายเลขโต๊ะ|โต๊ะที่จัด|เลขโต๊ะ|assignedtable)/i],
    ['kdsNote', /(kdsnote|หมายเหตุร้าน|บันทึกของพนักงาน|คิวร้าน|^kds$)/i],
    ['note', /(รายละเอียดเพิ่มเติม|^หมายเหตุ$|^note$|^notes$)/i],
    ['recorder', /(ผู้บันทึก|ผู้ลงข้อมูล|recorder)/i],
    ['foodTotal', /(ยอดอาหารรวม|ยอดอาหารล่วงหน้า|ยอดอาหาร|ราคาอาหาร|foodtotal|^ยอดรวม$|^price$|^total$)/i],
    ['menu', /(รายการอาหารที่สั่ง|รายการอาหารล่วงหน้า|อาหารที่สั่งล่วงหน้า|สั่งอาหารล่วงหน้า|รายละเอียดอาหาร|รายการสั่งอาหาร|รายการอาหาร|อาหารล่วงหน้า|preorder|^เมนู$|^menu$|^items$)/i]
  ];
  var matched = 0;
  for (var idx = 0; idx < rawHeaders.length; idx++) {
    var compact = String(rawHeaders[idx] || '').trim().toLowerCase().replace(/[\s_\-/.()]/g, '');
    if (!compact) continue;
    for (var m = 0; m < matchers.length; m++) {
      var key = matchers[m][0], rx = matchers[m][1];
      if (col[key] === undefined && rx.test(compact)) {
        col[key] = idx;
        matched++;
        break;
      }
    }
  }
  if (matched >= 5) {
    return { dynamic: true, width: Math.max(rawHeaders.length, headerWidth), col: col, headers: rawHeaders };
  }
  if (cfg.key === 'garden') {
    return {
      dynamic: false,
      width: 18,
      col: {
        timestamp: 0, channel: 1, code: 2, name: 3, phone: 4, line: 5,
        date: 6, slot: 7, guests: 8, zone: 9, special: 10, depositStatus: 11,
        depositAmount: 12, reference: 13, status: 14, tableNo: 15, note: 16, recorder: 17
      },
      headers: rawHeaders
    };
  }
  return {
    dynamic: false,
    width: 21,
    col: {
      timestamp: 0, channel: 1, code: 2, name: 3, phone: 4, line: 5,
      date: 6, slot: 7, guests: 8, tables: 9, zone: 10, special: 11,
      depositStatus: 12, depositAmount: 13, reference: 14, status: 15,
      kdsNote: 16, note: 17, recorder: 18, foodTotal: 19, menu: 20
    },
    headers: rawHeaders
  };
}

// ปรับค่าให้ตรงตัวเลือก Data Validation (dropdown) ของคอลัมน์นั้น เพื่อไม่ให้ Google Sheets โยน Exception ตอนบันทึก
function webFitValidation_(sheet, targetRow, colIdx, desired, matchHints) {
  if (!sheet || colIdx === undefined || colIdx === null || colIdx < 0) return desired;
  try {
    var r = sheet.getRange(targetRow, colIdx + 1);
    var dv = typeof r.getDataValidation === 'function' ? r.getDataValidation() : null;
    if (!dv && targetRow > 2) {
      var r2 = sheet.getRange(2, colIdx + 1);
      dv = typeof r2.getDataValidation === 'function' ? r2.getDataValidation() : null;
    }
    if (!dv || typeof dv.getCriteriaType !== 'function') return desired;
    var cType = String(dv.getCriteriaType());
    if (cType !== 'VALUE_IN_LIST') return desired;
    var vals = dv.getCriteriaValues();
    var list = (vals && Array.isArray(vals[0])) ? vals[0].map(function (x) { return String(x); }) : [];
    if (!list.length) return desired;
    var want = String(desired || '');
    for (var i = 0; i < list.length; i++) {
      if (list[i] === want) return want;
    }
    var hints = (matchHints || []).concat([want]);
    for (var h = 0; h < hints.length; h++) {
      var pat = String(hints[h] || '').toLowerCase();
      if (!pat) continue;
      for (var j = 0; j < list.length; j++) {
        if (list[j].toLowerCase().indexOf(pat) > -1) return list[j];
      }
    }
    if (typeof dv.getAllowInvalid === 'function' && !dv.getAllowInvalid()) {
      return list[0];
    }
  } catch (e) {
    // ignore validation probe error
  }
  return desired;
}

function webNextAppendRow_(sheet, rows, layout) {
  var c = layout.col;
  var lastNonEmpty = 0;
  for (var i = rows.length - 1; i >= 0; i--) {
    var r = rows[i];
    var hasCode = c.code !== undefined && String(r[c.code] || '').trim() !== '';
    var hasName = c.name !== undefined && String(r[c.name] || '').trim() !== '';
    var hasPhone = c.phone !== undefined && String(r[c.phone] || '').trim() !== '';
    var hasTs = c.timestamp !== undefined && r[c.timestamp] !== '' && r[c.timestamp] !== null && r[c.timestamp] !== undefined;
    if (hasCode || hasName || hasPhone || hasTs) {
      lastNonEmpty = i + 2; // rows starts at row 2
      break;
    }
  }
  var target = lastNonEmpty >= 2 ? lastNonEmpty + 1 : 2;
  if (typeof sheet.getMaxRows === 'function' && typeof sheet.insertRowsAfter === 'function') {
    var maxR = sheet.getMaxRows();
    if (target > maxR) sheet.insertRowsAfter(maxR, Math.max(20, target - maxR));
  }
  return target;
}

// ------------------------------------------------------------------ usage / capacity

// rows of the Master Database -> {'d/M/yyyy|slot|ZONEKEY': {units, guests}}
function webUsageFromRows_(cfg, rows, layout) {
  var c = (layout && layout.col) || (cfg.key === 'garden'
    ? { status: 14, date: 6, slot: 7, guests: 8, zone: 9 }
    : { status: 15, date: 6, slot: 7, guests: 8, tables: 9, zone: 10 });
  var usage = {};
  rows.forEach(function (r) {
    var status = String(c.status !== undefined && r[c.status] !== undefined && r[c.status] !== null ? r[c.status] : '');
    if (status.indexOf(WEB_CANCEL_WORD) > -1) return;
    if (c.branch !== undefined) {
      var bText = String(r[c.branch] || '').toLowerCase();
      if (cfg.key === 'ratch' && bText && /(garden|การ์เด้น)/.test(bText) && !/(ratch|รัชโยธิน)/.test(bText)) return;
      if (cfg.key === 'garden' && layout.shared && !/(garden|การ์เด้น)/.test(bText)) return;
      if (cfg.key === 'garden' && bText && /(ratch|รัชโยธิน)/.test(bText) && !/(garden|การ์เด้น)/.test(bText)) return;
    }
    var d = webNormDate_(c.date !== undefined ? r[c.date] : ''), s = webNormSlot_(c.slot !== undefined ? r[c.slot] : '');
    if (!d || !s) return;
    var zk, units, guests;
    if (cfg.key === 'garden') {
      zk = webGardenZoneKey_(c.zone !== undefined ? r[c.zone] : '');
      var z = webZoneByKey_(cfg, zk);
      guests = webSeats_(c.guests !== undefined ? r[c.guests] : 2);
      units = z.unit === 'tables' ? Math.ceil(guests / 4) : guests;
      var gt = layout && layout.shared && c.tables !== undefined ? Number(r[c.tables]) : 0;
      if (z.unit === 'tables' && isFinite(gt) && gt > 0) units = Math.ceil(gt);
    } else {
      zk = 'RT';
      var gv = c.guests !== undefined ? r[c.guests] : '';
      guests = (gv !== '' && gv !== null && gv !== undefined && isFinite(Number(gv)) && Number(gv) > 0) ? Number(gv) : 0;
      var jv = c.tables !== undefined ? r[c.tables] : '';
      if (jv !== '' && jv !== null && jv !== undefined && isFinite(Number(jv)) && Number(jv) > 0) units = Math.ceil(Number(jv));
      else if (guests > 0) units = webTablesFor_(guests);
      else return;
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

// Script property BOOKING_SHEET_ID = one 'Master Database' tab for BOTH branches, split by the branch column.
// Not set = each branch keeps its own sheet (RT_SHEET_ID / Garden SHEET_ID).
function webSharedSheetId_() {
  return String(PropertiesService.getScriptProperties().getProperty('BOOKING_SHEET_ID') || '').trim();
}

function webSheetId_(cfg) {
  var shared = webSharedSheetId_();
  if (shared) return shared;
  return webBranchSheetId_(cfg);
}

function webBranchSheetId_(cfg) {
  var props = PropertiesService.getScriptProperties();
  if (cfg.key === 'ratch') return props.getProperty('RT_SHEET_ID') || WEB_DEFAULT_RT_SHEET_ID;
  if (typeof SHEET_ID !== 'undefined' && SHEET_ID) return SHEET_ID;
  return props.getProperty('GARDEN_SHEET_ID') || '';
}

function webOpenMaster_(cfg) {
  var id = webSheetId_(cfg);
  if (!id) throw new Error('Spreadsheet id not configured for ' + cfg.key);
  var ss = SpreadsheetApp.openById(id);
  var sh = ss.getSheetByName(WEB_MASTER);
  if (!sh) throw new Error('Master Database tab not found for ' + cfg.key);
  var layout = webMasterLayout_(cfg, sh);
  if (webSharedSheetId_()) {
    // without these columns the two branches would be mixed up, so stop instead of saving a wrong row
    var missing = ['branch', 'code', 'date', 'slot', 'zone', 'name', 'phone', 'guests', 'status', 'recorder'].filter(function (k) { return layout.col[k] === undefined; });
    if (!layout.dynamic || missing.length) throw new Error('BOOKING_SHEET_ID: Master Database is missing column(s): ' + missing.join(', '));
    layout.shared = true;
  }
  return { ss: ss, sheet: sh, id: id, layout: layout };
}

function webReadRows_(cfg, sheet, layout) {
  var last = sheet.getLastRow();
  var width = (layout && layout.width) ? layout.width : cfg.cols;
  return last >= 2 ? sheet.getRange(2, 1, last - 1, width).getValues() : [];
}

// Garden on its own sheet prefers the existing loadUsage_() (same numbers as the Google Form); otherwise the Master Database is counted
function webLoadUsage_(cfg, rows, layout) {
  if (cfg.key === 'garden' && !(layout && layout.shared) && typeof loadUsage_ === 'function') {
    var used = loadUsage_();
    var usage = {};
    Object.keys(used).forEach(function (k) { usage[k] = { units: used[k], guests: 0 }; });
    return usage;
  }
  return webUsageFromRows_(cfg, rows, layout);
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
    var m = webOpenMaster_(cfg);
    var usage = webLoadUsage_(cfg, webReadRows_(cfg, m.sheet, m.layout), m.layout);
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
  v.slip = null;
  if (p.slip && typeof p.slip === 'object' && p.slip.data) {
    var slipMime = String(p.slip.mime || 'image/jpeg').toLowerCase();
    if (WEB_SLIP_MIMES.indexOf(slipMime) < 0) throw webUserError_('\u0e2a\u0e25\u0e34\u0e1b\u0e15\u0e49\u0e2d\u0e07\u0e40\u0e1b\u0e47\u0e19\u0e44\u0e1f\u0e25\u0e4c\u0e23\u0e39\u0e1b\u0e20\u0e32\u0e1e JPEG, PNG \u0e2b\u0e23\u0e37\u0e2d WebP / Slip must be JPEG, PNG or WebP');
    v.slip = { data: String(p.slip.data).replace(/^data:[^,]*,/, ''), mime: slipMime };
  }
  if (v.preorder) {
    if (!order.lines.length) throw webUserError_('\u0e01\u0e23\u0e38\u0e13\u0e32\u0e40\u0e25\u0e37\u0e2d\u0e01\u0e2d\u0e32\u0e2b\u0e32\u0e23\u0e2d\u0e22\u0e48\u0e32\u0e07\u0e19\u0e49\u0e2d\u0e22 1 \u0e23\u0e32\u0e22\u0e01\u0e32\u0e23 \u0e2b\u0e23\u0e37\u0e2d\u0e40\u0e25\u0e37\u0e2d\u0e01 "\u0e44\u0e21\u0e48\u0e2a\u0e31\u0e48\u0e07\u0e2d\u0e32\u0e2b\u0e32\u0e23\u0e25\u0e48\u0e27\u0e07\u0e2b\u0e19\u0e49\u0e32" / Choose at least one dish or select no pre-order');
    var amt = Number(String(p.amount === null || p.amount === undefined ? '' : p.amount).replace(/[,\s]/g, ''));
    if (!isFinite(amt) || amt <= 0 || amt > 1000000) throw webUserError_('\u0e01\u0e23\u0e38\u0e13\u0e32\u0e01\u0e23\u0e2d\u0e01\u0e22\u0e2d\u0e14\u0e17\u0e35\u0e48\u0e42\u0e2d\u0e19 (\u0e1a\u0e32\u0e17) / Please enter the amount transferred');
    v.amount = Math.round(amt * 100) / 100;
    v.reference = webClean_(p.reference, 120) || (v.slip ? '\u0e41\u0e19\u0e1a\u0e2a\u0e25\u0e34\u0e1b\u0e42\u0e2d\u0e19\u0e40\u0e07\u0e34\u0e19\u0e41\u0e25\u0e49\u0e27' : '');
    if (!v.reference) throw webUserError_('\u0e01\u0e23\u0e38\u0e13\u0e32\u0e41\u0e19\u0e1a\u0e2a\u0e25\u0e34\u0e1b\u0e42\u0e2d\u0e19\u0e40\u0e07\u0e34\u0e19 \u0e2b\u0e23\u0e37\u0e2d\u0e01\u0e23\u0e2d\u0e01\u0e40\u0e27\u0e25\u0e32\u0e17\u0e35\u0e48\u0e42\u0e2d\u0e19\u0e41\u0e25\u0e30\u0e40\u0e25\u0e02\u0e2d\u0e49\u0e32\u0e07\u0e2d\u0e34\u0e07 / Please upload transfer slip or enter reference no.');
    if (p.confirm !== true && p.confirm !== 'true') throw webUserError_('\u0e01\u0e23\u0e38\u0e13\u0e32\u0e22\u0e37\u0e19\u0e22\u0e31\u0e19\u0e27\u0e48\u0e32\u0e42\u0e2d\u0e19\u0e21\u0e31\u0e14\u0e08\u0e33\u0e41\u0e25\u0e49\u0e27 / Please confirm the deposit transfer');
  }
  return v;
}

// บันทึกรูปสลิปโอนมัดจำลง Google Drive (ไฟล์ส่วนตัว) แล้วคืนลิงก์
function webSaveSlip_(slip, code) {
  if (!slip || !slip.data) return '';
  var mime = String(slip.mime || 'image/jpeg').toLowerCase();
  if (WEB_SLIP_MIMES.indexOf(mime) < 0) throw webUserError_('Slip must be JPEG, PNG or WebP');
  var bytes = Utilities.base64Decode(String(slip.data).replace(/^data:[^,]*,/, ''));
  if (!bytes || !bytes.length) throw webUserError_('Slip image is empty');
  if (bytes.length > WEB_SLIP_MAX_BYTES) throw webUserError_('\u0e44\u0e1f\u0e25\u0e4c\u0e2a\u0e25\u0e34\u0e1b\u0e43\u0e2b\u0e0d\u0e48\u0e40\u0e01\u0e34\u0e19 5 MB / Slip image exceeds 5 MB');
  var ext = mime === 'image/png' ? '.png' : (mime === 'image/webp' ? '.webp' : '.jpg');
  var safeCode = String(code || 'booking-' + new Date().getTime()).replace(/[^\w.-]/g, '_');
  try {
    var folders = DriveApp.getFoldersByName(WEB_SLIP_FOLDER_NAME);
    var folder = folders.hasNext() ? folders.next() : DriveApp.createFolder(WEB_SLIP_FOLDER_NAME);
    var blob = Utilities.newBlob(bytes, mime, safeCode + ext);
    return folder.createFile(blob).getUrl();
  } catch (err) {
    Logger.log('webSaveSlip_ failed for ' + safeCode + ': ' + err);
    return '';
  }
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

function webBuildRow_(cfg, v, now, code, slipUrl, sheet, targetRow, layout) {
  var depositStatus = v.preorder ? WEB_DEPOSIT_WAIT : WEB_DEPOSIT_NONE;
  var note = webOrderNote_(v) + (slipUrl ? ' | \u0e2a\u0e25\u0e34\u0e1b: ' + slipUrl : '');
  var ratchNote = v.preorder ? (slipUrl ? '\u0e2a\u0e25\u0e34\u0e1b: ' + slipUrl : '') : note;
  var menuText = v.lines.map(function (l) { return l.name + ' x ' + l.qty; }).join('\n');

  if (layout && layout.dynamic) {
    var c = layout.col;
    var row = new Array(layout.width);
    for (var i = 0; i < row.length; i++) row[i] = '';
    var fit = function (colIdx, val, hints) {
      return webFitValidation_(sheet, targetRow || 2, colIdx, val, hints);
    };
    if (c.timestamp !== undefined) row[c.timestamp] = now;
    if (c.code !== undefined) row[c.code] = code;
    if (c.queueNo !== undefined) row[c.queueNo] = '';
    if (c.branch !== undefined) {
      row[c.branch] = cfg.key === 'ratch'
        ? fit(c.branch, cfg.name, ['รัชโยธิน', 'ratchayothin', 'ratch'])
        : fit(c.branch, cfg.name, ['การ์เด้น', 'garden']);
    }
    if (c.channel !== undefined) row[c.channel] = fit(c.channel, WEB_CHANNEL, ['เว็บ', 'web', 'online', 'ออนไลน์']);
    if (c.date !== undefined) row[c.date] = cfg.key === 'garden' && !layout.shared ? v.iso : v.dmy;
    if (c.slot !== undefined) row[c.slot] = fit(c.slot, v.slot, [v.slot]);
    if (c.zone !== undefined) {
      var zPref = cfg.key === 'garden' ? v.zone.label : (v.zone.short || v.zone.label);
      // shared tab: its zone dropdown may only list Ratchayothin zones, and a guessed zone would break Garden's seat count
      row[c.zone] = cfg.key === 'garden' && layout.shared ? zPref : fit(c.zone, zPref, [v.zone.short || '', v.zone.label, 'ห้องแอร์', 'แอร์', 'indoor']);
    }
    if (c.name !== undefined) row[c.name] = webCell_(v.name);
    if (c.phone !== undefined) row[c.phone] = v.phone;
    if (c.line !== undefined) row[c.line] = webCell_(v.line);
    if (c.guests !== undefined) row[c.guests] = v.guests;
    if (c.tables !== undefined) row[c.tables] = v.tables;
    if (c.special !== undefined) row[c.special] = webCell_(v.special);
    if (c.preorderFlag !== undefined) {
      row[c.preorderFlag] = v.preorder
        ? fit(c.preorderFlag, 'สั่งล่วงหน้า', ['สั่งล่วงหน้า', 'สั่งอาหาร', 'สั่ง', 'ใช่', 'yes'])
        : fit(c.preorderFlag, 'ไม่สั่ง', ['ไม่สั่ง', 'ไม่ได้สั่ง', 'ไม่', 'no']);
    }
    if (c.depositStatus !== undefined) {
      row[c.depositStatus] = v.preorder
        ? fit(c.depositStatus, depositStatus, ['รอตรวจ', 'รอ', 'มัดจำ', 'pending'])
        : fit(c.depositStatus, depositStatus, ['ไม่ต้องมัดจำ', 'ไม่มี', 'ไม่', 'none']);
    }
    if (c.depositAmount !== undefined) row[c.depositAmount] = v.amount || 0;
    if (c.reference !== undefined) row[c.reference] = webCell_(v.reference);
    if (c.status !== undefined) row[c.status] = fit(c.status, WEB_STATUS_PENDING, ['รอยืนยัน', 'รอ', 'pending']);
    if (c.tableNo !== undefined) row[c.tableNo] = '';
    if (c.kdsNote !== undefined) row[c.kdsNote] = webCell_(ratchNote);
    if (c.note !== undefined) row[c.note] = webCell_(cfg.key === 'garden' ? note : ratchNote);
    if (c.recorder !== undefined) row[c.recorder] = fit(c.recorder, WEB_RECORDER, ['web', 'เว็บ', 'online', 'ระบบ']);
    if (c.foodTotal !== undefined) row[c.foodTotal] = v.foodTotal;
    if (c.menu !== undefined) row[c.menu] = webCell_(menuText);
    return row;
  }

  if (cfg.key === 'garden') {
    return [
      now,                          // A
      WEB_CHANNEL,                  // B
      code,                         // C
      webCell_(v.name),             // D
      v.phone,                      // E (text)
      webCell_(v.line),             // F
      v.iso,                        // G yyyy-MM-dd (text)
      v.slot,                       // H (text)
      v.guests,                     // I
      v.zone.label,                 // J
      webCell_(v.special),          // K
      depositStatus,                // L
      v.amount || 0,                // M
      '',                           // N
      WEB_STATUS_PENDING,           // O
      '-',                          // P
      note,                         // Q
      WEB_RECORDER                  // R
    ];
  }
  return [
    now,                            // A
    WEB_CHANNEL,                    // B
    code,                           // C
    webCell_(v.name),               // D
    v.phone,                        // E (text)
    webCell_(v.line),               // F
    v.dmy,                          // G d/M/yyyy (text)
    v.slot,                         // H (text)
    v.guests,                       // I
    v.tables,                       // J
    v.zone.short,                   // K
    webCell_(v.special),            // L
    depositStatus,                  // M
    v.amount || 0,                  // N
    webCell_(v.reference),          // O (text)
    WEB_STATUS_PENDING,             // P
    '',                             // Q (KDS queue / table note)
    ratchNote,                      // R
    WEB_RECORDER,                   // S
    v.foodTotal,                    // T
    menuText                        // U
  ];
}

// same booking (phone + name + date + slot) written in the last 5 minutes -> treat as double tap
function webFindDuplicate_(cfg, rows, v, nowMs, layout) {
  var c = (layout && layout.col) || { timestamp: 0, code: 2, name: 3, phone: 4, date: 6, slot: 7 };
  var pk = v.phone.slice(-9);
  for (var i = rows.length - 1; i >= 0; i--) {
    var r = rows[i];
    // same guest booking the other branch is not a double tap
    if (layout && layout.shared && String(r[c.code] || '').indexOf(cfg.key === 'ratch' ? 'RT-' : 'MN-') !== 0) continue;
    if (webNormDate_(r[c.date]) !== v.dmy) continue;
    if (webNormSlot_(r[c.slot]) !== v.slot) continue;
    if (String(r[c.phone] || '').replace(/\D/g, '').slice(-9) !== pk) continue;
    if (String(r[c.name] || '').replace(/^'/, '').trim() !== v.name) continue;
    var t = (Object.prototype.toString.call(r[c.timestamp]) === '[object Date]') ? r[c.timestamp].getTime() : NaN;
    if (isFinite(t) && Math.abs(nowMs - t) <= WEB_DUP_WINDOW_MS) return String(r[c.code] || '');
  }
  return '';
}

// ------------------------------------------------------------------ LINE

function webLineText_(cfg, v, code, sheetId, slipUrl) {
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
    if (slipUrl) t.push('\ud83e\uddfe \u0e2a\u0e25\u0e34\u0e1b: ' + slipUrl);
  } else {
    t.push('\u0e2d\u0e32\u0e2b\u0e32\u0e23: \u0e44\u0e21\u0e48\u0e2a\u0e31\u0e48\u0e07\u0e25\u0e48\u0e27\u0e07\u0e2b\u0e19\u0e49\u0e32 (\u0e02\u0e31\u0e49\u0e19\u0e15\u0e48\u0e33 ' + v.minSpend + ' \u0e1a\u0e32\u0e17 \u0e08\u0e48\u0e32\u0e22\u0e17\u0e35\u0e48\u0e23\u0e49\u0e32\u0e19)');
  }
  if (cfg.key === 'ratch') t.push('\u23f3 \u0e2a\u0e48\u0e07\u0e40\u0e02\u0e49\u0e32\u0e2b\u0e19\u0e49\u0e32\u0e08\u0e2d KDS \u0e23\u0e2d\u0e01\u0e14\u0e22\u0e37\u0e19\u0e22\u0e31\u0e19\u0e23\u0e31\u0e1a\u0e41\u0e25\u0e49\u0e27');
  t.push('');
  t.push('\ud83d\udccb Sheet: https://docs.google.com/spreadsheets/d/' + sheetId + '/edit');
  return t.join('\n');
}

function webPushLine_(cfg, v, code, sheetId, slipUrl) {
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
    payload: JSON.stringify({ to: to, messages: [{ type: 'text', text: webLineText_(cfg, v, code, sheetId, slipUrl) }] }),
    muteHttpExceptions: true
  });
  var rc = res.getResponseCode();
  Logger.log('webPushLine_ HTTP ' + rc + ' ' + res.getContentText());
  return rc;
}

// ส่งทุกการจองของสาขารัชโยธิน (ratch) เข้า OrderSystem.gs เพื่อให้หน้าจอ KDS กดยืนยันรับลงคิว R-xxx
// แยกสาขาชัดเจน: ไม่ส่งสาขา Garden เข้า KDS รัชโยธิน
function webPushToKds_(cfg, v, code, slipUrl) {
  if (!cfg || cfg.key !== 'ratch') return { synced: false, skipped: true };
  var props = PropertiesService.getScriptProperties();
  var url = props.getProperty('KDS_ORDER_API_URL') || WEB_DEFAULT_KDS_URL;
  var syncToken = props.getProperty('BOOKING_SYNC_TOKEN') || props.getProperty('KDS_ACTION_TOKEN') || '';
  if (!url || !syncToken) {
    Logger.log('webPushToKds_: skipped (configure KDS_ORDER_API_URL and BOOKING_SYNC_TOKEN in Script Properties)');
    return { synced: false, skipped: true };
  }
  var payload = {
    action: 'createReservationOrder',
    syncToken: syncToken,
    branch: 'ratch',
    bookingCode: code,
    name: v.name,
    phone: v.phone,
    iso: v.iso,
    dmy: v.dmy,
    slot: v.slot,
    guests: v.guests,
    tables: v.tables,
    zone: v.zone.label,
    special: v.special,
    preorder: v.preorder,
    foodTotal: v.foodTotal,
    depositAmount: v.amount || 0,
    reference: v.reference,
    minSpend: v.minSpend,
    slipUrl: slipUrl || '',
    items: v.lines.map(function (l) {
      return {
        id: l.id,
        name: l.en ? (l.name + '-' + l.en) : l.name,
        quantity: l.qty,
        price: l.price,
        station: l.station || 'KITCHEN'
      };
    })
  };
  var res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'text/plain;charset=utf-8',
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  var rc = res.getResponseCode();
  var txt = res.getContentText();
  Logger.log('webPushToKds_ HTTP ' + rc + ' ' + txt);
  return { synced: rc >= 200 && rc < 300, httpCode: rc };
}

// รับผลการกดยืนยันรับ/ยกเลิกจากหน้าจอ KDS มาอัปเดตสถานะใน Master Database สาขารัชโยธิน
function webHandleKdsDecision_(o) {
  var props = PropertiesService.getScriptProperties();
  var expected = props.getProperty('BOOKING_SYNC_TOKEN') || props.getProperty('KDS_ACTION_TOKEN') || '';
  if (!expected || String(o.syncToken || '') !== expected) {
    return { ok: false, error: 'unauthorized' };
  }
  var code = String(o.code || '').trim();
  var decision = String(o.decision || '').trim().toLowerCase();
  if (!code || (decision !== 'confirmed' && decision !== 'cancelled')) {
    return { ok: false, error: 'invalid decision payload' };
  }
  var cfg = webCfg_('ratch');
  var lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    var m = webOpenMaster_(cfg);
    var c = m.layout.col;
    var rows = webReadRows_(cfg, m.sheet, m.layout);
    for (var i = rows.length - 1; i >= 0; i--) {
      if (String(rows[i][c.code] || '').trim() === code) {
        var rowNum = i + 2;
        var nextStatus = decision === 'confirmed' ? WEB_STATUS_CONFIRMED : WEB_STATUS_CANCELLED;
        var fittedStatus = webFitValidation_(m.sheet, rowNum, c.status, nextStatus, decision === 'confirmed' ? ['ยืนยัน', 'confirm'] : ['ยกเลิก', 'cancel']);
        if (c.status !== undefined) m.sheet.getRange(rowNum, c.status + 1).setValue(fittedStatus);
        if (decision === 'confirmed' && c.queueNo !== undefined && o.queueNo) {
          m.sheet.getRange(rowNum, c.queueNo + 1).setValue(String(o.queueNo));
        }
        if (decision === 'confirmed' && c.tableNo !== undefined && o.assignedTable) {
          m.sheet.getRange(rowNum, c.tableNo + 1).setValue(webCell_(String(o.assignedTable)));
        }
        var infoNote = decision === 'confirmed'
          ? ('KDS \u0e22\u0e37\u0e19\u0e22\u0e31\u0e19\u0e23\u0e31\u0e1a' + (o.queueNo ? ' \u00b7 \u0e04\u0e34\u0e27 ' + String(o.queueNo) : '') + (o.assignedTable ? ' \u00b7 \u0e42\u0e15\u0e4a\u0e30 ' + String(o.assignedTable) : ''))
          : ('KDS \u0e22\u0e01\u0e40\u0e25\u0e34\u0e01' + (o.reason ? ': ' + String(o.reason) : ''));
        var noteCol = c.kdsNote !== undefined ? c.kdsNote : c.note;
        if (noteCol !== undefined) m.sheet.getRange(rowNum, noteCol + 1).setValue(webCell_(infoNote));
        SpreadsheetApp.flush();
        if (decision === 'cancelled') webBumpAvailVersion_();
        return { ok: true, code: code, status: fittedStatus };
      }
    }
    return { ok: false, error: 'booking not found' };
  } finally {
    lock.releaseLock();
  }
}

// ตรวจสอบสถานะการจอง + เลขคิวล่าสุดจาก KDS / Master Database (Public read-only ไม่มี PII)
function webGetBookingStatus_(branch, code) {
  var c = String(code || '').trim();
  if (!c) return { ok: false, error: 'Booking code is required' };
  var cfg = webCfg_(branch);
  var out = { ok: true, code: c, branch: cfg.key, sheetStatus: '', kdsStatus: 'Pending', queueNo: '', assignedTable: '', cancelReason: '' };
  if (cfg.key === 'ratch') {
    var props = PropertiesService.getScriptProperties();
    var kdsUrl = props.getProperty('KDS_ORDER_API_URL') || WEB_DEFAULT_KDS_URL;
    if (kdsUrl) {
      try {
        var r = UrlFetchApp.fetch(kdsUrl + '?action=getOrderStatus&orderId=' + encodeURIComponent(c), { muteHttpExceptions: true });
        if (r.getResponseCode() === 200) {
          var j = JSON.parse(r.getContentText());
          if (j && j.status === 'success' && j.order) {
            out.kdsStatus = j.order.status || 'Pending';
            out.queueNo = j.order.queueNo || '';
            out.assignedTable = j.order.assignedTable || '';
            out.cancelReason = j.order.cancelReason || '';
          }
        }
      } catch (err) {
        Logger.log('webGetBookingStatus_ KDS lookup failed: ' + err);
      }
    }
  }
  try {
    var m = webOpenMaster_(cfg);
    var col = m.layout.col;
    var rows = webReadRows_(cfg, m.sheet, m.layout);
    for (var i = rows.length - 1; i >= 0; i--) {
      if (String(rows[i][col.code] || '').trim() === c) {
        out.sheetStatus = col.status !== undefined ? String(rows[i][col.status] || '') : '';
        if (!out.queueNo && cfg.key === 'ratch') {
          var qSource = (col.queueNo !== undefined ? String(rows[i][col.queueNo] || '') : '')
            + ' ' + (col.kdsNote !== undefined ? String(rows[i][col.kdsNote] || '') : '');
          var qMatch = qSource.match(/\b([RHC]-\d{3,})\b/i);
          if (qMatch) out.queueNo = qMatch[1].toUpperCase();
        }
        if (!out.assignedTable && col.tableNo !== undefined && rows[i][col.tableNo]) {
          out.assignedTable = String(rows[i][col.tableNo]).trim();
        }
        if (out.kdsStatus === 'Pending') {
          if (out.sheetStatus.indexOf(WEB_STATUS_CONFIRMED) > -1) out.kdsStatus = 'Scheduled';
          else if (out.sheetStatus.indexOf(WEB_CANCEL_WORD) > -1) out.kdsStatus = 'Cancelled';
        }
        return out;
      }
    }
  } catch (err2) {
    Logger.log('webGetBookingStatus_ sheet lookup failed: ' + err2);
  }
  return out;
}

// keep the Google Forms' date lists in sync (best effort)
function webSyncForms_(cfg) {
  try {
    if (cfg.key === 'garden') {
      if (webSharedSheetId_()) return; // the Garden form reads the old Garden sheet
      if (typeof updateAvailableSlots === 'function' && PropertiesService.getScriptProperties().getProperty('MANA_GARDEN_FORM_ID')) updateAvailableSlots();
    } else if (typeof updateSlotsRatch === 'function' && PropertiesService.getScriptProperties().getProperty('RT_FORM_ID')) {
      updateSlotsRatch();
    }
  } catch (err) {
    Logger.log('webSyncForms_ failed: ' + err);
  }
}

// ------------------------------------------------------------------ submit

function webSummary_(cfg, v, code, duplicate, slipUrl) {
  return {
    ok: true,
    duplicate: !!duplicate,
    code: code,
    branch: cfg.name,
    branchKey: cfg.key,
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
    slipSaved: !!slipUrl,
    minSpend: v.minSpend,
    depositRange: v.depositRange
  };
}

// google.script.run entry point
function webSubmitBooking(payload) {
  var cfg = webCfg_(payload && payload.branch);
  var v, code = '', duplicate = false, sheetId = '', slipUrl = '', target = 0;
  try {
    var now = new Date();
    v = webValidate_(cfg, payload, now);
    var lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      var m = webOpenMaster_(cfg);
      sheetId = m.id;
      var layout = m.layout;
      var c = layout.col;
      var rows = webReadRows_(cfg, m.sheet, layout);
      now = new Date();
      var dupCode = webFindDuplicate_(cfg, rows, v, now.getTime(), layout);
      if (dupCode) {
        code = dupCode;
        duplicate = true;
      } else {
        // capacity is checked again here, inside the lock
        var usage = webLoadUsage_(cfg, rows, layout);
        var zs = webZoneStatus_(cfg, v.zone, usage, v.dmy, v.slot, v.guests);
        if (zs.state === 'full') throw webUserError_('\u0e23\u0e2d\u0e1a\u0e19\u0e35\u0e49\u0e40\u0e15\u0e47\u0e21\u0e41\u0e25\u0e49\u0e27 \u0e01\u0e23\u0e38\u0e13\u0e32\u0e40\u0e25\u0e37\u0e2d\u0e01\u0e23\u0e2d\u0e1a/\u0e42\u0e0b\u0e19\u0e2d\u0e37\u0e48\u0e19 / This slot is full, please pick another');
        if (zs.state === 'nofit') throw webUserError_('\u0e17\u0e35\u0e48\u0e19\u0e31\u0e48\u0e07\u0e40\u0e2b\u0e25\u0e37\u0e2d\u0e44\u0e21\u0e48\u0e1e\u0e2d\u0e2a\u0e33\u0e2b\u0e23\u0e31\u0e1a ' + v.guests + ' \u0e17\u0e48\u0e32\u0e19 (\u0e40\u0e2b\u0e25\u0e37\u0e2d ' + zs.remaining + ' ' + (zs.unit === 'tables' ? '\u0e42\u0e15\u0e4a\u0e30' : '\u0e17\u0e35\u0e48\u0e19\u0e31\u0e48\u0e07') + ') / Not enough capacity left for this party');
        code = webBookingCode_(cfg, now, rows.map(function (r) { return c.code !== undefined ? r[c.code] : r[2]; }));
        if (v.slip) slipUrl = webSaveSlip_(v.slip, code);
        target = webNextAppendRow_(m.sheet, rows, layout);
        var fmtText = function (colIdx) {
          if (colIdx === undefined || colIdx === null || colIdx < 0) return;
          try { m.sheet.getRange(target, colIdx + 1, 1, 1).setNumberFormat('@'); } catch (eFmt) { /* ignore */ }
        };
        fmtText(c.phone);
        fmtText(c.date);
        fmtText(c.slot);
        fmtText(c.reference);
        var row = webBuildRow_(cfg, v, now, code, slipUrl, m.sheet, target, layout);
        m.sheet.getRange(target, 1, 1, row.length).setValues([row]);
        SpreadsheetApp.flush();
        Logger.log('webSubmitBooking: saved ' + code + ' row ' + target + ' width ' + row.length + ' (' + cfg.key + ')');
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
    if (cfg.key === 'ratch') {
      try { webPushToKds_(cfg, v, code, slipUrl); } catch (eKds) { Logger.log('KDS sync failed: ' + eKds); }
    }
    try { webPushLine_(cfg, v, code, sheetId, slipUrl); } catch (e2) { Logger.log('LINE push failed: ' + e2); }
    webSyncForms_(cfg);
    if (typeof emitReservationToCrmAfterSheetWrite === 'function') {
      try {
        var slotStart = String(v.slot || '17:00').match(/^(\d{1,2}):(\d{2})/);
        var hh = slotStart ? webPad2_(slotStart[1]) : '17';
        var mm = slotStart ? slotStart[2] : '00';
        emitReservationToCrmAfterSheetWrite({
          branchCode: cfg.key === 'ratch' ? 'RATCHAYOTHIN' : 'GARDEN',
          externalCode: code,
          guestName: v.name,
          phone: v.phone,
          partySize: v.guests,
          reservedFor: v.iso + 'T' + hh + ':' + mm + ':00+07:00',
          timeSlot: v.slot,
          seatingZone: v.zone && v.zone.label ? v.zone.label : '',
          depositStatus: v.preorder ? 'pending_verify' : 'none',
          depositAmountBaht: v.amount || 0,
          status: 'pending',
          note: v.special || undefined
        });
      } catch (e4) {
        Logger.log('CRM reservation emitter failed: ' + e4);
      }
    }
    if (v.preorder && v.lines && v.lines.length > 0 && typeof emitBookingAfterSheetWrite === 'function') {
      try {
        emitBookingAfterSheetWrite({
          branchCode: cfg.key === 'ratch' ? 'RATCHAYOTHIN' : 'GARDEN',
          externalId: code,
          displayName: v.name,
          partySize: v.guests,
          pickupDate: v.iso,
          pickupSlot: v.slot,
          requestedAt: now.toISOString(),
          note: v.special || undefined,
          items: v.lines.map(function (l) {
            return { name: l.name, quantity: l.qty };
          })
        }, sheetId, target);
      } catch (e3) {
        Logger.log('CRM booking emitter failed: ' + e3);
      }
    }
  }
  return webSummary_(cfg, v, code, duplicate, slipUrl);
}

// google.script.run entry point for live queue/confirmation status
function webGetBookingStatus(branch, code) {
  return webGetBookingStatus_(branch, code);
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
    if (api === 'bookingstatus') {
      var bStat = webNormBranch_(p.b);
      var bCode = String(p.code || '').replace(/[^A-Za-z0-9\-_]/g, '').slice(0, 40);
      return webJsonOut_(webGetBookingStatus_(bStat, bCode));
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

// used by doPost in Ratchayothin.gs to tell a booking/KDS call from a LINE webhook
function webIsApiPost_(e) {
  var o = webParseBody_(e);
  return !!(o && (o.api === 'submit' || o.api === 'kdsDecision'));
}

function webApiPost_(e) {
  try {
    var o = webParseBody_(e);
    if (!o) return webJsonOut_({ ok: false, error: 'bad request' });
    if (o.api === 'kdsDecision') return webJsonOut_(webHandleKdsDecision_(o));
    if (o.api !== 'submit') return webJsonOut_({ ok: false, error: 'bad request' });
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

// Run from the editor when BOOKING_SHEET_ID is first set: copies upcoming, not cancelled Garden bookings from the
// old 18-column Garden sheet into the shared Master Database. Safe to run again: bookings already there are skipped.
function webMigrateGardenUpcomingPreview() { return webMigrateGarden_(true); }
function webMigrateGardenUpcoming() { return webMigrateGarden_(false); }

function webMigrateGarden_(dryRun) {
  if (!webSharedSheetId_()) throw new Error('Set Script property BOOKING_SHEET_ID first');
  var cfg = webCfg_('garden');
  var oldId = webBranchSheetId_(cfg);
  if (!oldId) throw new Error('Old Garden sheet id not found (SHEET_ID or GARDEN_SHEET_ID)');
  if (oldId === webSharedSheetId_()) throw new Error('Old Garden sheet is the shared booking sheet itself');
  var oldSheet = SpreadsheetApp.openById(oldId).getSheetByName(WEB_MASTER);
  if (!oldSheet) throw new Error('Old Garden sheet has no Master Database tab');
  var old = webMasterLayout_(cfg, oldSheet);
  var oldRows = webReadRows_(cfg, oldSheet, old);
  var today = Utilities.formatDate(new Date(), WEB_TZ, 'yyyy-MM-dd');
  var keyOf = function (r, col) {
    return webNormDate_(r[col.date]) + '|' + webNormSlot_(r[col.slot]) + '|' + String(r[col.phone]).replace(/\D/g, '').slice(-9) + '|' + String(r[col.name]).replace(/^'/, '').trim();
  };
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var m = webOpenMaster_(cfg), c = m.layout.col;
    var rows = webReadRows_(cfg, m.sheet, m.layout);
    var have = {};
    rows.forEach(function (r) {
      if (!/(garden|การ์เด้น)/.test(String(r[c.branch] || '').toLowerCase())) return;
      if (r[c.code]) have['code:' + String(r[c.code]).trim()] = true;
      have[keyOf(r, c)] = true;
    });
    var copied = 0;
    oldRows.forEach(function (r) {
      var get = function (f) { var x = old.col[f] === undefined ? '' : r[old.col[f]]; return x === null || x === undefined ? '' : x; };
      if (String(get('status')).indexOf(WEB_CANCEL_WORD) > -1) return;
      var dmy = webNormDate_(get('date')), slot = webNormSlot_(get('slot'));
      if (!dmy || !slot) return;
      var d = dmy.split('/');
      if (d[2] + '-' + webPad2_(d[1]) + '-' + webPad2_(d[0]) < today) return;
      var code = String(get('code')).trim(), key = keyOf(r, old.col);
      if (have[key]) return;
      if (code && have['code:' + code]) {
        Logger.log('CHECK BY HAND: ' + code + ' ' + dmy + ' ' + slot + ' not copied, the shared sheet already has this code with other details');
        return;
      }
      have[key] = true;
      if (code) have['code:' + code] = true;
      copied++;
      if (dryRun) { Logger.log('[dry-run] ' + (code || '(no code)') + ' ' + dmy + ' ' + slot); return; }
      var guests = webSeats_(get('guests'));
      var zone = webZoneByKey_(cfg, webGardenZoneKey_(get('zone')));
      var rec = {
        timestamp: get('timestamp'), code: code, branch: cfg.name, channel: get('channel'), date: dmy, slot: slot,
        zone: get('zone') || zone.label, name: get('name'), phone: String(get('phone')), line: get('line'),
        guests: get('guests'), tables: zone.unit === 'tables' ? webTablesFor_(guests) : '', special: get('special'),
        depositStatus: get('depositStatus'), depositAmount: get('depositAmount') || 0, reference: get('reference'),
        status: get('status'), tableNo: get('tableNo'), recorder: get('recorder') || 'migrated'
      };
      var note = String(get('note'));
      rec[c.note !== undefined ? 'note' : 'kdsNote'] = note;
      // the old sheet keeps a pre-order inside the note: 'ยอดอาหาร <total> บาท: a x 1 ; b x 2 | <reference>'
      var food = note.match(/^ยอดอาหาร\s+([\d.]+)\s+บาท:\s*([^|]*)/);
      rec.foodTotal = food ? Number(food[1]) : 0;
      rec.menu = food ? food[2].trim().split(' ; ').join('\n') : '';
      rec.preorderFlag = food ? 'สั่ง' : 'ไม่สั่ง';
      var row = [];
      for (var i = 0; i < m.layout.width; i++) row.push('');
      Object.keys(rec).forEach(function (f) { if (c[f] !== undefined) row[c[f]] = typeof rec[f] === 'string' ? webCell_(rec[f]) : rec[f]; });
      var target = webNextAppendRow_(m.sheet, rows, m.layout);
      ['phone', 'date', 'slot', 'reference'].forEach(function (f) { if (c[f] !== undefined) m.sheet.getRange(target, c[f] + 1, 1, 1).setNumberFormat('@'); });
      m.sheet.getRange(target, 1, 1, row.length).setValues([row]);
      while (rows.length < target - 1) rows.push([]);
      rows[target - 2] = row;
    });
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  if (!dryRun) webBumpAvailVersion_();
  Logger.log((dryRun ? '[dry-run] ' : '') + 'Garden bookings ' + (dryRun ? 'to copy: ' : 'copied: ') + copied + ' of ' + oldRows.length + ' old rows');
  return copied;
}

// Run once from the editor after pasting: checks sheets, properties and the menu
function webCheckSetup() {
  Logger.log('sheet mode: ' + (webSharedSheetId_() ? 'one shared Master Database for both branches (BOOKING_SHEET_ID)' : 'separate sheet per branch (BOOKING_SHEET_ID not set)'));
  ['garden', 'ratch'].forEach(function (b) {
    var cfg = webCfg_(b);
    try {
      var m = webOpenMaster_(cfg);
      var rows = webReadRows_(cfg, m.sheet, m.layout);
      Logger.log(cfg.name + ': Master Database OK, ' + rows.length + ' rows, layout=' + (m.layout.dynamic ? 'dynamic(' + m.layout.width + ')' : 'fixed(' + m.layout.width + ')') + ', colMap=' + JSON.stringify(m.layout.col) + ', ' + Object.keys(webMenuIndex_(b)).length + ' menu items');
      var av = webGetAvailability(b, '', 2);
      Logger.log(cfg.name + ': availability ok=' + av.ok + (av.ok ? ' open days=' + av.days.filter(function (d) { return d.open; }).length : ' ' + av.error));
    } catch (err) {
      Logger.log(cfg.name + ': PROBLEM ' + err);
    }
  });
  var props = PropertiesService.getScriptProperties();
  ['LINE_CHANNEL_ACCESS_TOKEN', 'TARGET_GROUP_ID', 'TARGET_USER_ID', 'RT_SHEET_ID', 'RT_TARGET_GROUP_ID'].forEach(function (k) {
    Logger.log('property ' + k + ': ' + (props.getProperty(k) ? 'set' : 'MISSING'));
  });
}
