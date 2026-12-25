/* Offline test: Garden and Ratchayothin share one Master Database tab (backend/WebApp.gs).
 * Run:  node --test tools/test_shared_sheet.js */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const HEADERS = ['เวลาที่จอง', 'รหัสจอง', 'เลขคิว', 'สาขา', 'ช่องทางการจอง', 'พนักงานที่รับ', 'วันที่', 'รอบเวลา', 'โซนที่นั่ง', 'ชื่อ', 'เบอร์โทร', 'LINE ID', 'จำนวนท่าน', 'โต๊ะที่ใช้', 'ความต้องการพิเศษ', 'สั่งล่วงหน้า', 'สถานะการมัดจำ', 'จำนวนเงินมัดจำ (บาท)', 'อ้างอิงการโอน', 'สถานะการจอง', 'หมายเลขโต๊ะ', 'บันทึกของพนักงาน', 'ผู้ลงข้อมูล', 'ยอดอาหารรวม (บาท)', 'รายการอาหารที่สั่ง'];
const col = (name) => HEADERS.indexOf(name);

const bkk = (offsetDays = 0) => new Date(Date.now() + 7 * 3600e3 + offsetDays * 86400e3).toISOString().slice(0, 10);
const dmy = (iso) => iso.split('-').reverse().map(Number).join('/');

function sheet(rows) {
  return {
    rows,
    getLastRow: () => rows.length,
    getLastColumn: () => Math.max(...rows.map((r) => r.length)),
    getMaxRows: () => 1000,
    getRange: (r, c, nr = 1, nc = 1) => ({
      getValues: () => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, k) => (rows[r - 1 + i] || [])[c - 1 + k] ?? '')),
      setValues: (vs) => vs.forEach((v, i) => { rows[r - 1 + i] = v.slice(); }),
      setNumberFormat() {}
    })
  };
}

function load(shared, oldGarden) {
  const books = { shared, old: oldGarden };
  const props = { RT_SHEET_ID: 'shared', GARDEN_SHEET_ID: 'old' };
  const cache = {};
  const logs = [];
  const ctx = vm.createContext({
    Logger: { log: (m) => logs.push(String(m)) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props[k] || null, setProperty() {} }) },
    CacheService: { getScriptCache: () => ({ get: (k) => cache[k] || null, put: (k, v) => { cache[k] = v; } }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    Utilities: { formatDate: (d, _tz, f) => { const iso = new Date(d.getTime() + 7 * 3600e3).toISOString().slice(0, 10); return f === 'yyyy-MM-dd' ? iso : f === 'd/M/yyyy' ? dmy(iso) : iso.replace(/-/g, '').slice(2); } },
    SpreadsheetApp: { flush() {}, openById: (id) => ({ getSheetByName: () => books[id] }) }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'backend', 'WebApp.gs'), 'utf8'), ctx);
  ctx.logs = logs;
  return ctx;
}

const run = (ctx, code) => vm.runInContext(code, ctx);
const row = (over) => { const r = new Array(25).fill(''); for (const [k, v] of Object.entries(over)) r[col(k)] = v; return r; };

test('each branch counts only its own rows; a blank branch never counts for Garden', () => {
  const day = dmy(bkk(3));
  const base = { 'วันที่': day, 'รอบเวลา': '17:00 - 19:00', 'จำนวนท่าน': 4 };
  const ctx = load(sheet([HEADERS, row({ ...base, 'สาขา': 'Mana Garden', 'โซนที่นั่ง': 'Outdoor Zone' }), row({ ...base, 'สาขา': 'Mana Ratchayothin', 'จำนวนท่าน': 8 }), row(base)]));
  const usage = (b) => JSON.parse(run(ctx, `(function(){var c=webCfg_('${b}'),m=webOpenMaster_(c);return JSON.stringify(webLoadUsage_(c,webReadRows_(c,m.sheet,m.layout),m.layout));})()`));
  assert.deepEqual(usage('garden'), { [`${day}|17:00 - 19:00|OUT`]: { units: 4, guests: 4 } });
  assert.deepEqual(usage('ratch'), { [`${day}|17:00 - 19:00|RT`]: { units: 3, guests: 12 } });
});

test('a Garden web booking lands in the shared tab with its branch and d/M/yyyy date', () => {
  const shared = sheet([HEADERS]);
  const ctx = load(shared, sheet([[]]));
  const iso = bkk(3);
  ctx.v = { name: 'ทดสอบ', phone: '0812345678', line: '', special: '', iso, dmy: dmy(iso), slot: '17:00 - 19:00', guests: 4, tables: 1, preorder: false, minSpend: 500, foodTotal: 0, lines: [], amount: 0, reference: '' };
  run(ctx, "webValidate_ = function (cfg) { v.zone = cfg.zones[1]; return v; }; webPushLine_ = function () {}; webSummary_ = function (c, v, code) { return { ok: true, code: code }; };");
  const res = run(ctx, "webSubmitBooking({ branch: 'garden' })");
  assert.equal(res.ok, true, JSON.stringify(res));
  const r = shared.rows[1];
  assert.equal(r[col('สาขา')], 'Mana Garden');
  assert.equal(r[col('วันที่')], dmy(iso));
  assert.equal(r[col('โซนที่นั่ง')], 'Mana Garden Cafe');
  assert.match(r[col('รหัสจอง')], /^MN-/);
});

test('migration copies upcoming live Garden bookings once and leaves the old sheet alone', () => {
  const old = (code, iso, over = {}) => { const r = [new Date(), 'เว็บ Web', code, 'ลูกค้า ' + code, '0812345678', '', iso, '17:00 - 19:00', 4, 'บ้านปิติ Baan Piti', 'แพ้ถั่ว', 'รอตรวจสอบสลิป', 500, '', 'รอยืนยัน', '-', 'ยอดอาหาร 300 บาท: ข้าวผัด x 2 ; ชาเย็น x 1 | ref9', 'Web']; for (const k in over) r[k] = over[k]; return r; };
  const oldSheet = sheet([new Array(18).fill('H'), old('MN-1', bkk(2)), old('MN-2', bkk(-1)), old('MN-3', bkk(2), { 14: 'ยกเลิก' }), old('MN-4', bkk(4)), old('MN-5', bkk(5), { 16: '' })]);
  const before = JSON.stringify(oldSheet.rows);
  const shared = sheet([HEADERS, row({ 'รหัสจอง': 'MN-4', 'สาขา': 'Mana Garden', 'ชื่อ': 'x' })]);
  const ctx = load(shared, oldSheet);
  assert.equal(run(ctx, 'webMigrateGardenUpcoming()'), 2);
  assert.equal(run(ctx, 'webMigrateGardenUpcoming()'), 0);
  assert.equal(JSON.stringify(oldSheet.rows), before);
  assert.deepEqual(shared.rows.slice(1).map((r) => r[col('รหัสจอง')]), ['MN-4', 'MN-1', 'MN-5']);
  const r = shared.rows[2];
  assert.equal(r[col('วันที่')], dmy(bkk(2)));
  assert.equal(r[col('สาขา')], 'Mana Garden');
  assert.equal(r[col('สถานะการจอง')], 'รอยืนยัน');
  assert.equal(r[col('รายการอาหารที่สั่ง')], 'ข้าวผัด x 2\nชาเย็น x 1');
  assert.equal(r[col('ยอดอาหารรวม (บาท)')], 300);
  assert.equal(shared.rows[3][col('รายการอาหารที่สั่ง')], '');
});

test('Garden refuses a tab without a branch column instead of mixing the branches', () => {
  const shared = sheet([new Array(21).fill('H')]);
  const ctx = load(shared, sheet([[]]));
  assert.throws(() => run(ctx, "webOpenMaster_(webCfg_('garden'))"), /no branch column/);
  assert.ok(run(ctx, "webOpenMaster_(webCfg_('ratch'))"));
});

test('Garden branch, slot and zone are never swapped for the first dropdown choice', () => {
  const shared = sheet([HEADERS]);
  const plain = shared.getRange;
  const lists = { [col('สาขา')]: ['Mana Ratchayothin'], [col('รอบเวลา')]: ['11:00 - 13:00'], [col('โซนที่นั่ง')]: ['ห้องแอร์'] };
  shared.getRange = (r, c, nr, nc) => ({
    ...plain(r, c, nr, nc),
    getDataValidation: () => (lists[c - 1] ? { getCriteriaType: () => 'VALUE_IN_LIST', getCriteriaValues: () => [lists[c - 1]], getAllowInvalid: () => false } : null)
  });
  const ctx = load(shared, sheet([[]]));
  ctx.v = { name: 'a', phone: '0812345678', line: '', special: '', iso: bkk(3), dmy: dmy(bkk(3)), slot: '17:00 - 19:00', guests: 4, tables: 1, preorder: false, minSpend: 500, foodTotal: 0, lines: [], amount: 0, reference: '' };
  ctx.sh = shared;
  const built = JSON.parse(run(ctx, "(function () { var c = webCfg_('garden'); v.zone = c.zones[0]; return JSON.stringify(webBuildRow_(c, v, new Date(), 'MN-1', '', sh, 2, webMasterLayout_(c, sh))); })()"));
  assert.equal(built[col('สาขา')], 'Mana Garden');
  assert.equal(built[col('รอบเวลา')], '17:00 - 19:00');
  assert.equal(built[col('โซนที่นั่ง')], 'บ้านปิติ Baan Piti');
});

test('migration reports a different booking that already uses the same code', () => {
  const old = [new Date(), 'เว็บ Web', 'MN-1', 'ลูกค้าเก่า', '0812345678', '', bkk(2), '17:00 - 19:00', 4, 'Mana Garden Cafe', '', 'ไม่ต้องมัดจำ', 0, '', 'รอยืนยัน', '-', '', 'Web'];
  const shared = sheet([HEADERS, row({ 'รหัสจอง': 'MN-1', 'สาขา': 'Mana Garden', 'ชื่อ': 'อีกคน' })]);
  const ctx = load(shared, sheet([new Array(18).fill('H'), old]));
  assert.equal(run(ctx, 'webMigrateGardenUpcoming()'), 0);
  assert.ok(ctx.logs.some((l) => l.startsWith('CHECK BY HAND: MN-1 ')));
});
