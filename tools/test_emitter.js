/* Offline tests for backend/BookingEmitter.gs (+ its row layout vs WebApp.gs).
 * Run:  node --test tools/test_emitter.js        (Node 18+)
 * Apps Script globals are stubbed; no network, no secrets.
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const BKK_MS = 7 * 3600e3;

function fmtDate(date, _tz, fmt) {
  const d = new Date(date.getTime() + BKK_MS);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const parts = { yyyy: d.getUTCFullYear(), yy: p(d.getUTCFullYear() % 100), MM: p(d.getUTCMonth() + 1), M: d.getUTCMonth() + 1, dd: p(d.getUTCDate()), d: d.getUTCDate(), H: d.getUTCHours(), m: d.getUTCMinutes() };
  return fmt.replace(/yyyy|yy|MM|M|dd|d|H|m/g, (t) => String(parts[t]));
}

function load(props = {}, respond = () => ({ code: 201, body: '{}' })) {
  const calls = [];
  const logs = [];
  const sandbox = {
    console,
    Logger: { log: (m) => logs.push(String(m)) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => (k in props ? props[k] : null) }) },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'sha256' },
      computeDigest: (_alg, s) => Array.from(crypto.createHash('sha256').update(String(s)).digest()).map((b) => (b > 127 ? b - 256 : b)),
      sleep: () => {},
      formatDate: fmtDate
    },
    UrlFetchApp: {
      fetch: (url, opts) => {
        const call = { url, headers: opts.headers || {}, body: opts.payload ? JSON.parse(opts.payload) : null };
        calls.push(call);
        const r = respond(call, calls.length);
        if (r instanceof Error) throw r;
        return { getResponseCode: () => r.code, getContentText: () => r.body || '' };
      }
    }
  };
  const ctx = vm.createContext(sandbox);
  for (const f of ['WebApp.gs', 'BookingEmitter.gs']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'backend', f), 'utf8'), ctx, { filename: f });
  }
  return { ctx, calls, logs };
}

const ENABLED = {
  HUB_EMITTER_ENABLED: 'true',
  HUB_BASE_URL: 'https://crm.example.test/',
  HUB_INTEGRATION_KEY_RATCHAYOTHIN: 'key-ratch',
  HUB_INTEGRATION_KEY_GARDEN: 'key-garden'
};

const j = (ctx, expr) => JSON.parse(vm.runInContext(`JSON.stringify(${expr})`, ctx));

// ---------------------------------------------------------------- payloads

test('reservation payload clips to CRM limits and omits empty optionals', () => {
  const { ctx } = load();
  ctx.__r = { branchCode: 'ratchayothin', externalCode: 'RT-261221-001', guestName: 'g'.repeat(150), phone: '0812345678', partySize: 11, reservedFor: '2026-12-22T11:00:00+07:00', timeSlot: '11:00 - 13:00', seatingZone: '', depositStatus: 'pending_verify', depositAmountBaht: 1500, status: 'pending', note: 'n'.repeat(500) };
  const p = j(ctx, 'hubReservationPayload_(__r)');
  assert.equal(p.branchCode, 'RATCHAYOTHIN');
  assert.equal(p.guestName.length, 100);
  assert.equal(p.note.length, 300);
  assert.equal('seatingZone' in p, false);
  assert.equal(p.source, 'mana-booking');
  assert.equal(p.status, 'pending');
});

test('booking event key depends on branch + code only and is stable', () => {
  const { ctx } = load();
  ctx.__a = { branchCode: 'RATCHAYOTHIN', externalId: 'RT-261221-001', displayName: 'A', items: [{ name: 'x', quantity: 1 }], requestedAt: '2026-12-21T04:18:00.000Z' };
  ctx.__b = { branchCode: 'RATCHAYOTHIN', externalId: 'RT-261221-001', displayName: 'Different', items: [{ name: 'y', quantity: 3 }], requestedAt: '2026-12-21T04:19:00.000Z' };
  ctx.__c = { branchCode: 'GARDEN', externalId: 'RT-261221-001', displayName: 'A', items: [{ name: 'x', quantity: 1 }] };
  const [a, b, c] = ['__a', '__b', '__c'].map((n) => j(ctx, `hubBookingEventPayload_(${n})`));
  assert.equal(a.idempotencyKey, b.idempotencyKey);
  assert.notEqual(a.idempotencyKey, c.idempotencyKey);
  assert.ok(a.idempotencyKey.length <= 200);
});

test('booking event caps items at 100 and drops blank names', () => {
  const { ctx } = load();
  ctx.__e = { branchCode: 'GARDEN', externalId: 'MN-1', displayName: 'A', items: Array.from({ length: 130 }, (_, i) => ({ name: i === 3 ? '  ' : 'dish' + i, quantity: 2 })) };
  const p = j(ctx, 'hubBookingEventPayload_(__e)');
  assert.equal(p.items.length, 100);
  assert.ok(p.items.every((i) => i.name.length > 0));
});

test('hubRequestedAt_ truncates to whole seconds', () => {
  const { ctx } = load();
  assert.equal(vm.runInContext('hubRequestedAt_(1797845880999)', ctx), new Date(1797845880000).toISOString());
});

// ---------------------------------------------------------------- transport / config

test('disabled emitter sends nothing', () => {
  const { ctx, calls } = load({ ...ENABLED, HUB_EMITTER_ENABLED: 'false' });
  ctx.__r = { branchCode: 'GARDEN', externalCode: 'MN-1', guestName: 'A', phone: '0812345678', partySize: 2, reservedFor: '2026-12-22T17:00:00+07:00' };
  assert.deepEqual(j(ctx, 'emitReservationToCrmAfterSheetWrite(__r)'), { sent: false, reason: 'disabled' });
  assert.equal(calls.length, 0);
});

test('missing url or key is skipped without throwing', () => {
  const { ctx, calls } = load({ HUB_EMITTER_ENABLED: 'true' });
  ctx.__r = { branchCode: 'GARDEN', externalCode: 'MN-1', guestName: 'A', phone: '0812345678', partySize: 2, reservedFor: '2026-12-22T17:00:00+07:00' };
  assert.equal(j(ctx, 'emitReservationToCrmAfterSheetWrite(__r)').reason, 'missing_config');
  assert.equal(calls.length, 0);
});

test('each branch uses its own key and the derived URL', () => {
  const { ctx, calls } = load(ENABLED);
  ctx.__g = { branchCode: 'GARDEN', externalCode: 'MN-1', guestName: 'A', phone: '0812345678', partySize: 2, reservedFor: '2026-12-22T17:00:00+07:00' };
  ctx.__r = { ...ctx.__g, branchCode: 'RATCHAYOTHIN', externalCode: 'RT-1' };
  vm.runInContext('emitReservationToCrmAfterSheetWrite(__g); emitReservationToCrmAfterSheetWrite(__r);', ctx);
  assert.equal(calls[0].url, 'https://crm.example.test/api/v1/reservations');
  assert.equal(calls[0].headers['x-integration-key'], 'key-garden');
  assert.equal(calls[1].headers['x-integration-key'], 'key-ratch');
});

test('falls back to HUB_INTEGRATION_KEY when no per-branch key', () => {
  const { ctx, calls } = load({ HUB_EMITTER_ENABLED: 'true', HUB_BASE_URL: 'https://crm.example.test', HUB_INTEGRATION_KEY: 'shared' });
  ctx.__g = { branchCode: 'GARDEN', externalCode: 'MN-1', guestName: 'A', phone: '0812345678', partySize: 2, reservedFor: '2026-12-22T17:00:00+07:00' };
  vm.runInContext('emitReservationToCrmAfterSheetWrite(__g)', ctx);
  assert.equal(calls[0].headers['x-integration-key'], 'shared');
});

test('retries once on 5xx, never on 4xx', () => {
  let n = 0;
  const flaky = load(ENABLED, () => (++n === 1 ? { code: 503, body: 'down' } : { code: 201, body: '{}' }));
  flaky.ctx.__g = { branchCode: 'GARDEN', externalCode: 'MN-1', guestName: 'A', phone: '0812345678', partySize: 2, reservedFor: '2026-12-22T17:00:00+07:00' };
  assert.equal(j(flaky.ctx, 'emitReservationToCrmAfterSheetWrite(__g)').sent, true);
  assert.equal(flaky.calls.length, 2);

  const bad = load(ENABLED, () => ({ code: 401, body: '{"error":"Unauthorized"}' }));
  bad.ctx.__g = flaky.ctx.__g;
  assert.throws(() => vm.runInContext('emitReservationToCrmAfterSheetWrite(__g)', bad.ctx), /CRM HTTP 401/);
  assert.equal(bad.calls.length, 1);
});

test('network exception is retried then thrown', () => {
  const down = load(ENABLED, () => new Error('DNS error'));
  down.ctx.__g = { branchCode: 'GARDEN', externalCode: 'MN-1', guestName: 'A', phone: '0812345678', partySize: 2, reservedFor: '2026-12-22T17:00:00+07:00' };
  assert.throws(() => vm.runInContext('emitReservationToCrmAfterSheetWrite(__g)', down.ctx), /DNS error/);
  assert.equal(down.calls.length, 2);
});

test('409 on a ticket means it already exists; 409 on a reservation is an error', () => {
  const t = load(ENABLED, () => ({ code: 409, body: '{"error":"IDEMPOTENCY_CONFLICT"}' }));
  t.ctx.__b = { branchCode: 'GARDEN', externalId: 'MN-1', displayName: 'A', items: [{ name: 'x', quantity: 1 }] };
  assert.equal(j(t.ctx, 'emitBookingAfterSheetWrite(__b)').reason, 'already_exists');
  t.ctx.__g = { branchCode: 'GARDEN', externalCode: 'MN-1', guestName: 'A', phone: '0812345678', partySize: 2, reservedFor: '2026-12-22T17:00:00+07:00' };
  assert.throws(() => vm.runInContext('emitReservationToCrmAfterSheetWrite(__g)', t.ctx), /CRM HTTP 409/);
});

test('booking without items never calls the CRM', () => {
  const { ctx, calls } = load(ENABLED);
  ctx.__b = { branchCode: 'GARDEN', externalId: 'MN-1', displayName: 'A', items: [] };
  assert.equal(j(ctx, 'emitBookingAfterSheetWrite(__b)').reason, 'no_preorder_items');
  assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------- sheet rows (uses the real webMasterLayout_ + webBuildRow_)

function validated(over = {}) {
  return {
    name: 'ชมเดือน ฉัตรสุธามาศ', phone: '0812345678', line: '', special: 'แพ้ถั่ว', iso: '2026-12-22', dmy: '22/12/2026', slot: '11:00 - 13:00',
    guests: 11, tables: 3, zone: { key: 'RT', label: 'ห้องแอร์ Air-conditioned Room', short: 'ห้องแอร์' }, preorder: true, minSpend: 500,
    foodTotal: 1380, lines: [{ name: 'ข้าวผัดกุ้ง', qty: 3 }, { name: 'ชาเย็น', qty: 4 }], amount: 1500, reference: 'โอน 11:05 ref123', ...over
  };
}

/** Header row of the live 'Master Database' tab (one tab, both branches). */
const LIVE_HEADERS = ['เวลาที่จอง', 'รหัสจอง', 'เลขคิว', 'สาขา', 'ช่องทางการจอง', 'พนักงานที่รับ', 'วันที่', 'รอบเวลา', 'โซนที่นั่ง', 'ชื่อ', 'เบอร์โทร', 'LINE ID', 'จำนวนท่าน', 'โต๊ะที่ใช้', 'ความต้องการพิเศษ', 'สั่งล่วงหน้า', 'สถานะการมัดจำ', 'จำนวนเงินมัดจำ (บาท)', 'อ้างอิงการโอน', 'สถานะการจอง', 'หมายเลขโต๊ะ', 'บันทึกของพนักงาน', 'ผู้ลงข้อมูล', 'ยอดอาหารรวม (บาท)', 'รายการอาหารที่สั่ง'];

/** headers = [] gives the old fixed layouts (21 columns Ratchayothin, 18 columns Garden). */
function layoutFor(ctx, branch, headers = LIVE_HEADERS) {
  ctx.__sheet = {
    getLastColumn: () => headers.length,
    getLastRow: () => (headers.length ? 1 : 0),
    getRange: () => ({ getValues: () => [headers.slice()] })
  };
  return vm.runInContext(`webMasterLayout_(webCfg_('${branch}'), __sheet)`, ctx);
}

function buildRow(ctx, branch, v, now, code, layout) {
  Object.assign(ctx, { __v: v, __now: now, __code: code, __layout: layout });
  return vm.runInContext(`webBuildRow_(webCfg_('${branch}'), __v, __now, __code, '', null, 2, __layout)`, ctx);
}

function readRow(ctx, branch, row, layout) {
  Object.assign(ctx, { __row: row, __layout: layout });
  return j(ctx, `hubRowToBooking_('${branch}', __row, __layout)`);
}

for (const [layoutName, headers] of [['live 25-column', LIVE_HEADERS], ['old fixed', []]]) for (const branch of ['ratch', 'garden']) {
  test(`row built by webBuildRow_ round-trips through hubRowToBooking_ (${layoutName}, ${branch})`, () => {
    const { ctx } = load();
    const now = new Date('2026-12-21T04:18:30.456Z');
    const layout = layoutFor(ctx, branch, headers);
    assert.equal(layout.dynamic, headers.length > 0);
    const v = validated(branch === 'garden' ? { zone: { key: 'PITI', label: 'บ้านปิติ Baan Piti' }, slot: '17:00 - 19:00' } : {});
    const b = readRow(ctx, branch, buildRow(ctx, branch, v, now, 'CODE-1', layout), layout);
    assert.equal(b.code, 'CODE-1');
    assert.equal(b.name, 'ชมเดือน ฉัตรสุธามาศ');
    assert.equal(b.phone, '0812345678');
    assert.equal(b.iso, '2026-12-22');
    assert.equal(b.guests, 11);
    assert.equal(b.special, 'แพ้ถั่ว');
    assert.equal(b.depositStatus, 'pending_verify');
    assert.equal(b.amount, 1500);
    assert.deepEqual(b.items, [{ name: 'ข้าวผัดกุ้ง', quantity: 3 }, { name: 'ชาเย็น', quantity: 4 }]);
    assert.equal(b.requestedAtMs, now.getTime());
    assert.equal(b.slot, branch === 'garden' ? '17:00 - 19:00' : '11:00 - 13:00');
  });

  test(`no pre-order -> no items, deposit none (${layoutName}, ${branch})`, () => {
    const { ctx } = load();
    const layout = layoutFor(ctx, branch, headers);
    const v = validated({ preorder: false, lines: [], foodTotal: 0, amount: 0, reference: '', zone: branch === 'garden' ? { key: 'MANA', label: 'Mana Garden Cafe' } : validated().zone, slot: branch === 'garden' ? '17:00 - 19:00' : '11:00 - 13:00' });
    const b = readRow(ctx, branch, buildRow(ctx, branch, v, new Date(), 'CODE-2', layout), layout);
    assert.deepEqual(b.items, []);
    assert.equal(b.depositStatus, 'none');
  });
}

test('other-branch, Google Form, cancelled and incomplete rows are ignored; confirmed rows keep their status', () => {
  const { ctx } = load();
  const layout = layoutFor(ctx, 'ratch');
  const good = buildRow(ctx, 'ratch', validated(), new Date(), 'RT-1', layout);
  const edit = (field, value) => { const r = good.slice(); r[layout.col[field]] = value; return r; };
  assert.equal(readRow(ctx, 'ratch', good, layout).status, 'pending');
  assert.equal(readRow(ctx, 'ratch', edit('status', 'ยืนยันแล้ว'), layout).status, 'confirmed');
  assert.equal(readRow(ctx, 'garden', good, layout), null);
  for (const [field, value] of [['branch', 'Mana Garden'], ['branch', ''], ['recorder', 'Form'], ['status', 'ยกเลิก'], ['phone', ''], ['date', '']]) {
    assert.equal(readRow(ctx, 'ratch', edit(field, value), layout), null, field + '=' + value);
  }
  // a row written with the old column order into the new tab (seen on 23 Dec) must not be sent
  const shifted = new Array(25).fill('');
  shifted[0] = '2026-12-23 14:55'; shifted[1] = 'เว็บ Web'; shifted[2] = 'RT-261223-001';
  assert.equal(readRow(ctx, 'ratch', shifted, layout), null);
});

// ---------------------------------------------------------------- backfill

function backfillCtx(rowsFor, respond, props = {}) {
  const loaded = load({ ...ENABLED, ...props }, respond);
  const { ctx } = loaded;
  ctx.webOpenMaster_ = (cfg) => ({ id: 'sheet', sheet: {}, ss: {}, layout: layoutFor(ctx, cfg.key) });
  ctx.webReadRows_ = (cfg) => rowsFor(cfg.key);
  return loaded;
}

function buildRows(ctx, branch, specs) {
  const layout = layoutFor(ctx, branch);
  return specs.map((s) => {
    const row = buildRow(ctx, branch, s.v, s.now || new Date(), s.code, layout);
    if (s.patch) s.patch(row);
    return row;
  });
}

test('backfill sends upcoming web bookings only, dry run sends nothing, reruns are idempotent keys', () => {
  const today = vm.runInContext("Utilities.formatDate(new Date(), 'Asia/Bangkok', 'yyyy-MM-dd')", load().ctx);
  const tomorrow = fmtDate(new Date(Date.now() + 86400e3), 'x', 'yyyy-MM-dd');
  const yesterday = fmtDate(new Date(Date.now() - 86400e3), 'x', 'yyyy-MM-dd');
  const dmy = (iso) => { const [y, m, d] = iso.split('-'); return `${+d}/${+m}/${y}`; };

  const loaded = backfillCtx(() => rows, () => ({ code: 201, body: '{}' }), { HUB_TICKET_BRANCHES: 'GARDEN, RATCHAYOTHIN' });
  const { ctx, calls } = loaded;
  const rows = buildRows(ctx, 'ratch', [
    { code: 'RT-A', v: validated({ iso: tomorrow, dmy: dmy(tomorrow) }) },
    { code: 'RT-B', v: validated({ iso: tomorrow, dmy: dmy(tomorrow), preorder: false, lines: [], foodTotal: 0, amount: 0, reference: '' }) },
    { code: 'RT-C', v: validated({ iso: yesterday, dmy: dmy(yesterday) }) },
    { code: 'RT-D', v: validated({ iso: tomorrow, dmy: dmy(tomorrow) }), patch: (r) => { r[LIVE_HEADERS.indexOf('สถานะการจอง')] = 'ยกเลิก'; } }
  ]);

  vm.runInContext("hubBackfillBranch_('ratch', true)", ctx);
  assert.equal(calls.length, 0, 'dry run must not call the CRM');

  const result = j(ctx, "hubBackfillBranch_('ratch', false)");
  assert.equal(result.reservations, 2);
  assert.equal(result.tickets, 1);
  assert.equal(result.failed, 0);
  const res = calls.filter((c) => c.url.endsWith('/reservations')).map((c) => c.body.externalCode);
  const ev = calls.filter((c) => c.url.endsWith('/events'));
  assert.deepEqual(res.sort(), ['RT-A', 'RT-B']);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].body.externalId, 'RT-A');
  assert.equal(ev[0].body.pickupDate, tomorrow);
  assert.equal(ev[0].body.branchCode, 'RATCHAYOTHIN');

  const firstKey = ev[0].body.idempotencyKey;
  vm.runInContext("hubBackfillBranch_('ratch', false)", ctx);
  const again = calls.filter((c) => c.url.endsWith('/events')).slice(-1)[0];
  assert.equal(again.body.idempotencyKey, firstKey);
  assert.deepEqual(again.body, ev[0].body, 'second run must be byte-identical so the CRM treats it as a duplicate');
  void today;
});

test('live emit and backfill build the same ticket (same key, same requestedAt)', () => {
  const tomorrow = fmtDate(new Date(Date.now() + 86400e3), 'x', 'yyyy-MM-dd');
  const dmy = (iso) => { const [y, m, d] = iso.split('-'); return `${+d}/${+m}/${y}`; };
  const submittedAt = new Date('2026-12-21T04:18:30.789Z');
  const loaded = backfillCtx(() => rows, () => ({ code: 201, body: '{}' }), { HUB_TICKET_BRANCHES: 'GARDEN, RATCHAYOTHIN' });
  const { ctx, calls } = loaded;
  const v = validated({ iso: tomorrow, dmy: dmy(tomorrow) });
  const rows = buildRows(ctx, 'ratch', [{ code: 'RT-261221-001', v, now: submittedAt }]);

  // what webSubmitBooking sends right after the row is saved
  ctx.__live = { branchCode: 'RATCHAYOTHIN', externalId: 'RT-261221-001', displayName: v.name, partySize: v.guests, pickupDate: v.iso, pickupSlot: v.slot, requestedAt: submittedAt.toISOString(), note: v.special, items: v.lines.map((l) => ({ name: l.name, quantity: l.qty })) };
  vm.runInContext('emitBookingAfterSheetWrite(__live, "sheet", 7)', ctx);
  vm.runInContext("hubBackfillBranch_('ratch', false)", ctx);
  const events = calls.filter((c) => c.url.endsWith('/events'));
  assert.equal(events.length, 2);
  assert.deepEqual(events[0].body, events[1].body);
});

test('by default only Garden pre-orders become CRM kitchen tickets (Ratchayothin already reaches /kds via webPushToKds_)', () => {
  const tomorrow = fmtDate(new Date(Date.now() + 86400e3), 'x', 'yyyy-MM-dd');
  const [y, m, d] = tomorrow.split('-');
  const rows = {};
  const { ctx, calls } = backfillCtx((key) => rows[key], () => ({ code: 201, body: '{}' }));
  const v = validated({ iso: tomorrow, dmy: `${+d}/${+m}/${y}` });
  // one shared tab: both branches read the same rows
  rows.ratch = rows.garden = [
    ...buildRows(ctx, 'ratch', [{ code: 'RT-1', v }]),
    ...buildRows(ctx, 'garden', [{ code: 'MN-1', v: { ...v, slot: '17:00 - 19:00', zone: { key: 'PITI', label: 'บ้านปิติ Baan Piti' } } }])
  ];
  vm.runInContext('crmBackfillAll()', ctx);
  assert.deepEqual(calls.map((c) => c.url.split('/').pop() + ' ' + c.body.externalCode + ' ' + c.body.externalId + ' ' + c.body.branchCode), [
    'reservations RT-1 undefined RATCHAYOTHIN',
    'reservations MN-1 undefined GARDEN',
    'events undefined MN-1 GARDEN'
  ]);
  ctx.__b = { branchCode: 'RATCHAYOTHIN', externalId: 'RT-1', displayName: 'A', items: [{ name: 'x', quantity: 1 }] };
  assert.equal(j(ctx, 'emitBookingAfterSheetWrite(__b)').reason, 'ticket_not_needed');
});

test('a failed row is counted and does not stop the run', () => {
  const tomorrow = fmtDate(new Date(Date.now() + 86400e3), 'x', 'yyyy-MM-dd');
  const dmy = (iso) => { const [y, m, d] = iso.split('-'); return `${+d}/${+m}/${y}`; };
  const loaded = backfillCtx(() => rows, (call) => (call.body.externalCode === 'RT-X' ? { code: 400, body: 'bad' } : { code: 201, body: '{}' }));
  const { ctx } = loaded;
  const rows = buildRows(ctx, 'ratch', [
    { code: 'RT-X', v: validated({ iso: tomorrow, dmy: dmy(tomorrow), preorder: false, lines: [], foodTotal: 0, amount: 0, reference: '' }) },
    { code: 'RT-Y', v: validated({ iso: tomorrow, dmy: dmy(tomorrow), preorder: false, lines: [], foodTotal: 0, amount: 0, reference: '' }) }
  ]);
  const result = j(ctx, "hubBackfillBranch_('ratch', false)");
  assert.equal(result.failed, 1);
  assert.equal(result.reservations, 1);
});

test('backfill does nothing while the emitter is disabled', () => {
  const loaded = load({ ...ENABLED, HUB_EMITTER_ENABLED: '' });
  assert.equal(j(loaded.ctx, "hubBackfillBranch_('ratch', false)").reservations, 0);
  assert.equal(loaded.calls.length, 0);
});

test('crmSetupCheck never prints key values', () => {
  const loaded = load(ENABLED, () => ({ code: 400, body: '{}' }));
  const lines = vm.runInContext('crmSetupCheck()', loaded.ctx).join('\n');
  assert.ok(!lines.includes('key-ratch') && !lines.includes('key-garden'));
  assert.match(lines, /route is live/);
});
