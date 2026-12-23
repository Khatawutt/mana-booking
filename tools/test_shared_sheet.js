/* Offline tests for BOOKING_SHEET_ID (one Master Database for both branches) in backend/WebApp.gs.
 * Run:  node --test tools/test_shared_sheet.js        (Node 18+)
 * Spreadsheets are in-memory fakes; no network, no secrets.
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const HEADERS = ['เวลาที่จอง', 'รหัสจอง', 'เลขคิว', 'สาขา', 'ช่องทางการจอง', 'พนักงานที่รับ', 'วันที่', 'รอบเวลา', 'โซนที่นั่ง', 'ชื่อ', 'เบอร์โทร', 'LINE ID', 'จำนวนท่าน', 'โต๊ะที่ใช้', 'ความต้องการพิเศษ', 'สั่งล่วงหน้า', 'สถานะการมัดจำ', 'จำนวนเงินมัดจำ (บาท)', 'อ้างอิงการโอน', 'สถานะการจอง', 'หมายเลขโต๊ะ', 'บันทึกของพนักงาน', 'ผู้ลงข้อมูล', 'ยอดอาหารรวม (บาท)', 'รายการอาหารที่สั่ง'];
const COL = Object.fromEntries(HEADERS.map((h, i) => [h, i]));

function fmtDate(date, _tz, fmt) {
  const d = new Date(date.getTime() + 7 * 3600e3);
  const p = (n) => String(n).padStart(2, '0');
  const t = { yyyy: d.getUTCFullYear(), yy: p(d.getUTCFullYear() % 100), MM: p(d.getUTCMonth() + 1), M: d.getUTCMonth() + 1, dd: p(d.getUTCDate()), d: d.getUTCDate(), HH: p(d.getUTCHours()), H: d.getUTCHours(), mm: p(d.getUTCMinutes()), m: d.getUTCMinutes(), ss: p(d.getUTCSeconds()), u: d.getUTCDay() || 7 };
  return fmt.replace(/yyyy|yy|MM|M|dd|d|HH|H|mm|m|ss|u/g, (k) => String(t[k]));
}

/** grid[0] is the header row. zoneList adds a dropdown on the zone column. */
function fakeSheet(grid, zoneList) {
  return {
    grid,
    getLastColumn: () => Math.max(0, ...grid.map((r) => r.length)),
    getLastRow: () => grid.length,
    getRange: (row, col, nr = 1, nc = 1) => ({
      getValues: () => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, k) => (grid[row - 1 + i] || [])[col - 1 + k] ?? '')),
      setValues: (vals) => vals.forEach((r, i) => { grid[row - 1 + i] = grid[row - 1 + i] || []; r.forEach((x, k) => { grid[row - 1 + i][col - 1 + k] = x; }); }),
      setNumberFormat: () => {},
      getDataValidation: () => (zoneList && col - 1 === COL['โซนที่นั่ง'] ? { getCriteriaType: () => 'VALUE_IN_LIST', getCriteriaValues: () => [zoneList], getAllowInvalid: () => false } : null)
    })
  };
}

function load({ props = {}, sheets = {}, globals = {} } = {}) {
  const calls = [];
  const logs = [];
  const ctx = vm.createContext({
    Logger: { log: (m) => logs.push(String(m)) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props[k] ?? null }) },
    LockService: { getScriptLock: () => ({ waitLock: () => {}, releaseLock: () => {} }) },
    CacheService: { getScriptCache: () => ({ get: () => null, put: () => {} }) },
    SpreadsheetApp: {
      flush: () => {},
      openById: (id) => { if (!sheets[id]) throw new Error('unexpected sheet ' + id); return { getSheetByName: () => sheets[id] }; }
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' },
      computeDigest: (_a, s) => Array.from(crypto.createHash('sha256').update(String(s)).digest()).map((b) => (b > 127 ? b - 256 : b)),
      sleep: () => {},
      formatDate: fmtDate
    },
    UrlFetchApp: { fetch: (url, o = {}) => { calls.push({ url, body: o.payload ? JSON.parse(o.payload) : null }); return { getResponseCode: () => 201, getContentText: () => '{}' }; } },
    ...globals
  });
  for (const f of ['WebMenuData.gs', 'WebApp.gs', 'BookingEmitter.gs']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'backend', f), 'utf8'), ctx, { filename: f });
  }
  return { ctx, calls, logs };
}

const run = (ctx, code) => JSON.parse(vm.runInContext(`JSON.stringify(${code})`, ctx));
const DATES = run(load().ctx, 'webDates_(new Date())');
const DAY = DATES[DATES.length - 1];
const dmyOf = (iso) => { const [y, m, d] = iso.split('-'); return `${+d}/${+m}/${y}`; };
const book = (ctx, over) => { ctx.__p = { name: 'Test Guest', phone: '0812345678', iso: DAY, guests: 4, ...over }; return run(ctx, 'webSubmitBooking(__p)'); };
const GARDEN = { branch: 'garden', slot: '17:00 - 19:00', zone: 'MANA' };
const RATCH = { branch: 'ratch', slot: '17:00 - 19:00' };
const oldGardenRow = (over = {}) => {
  const r = { ts: new Date(), ch: 'เว็บ Web', code: 'MN-261220-001', name: 'Old Guest', phone: '0899999999', line: '', date: DAY, slot: '17:00 - 19:00', guests: 6, zone: 'Mana Garden Cafe', sp: '', ds: 'ไม่ต้องมัดจำ', amt: 0, n: '', st: 'รอยืนยัน', p: '-', note: '', rec: 'Web', ...over };
  return [r.ts, r.ch, r.code, r.name, r.phone, r.line, r.date, r.slot, r.guests, r.zone, r.sp, r.ds, r.amt, r.n, r.st, r.p, r.note, r.rec];
};

function shared(extra = {}) {
  const tab = fakeSheet([HEADERS.slice()], extra.zoneList);
  const old = fakeSheet([[], ...(extra.oldRows || [])]);
  const loaded = load({ props: { BOOKING_SHEET_ID: 'one', RT_SHEET_ID: 'rt', GARDEN_SHEET_ID: 'old', ...extra.props }, sheets: { one: tab, old }, globals: extra.globals });
  return { ...loaded, tab, old };
}

test('both branches are saved in the shared tab under their own branch and code', () => {
  const { ctx, tab } = shared({ zoneList: ['ห้องแอร์'] });
  assert.match(book(ctx, GARDEN).code, /^MN-/);
  assert.match(book(ctx, RATCH).code, /^RT-/, 'same guest, day and slot at the other branch is a new booking');
  assert.equal(tab.grid.length, 3);
  assert.deepEqual(tab.grid.slice(1).map((r) => r[COL['สาขา']]), ['Mana Garden', 'Mana Ratchayothin']);
  assert.equal(tab.grid[1][COL['โซนที่นั่ง']], 'Mana Garden Cafe', 'never swapped for a Ratchayothin zone');
  assert.equal(tab.grid[1][COL['วันที่']], dmyOf(DAY));
  assert.equal(book(ctx, GARDEN).duplicate, true);
  assert.equal(tab.grid.length, 3);
});

test('seats are counted per branch and loadUsage_ (old Garden sheet) is not used', () => {
  const { ctx } = shared({ globals: { loadUsage_: () => { throw new Error('old sheet must not be read'); } } });
  assert.equal(book(ctx, { ...GARDEN, guests: 10 }).ok, true);
  const used = (b) => run(ctx, `(function () { var c = webCfg_('${b}'), m = webOpenMaster_(c); return webLoadUsage_(c, webReadRows_(c, m.sheet, m.layout), m.layout); })()`);
  const tables = run(ctx, 'webTablesFor_(10)');
  assert.deepEqual(used('garden'), { [`${dmyOf(DAY)}|17:00 - 19:00|MANA`]: { units: tables, guests: 10 } });
  assert.deepEqual(used('ratch'), {});
});

test('a shared tab without a branch column refuses the booking instead of mixing branches', () => {
  const s = shared();
  s.tab.grid[0][COL['สาขา']] = '';
  assert.equal(book(s.ctx, GARDEN).ok, false);
  assert.equal(s.tab.grid.length, 1);
});

test('without BOOKING_SHEET_ID each branch keeps its own sheet', () => {
  const rt = fakeSheet([HEADERS.slice()]);
  const old = fakeSheet([[]]);
  const { ctx } = load({ props: { RT_SHEET_ID: 'rt', GARDEN_SHEET_ID: 'old' }, sheets: { rt, old } });
  assert.equal(book(ctx, GARDEN).ok, true);
  assert.equal(book(ctx, RATCH).ok, true);
  assert.equal(old.grid.length, 2);
  assert.equal(old.grid[1].length, 18);
  assert.equal(old.grid[1][6], DAY);
  assert.equal(rt.grid.length, 2);
});

test('migration copies upcoming Garden bookings once, keeps the pre-order, and leaves the old sheet alone', () => {
  const oldRows = [
    oldGardenRow({ note: 'ยอดอาหาร 700 บาท: ข้าวผัดกุ้ง x 2 ; ชาเย็น x 1 | ref 1', ds: 'รอตรวจสอบสลิป', amt: 500 }),
    oldGardenRow({ code: 'MN-261220-002', phone: '0811111111', st: 'ยกเลิก' }),
    oldGardenRow({ code: 'MN-200101-001', phone: '0822222222', date: '2020-01-01' })
  ];
  const { ctx, tab, old, calls } = shared({ oldRows, props: { HUB_EMITTER_ENABLED: 'true', HUB_BASE_URL: 'https://crm.example.test', HUB_INTEGRATION_KEY_GARDEN: 'k' } });
  const before = JSON.stringify(old.grid);
  assert.equal(run(ctx, 'webMigrateGardenUpcomingPreview()'), 1);
  assert.equal(tab.grid.length, 1, 'preview writes nothing');
  assert.equal(run(ctx, 'webMigrateGardenUpcoming()'), 1);
  assert.equal(run(ctx, 'webMigrateGardenUpcoming()'), 0);
  assert.equal(tab.grid.length, 2);
  assert.equal(JSON.stringify(old.grid), before);
  assert.equal(tab.grid[1][COL['สาขา']], 'Mana Garden');
  assert.equal(tab.grid[1][COL['ยอดอาหารรวม (บาท)']], 700);

  assert.equal(run(ctx, 'crmBackfillGarden()').reservations, 1);
  const ticket = calls.find((c) => c.url.endsWith('/events'));
  assert.deepEqual(ticket.body.items, [{ name: 'ข้าวผัดกุ้ง', quantity: 2 }, { name: 'ชาเย็น', quantity: 1 }]);
});

test('migration does not copy a different booking that has the same code, and says so', () => {
  const s = shared({ oldRows: [oldGardenRow()] });
  const other = new Array(25).fill('');
  Object.entries({ 'รหัสจอง': 'MN-261220-001', 'สาขา': 'Mana Garden', 'ชื่อ': 'Someone Else', 'เบอร์โทร': '0800000000', 'วันที่': dmyOf(DAY), 'รอบเวลา': '17:00 - 19:00' }).forEach(([h, x]) => { other[COL[h]] = x; });
  s.tab.grid.push(other);
  assert.equal(run(s.ctx, 'webMigrateGardenUpcoming()'), 0);
  assert.ok(s.logs.some((l) => l.includes('CHECK BY HAND: MN-261220-001')));
});
