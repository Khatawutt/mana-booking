/**
 * mana-booking -> mana-smart-crm sync (reservations + kitchen pre-order tickets).
 *
 * Paste this file into the same Apps Script project as WebApp.gs.
 * Nothing is sent until Script Property HUB_EMITTER_ENABLED = 'true'.
 *
 * Script Properties (Project Settings > Script Properties). Never commit values to the repo.
 *   HUB_EMITTER_ENABLED              'true' to turn the sync on (anything else = off)
 *   HUB_BASE_URL                     e.g. https://mana-smart-crm.vercel.app   (no trailing path)
 *   HUB_INTEGRATION_KEY_RATCHAYOTHIN key = CRM env INTEGRATION_API_KEY_RATCHAYOTHIN
 *   HUB_INTEGRATION_KEY_GARDEN       key = CRM env INTEGRATION_API_KEY_GARDEN
 *   (optional) HUB_EVENTS_URL / HUB_RESERVATIONS_URL   full URLs, override HUB_BASE_URL
 *   (optional) HUB_INTEGRATION_KEY   fallback key when a per-branch key is not set
 *   (optional) HUB_TICKET_BRANCHES   branches whose pre-orders also go to /api/v1/events (default GARDEN).
 *                                    Ratchayothin is left out because webPushToKds_ in WebApp.gs already puts its
 *                                    bookings on the kitchen screen; adding it would show every pre-order twice.
 *
 * One Apps Script project serves both branches and the CRM only accepts a branch's own key on
 * /api/v1/reservations, so use the two per-branch keys.
 *
 * Run from the editor:  crmSetupCheck()  ->  crmBackfillPreview()  ->  crmBackfillRatchayothin() / crmBackfillGarden()
 * Backfill is idempotent (same booking code = same CRM record), so it is safe to run again or on a daily trigger.
 */

var HUB_SOURCE = 'mana-booking';
var HUB_TZ = 'Asia/Bangkok';
var HUB_MAX_RUN_MS = 270000; // stay under the 6 minute Apps Script limit

// ------------------------------------------------------------------ config

function hubProp_(name) {
  return String(PropertiesService.getScriptProperties().getProperty(name) || '').trim();
}

function hubEnabled_() {
  return hubProp_('HUB_EMITTER_ENABLED') === 'true';
}

function hubKey_(branchCode) {
  return hubProp_('HUB_INTEGRATION_KEY_' + branchCode) || hubProp_('HUB_INTEGRATION_KEY');
}

/** Does this branch's pre-order go to the CRM kitchen queue? (see HUB_TICKET_BRANCHES above) */
function hubSendsTickets_(branchCode) {
  var list = hubProp_('HUB_TICKET_BRANCHES') || 'GARDEN';
  return list.toUpperCase().split(/[\s,]+/).indexOf(branchCode) > -1;
}

/** kind: 'events' | 'reservations' */
function hubUrl_(kind) {
  var explicit = hubProp_(kind === 'events' ? 'HUB_EVENTS_URL' : 'HUB_RESERVATIONS_URL');
  if (explicit) return explicit;
  var base = hubProp_('HUB_BASE_URL').replace(/\/+$/, '');
  return base ? base + '/api/v1/' + kind : '';
}

// ------------------------------------------------------------------ small helpers

function hubClip_(value, max) {
  var s = String(value === null || value === undefined ? '' : value).replace(/[\u0000-\u001f]+/g, ' ').trim();
  return s.length > max ? s.substring(0, max) : s;
}

function hubPad2_(n) {
  n = String(n);
  return n.length < 2 ? '0' + n : n;
}

/** First HH:MM of a slot such as '11:00 - 13:00' -> {h, m}; null when absent. */
function hubSlotStart_(slot) {
  var m = String(slot || '').match(/(\d{1,2}):(\d{2})/);
  return m ? { h: +m[1], m: +m[2] } : null;
}

/** Last HH:MM of a slot (its end); null when it has only one time. */
function hubSlotEnd_(slot) {
  var all = String(slot || '').match(/(\d{1,2}):(\d{2})/g);
  if (!all || all.length < 2) return null;
  var m = all[all.length - 1].match(/(\d{1,2}):(\d{2})/);
  return { h: +m[1], m: +m[2] };
}

function hubIsoAt_(iso, hm) {
  return iso + 'T' + hubPad2_(hm.h) + ':' + hubPad2_(hm.m) + ':00+07:00';
}

/** Whole-second ISO timestamp so a live emit and a later backfill build the same payload. */
function hubRequestedAt_(dateOrMs) {
  var ms = (Object.prototype.toString.call(dateOrMs) === '[object Date]') ? dateOrMs.getTime() : Number(dateOrMs);
  if (!isFinite(ms)) ms = new Date().getTime();
  return new Date(Math.floor(ms / 1000) * 1000).toISOString();
}

function hubDeterministicKey_(source, stableRecordId) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, source + ':' + stableRecordId);
  var hex = bytes.map(function (b) { return ('0' + ((b + 256) % 256).toString(16)).slice(-2); }).join('');
  return source + ':' + hex;
}

// kept for callers of the previous version
function deterministicKey_(source, stableRecordId) {
  return hubDeterministicKey_(source, stableRecordId);
}

// ------------------------------------------------------------------ payload builders (pure)

/**
 * r: {branchCode, externalCode, guestName, phone, partySize, reservedFor, timeSlot, seatingZone,
 *     depositStatus, depositAmountBaht, status, note}
 * Field limits mirror the CRM schema (POST /api/v1/reservations); over-long text is clipped, not rejected.
 */
function hubReservationPayload_(r) {
  var payload = {
    branchCode: String(r.branchCode || '').trim().toUpperCase(),
    externalCode: hubClip_(r.externalCode, 60),
    guestName: hubClip_(r.guestName, 100),
    phone: String(r.phone || '').trim(),
    partySize: Math.min(200, Math.max(1, Math.floor(Number(r.partySize) || 1))),
    reservedFor: String(r.reservedFor),
    depositStatus: r.depositStatus || 'none',
    depositAmountBaht: Math.min(1000000, Math.max(0, Number(r.depositAmountBaht) || 0)),
    status: r.status === 'confirmed' ? 'confirmed' : 'pending',
    source: HUB_SOURCE
  };
  var timeSlot = hubClip_(r.timeSlot, 40);
  var zone = hubClip_(r.seatingZone, 80);
  var note = hubClip_(r.note, 300);
  if (timeSlot) payload.timeSlot = timeSlot;
  if (zone) payload.seatingZone = zone;
  if (note) payload.note = note;
  return payload;
}

/**
 * b: {branchCode, externalId, displayName, partySize, pickupDate, pickupSlot, requestedAt, note, items:[{name, quantity}]}
 * The idempotency key comes from branch + booking code only, so a retry or backfill can never create a second ticket.
 */
function hubBookingEventPayload_(b) {
  var branchCode = String(b.branchCode || '').trim().toUpperCase();
  var externalId = hubClip_(b.externalId, 120);
  var items = [];
  (Array.isArray(b.items) ? b.items : []).forEach(function (item) {
    var name = hubClip_(item && item.name, 160);
    if (!name || items.length >= 100) return;
    var normalized = { name: name };
    var qty = Number(item.quantity);
    if (isFinite(qty) && qty > 0) normalized.quantity = Math.min(1000, qty);
    items.push(normalized);
  });
  var payload = {
    eventType: 'booking',
    source: HUB_SOURCE,
    idempotencyKey: hubDeterministicKey_(HUB_SOURCE, branchCode + ':' + externalId),
    branchCode: branchCode,
    externalId: externalId,
    displayName: hubClip_(b.displayName, 120),
    requestedAt: b.requestedAt || hubRequestedAt_(new Date()),
    items: items
  };
  var party = Math.floor(Number(b.partySize));
  if (isFinite(party) && party >= 1) payload.partySize = Math.min(500, party);
  if (b.pickupDate) payload.pickupDate = String(b.pickupDate);
  var slot = hubClip_(b.pickupSlot, 80);
  if (slot) payload.pickupSlot = slot;
  var note = hubClip_(b.note, 1000);
  if (note) payload.note = note;
  return payload;
}

// ------------------------------------------------------------------ transport

/**
 * POST JSON with one retry on network errors / 5xx. 4xx is never retried (the payload or key is wrong).
 * opts.conflictIsOk: treat HTTP 409 as success (the CRM already holds this record).
 */
function hubPost_(url, key, payload, opts) {
  opts = opts || {};
  var lastError = null;
  for (var attempt = 1; attempt <= 2; attempt++) {
    try {
      var res = UrlFetchApp.fetch(url, {
        method: 'post',
        contentType: 'application/json',
        headers: { 'x-integration-key': key },
        payload: JSON.stringify(payload),
        muteHttpExceptions: true
      });
      var status = res.getResponseCode();
      var body = String(res.getContentText() || '');
      if (status >= 200 && status < 300) return { sent: true, status: status, body: body };
      if (status === 409 && opts.conflictIsOk) return { sent: false, reason: 'already_exists', status: status };
      var err = new Error('CRM HTTP ' + status + ' ' + body.substring(0, 300));
      if (status >= 400 && status < 500) { err.noRetry = true; throw err; }
      lastError = err;
    } catch (e) {
      if (e && e.noRetry) throw e;
      lastError = e;
    }
    if (attempt < 2) Utilities.sleep(800);
  }
  throw lastError;
}

function hubPrepare_(kind, branchCode) {
  if (!hubEnabled_()) return { skip: { sent: false, reason: 'disabled' } };
  var url = hubUrl_(kind);
  var key = hubKey_(branchCode);
  if (!url || !key) {
    Logger.log('CRM sync skipped (' + kind + ', ' + branchCode + '): missing HUB_BASE_URL/HUB_' + kind.toUpperCase() + '_URL or integration key');
    return { skip: { sent: false, reason: 'missing_config' } };
  }
  return { url: url, key: key };
}

// ------------------------------------------------------------------ senders (called from WebApp.gs after the sheet row is saved)

/** Sync a booking (with or without pre-order) into CRM /reservations. Throws on failure; caller logs. */
function emitReservationToCrmAfterSheetWrite(reservation) {
  var payload = hubReservationPayload_(reservation);
  var cfg = hubPrepare_('reservations', payload.branchCode);
  if (cfg.skip) return cfg.skip;
  return hubPost_(cfg.url, cfg.key, payload);
}

/** Send a pre-order booking to the kitchen queue. 2nd/3rd args are kept for the old signature and ignored. */
function emitBookingAfterSheetWrite(booking, sheetId, rowNumber) {
  var items = Array.isArray(booking.items) ? booking.items : [];
  if (items.length === 0) return { sent: false, reason: 'no_preorder_items' };
  var payload = hubBookingEventPayload_({
    branchCode: booking.branchCode,
    externalId: booking.externalId || rowNumber,
    displayName: booking.displayName,
    partySize: booking.partySize,
    pickupDate: booking.pickupDate,
    pickupSlot: booking.pickupSlot,
    requestedAt: booking.requestedAt ? hubRequestedAt_(Date.parse(booking.requestedAt)) : undefined,
    note: booking.note,
    items: items.map(function (i) { return { name: i.name, quantity: i.quantity }; })
  });
  if (!hubSendsTickets_(payload.branchCode)) return { sent: false, reason: 'ticket_not_needed' };
  var cfg = hubPrepare_('events', payload.branchCode);
  if (cfg.skip) return cfg.skip;
  return hubPost_(cfg.url, cfg.key, payload, { conflictIsOk: true });
}

// ------------------------------------------------------------------ backfill from the Master Database

var HUB_BRANCH_CODE_ = { garden: 'GARDEN', ratch: 'RATCHAYOTHIN' };

function hubCellText_(v) {
  return String(v === null || v === undefined ? '' : v).replace(/^'/, '').trim();
}

/** Date | 'yyyy-MM-dd' | 'd/M/yyyy' -> 'yyyy-MM-dd' ('' if unknown) */
function hubIsoFromCell_(v) {
  if (v === null || v === undefined || v === '') return '';
  if (Object.prototype.toString.call(v) === '[object Date]') {
    return isNaN(v.getTime()) ? '' : Utilities.formatDate(v, HUB_TZ, 'yyyy-MM-dd');
  }
  var s = String(v).trim(), m;
  if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) return m[1] + '-' + hubPad2_(m[2]) + '-' + hubPad2_(m[3]);
  if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/))) return m[3] + '-' + hubPad2_(m[2]) + '-' + hubPad2_(m[1]);
  return '';
}

/** 'name x qty' lines -> [{name, quantity}] (split on the last ' x ') */
function hubParseItems_(text, separator) {
  var out = [];
  String(text || '').split(separator).forEach(function (line) {
    var s = String(line).trim();
    var i = s.lastIndexOf(' x ');
    if (i < 1) return;
    var qty = parseInt(s.substring(i + 3), 10);
    if (!isFinite(qty) || qty < 1) return;
    out.push({ name: s.substring(0, i).trim(), quantity: qty });
  });
  return out;
}

/** Which branch a sheet row belongs to ('' when the branch cell is empty or unknown). */
function hubBranchOfCell_(v) {
  var t = hubCellText_(v).toLowerCase();
  if (/ratch|\u0e23\u0e31\u0e0a/.test(t)) return 'ratch';
  if (/garden|\u0e01\u0e32\u0e23\u0e4c\u0e40\u0e14/.test(t)) return 'garden';
  return '';
}

/**
 * Master Database row -> booking summary, or null if the row is not a live web booking of this branch.
 * layout comes from webOpenMaster_() in WebApp.gs, so columns are found by header text, not by position.
 */
function hubRowToBooking_(branchKey, row, layout) {
  var c = layout.col;
  var cell = function (field) { return c[field] === undefined ? '' : row[c[field]]; };
  // both branches can share one tab: a row must name this branch when the tab has a branch column
  if (c.branch !== undefined && hubBranchOfCell_(cell('branch')) !== branchKey) return null;
  if (hubCellText_(cell('recorder')) !== WEB_RECORDER) return null;
  var status = hubCellText_(cell('status'));
  if (status.indexOf(WEB_CANCEL_WORD) > -1) return null;

  var code = hubCellText_(cell('code'));
  var iso = hubIsoFromCell_(cell('date'));
  var slotRaw = hubCellText_(cell('slot'));
  var slot = webNormSlot_(slotRaw) || slotRaw;
  var start = hubSlotStart_(slot);
  var phone = hubCellText_(cell('phone')).replace(/[^\d+]/g, '');
  if (!code || !iso || !start || phone.length < 8) return null;

  var amount = Number(cell('depositAmount')) || 0;
  var items;
  if (c.menu !== undefined) {
    items = hubParseItems_(hubCellText_(cell('menu')), '\n');
  } else {
    // the old 18-column Garden sheet keeps the order in the note: '<label> <total> <unit>: a x 1 ; b x 2 | <transfer ref>'
    var note = hubCellText_(cell('note')).split(' | ')[0];
    items = hubParseItems_(note.substring(note.indexOf(':') + 1), ' ; ');
  }

  var ts = cell('timestamp');
  return {
    code: code,
    name: hubCellText_(cell('name')),
    phone: phone,
    guests: Number(cell('guests')) || 1,
    iso: iso,
    slot: slot,
    zoneLabel: hubCellText_(cell('zone')),
    special: hubCellText_(cell('special')),
    status: status.indexOf(WEB_STATUS_CONFIRMED) > -1 ? 'confirmed' : 'pending',
    depositStatus: amount > 0 && hubCellText_(cell('depositStatus')) !== WEB_DEPOSIT_NONE ? 'pending_verify' : 'none',
    amount: amount,
    items: items,
    requestedAtMs: (Object.prototype.toString.call(ts) === '[object Date]') ? ts.getTime() : NaN
  };
}

/** dryRun=true only logs what would be sent. Returns counts. */
function hubBackfillBranch_(branchKey, dryRun) {
  var started = new Date().getTime();
  var branchCode = HUB_BRANCH_CODE_[branchKey];
  var result = { branch: branchCode, rows: 0, reservations: 0, tickets: 0, skipped: 0, failed: 0, stoppedEarly: false };
  if (!dryRun && !hubEnabled_()) {
    Logger.log('HUB_EMITTER_ENABLED is not "true": nothing sent. Use crmBackfillPreview() to dry-run.');
    return result;
  }
  var cfg = webCfg_(branchKey);
  var master = webOpenMaster_(cfg);
  var rows = webReadRows_(cfg, master.sheet, master.layout);
  var now = new Date();
  var today = Utilities.formatDate(now, HUB_TZ, 'yyyy-MM-dd');
  var nowMs = now.getTime();

  for (var i = 0; i < rows.length; i++) {
    if (new Date().getTime() - started > HUB_MAX_RUN_MS) { result.stoppedEarly = true; break; }
    var b = hubRowToBooking_(branchKey, rows[i], master.layout);
    if (!b || b.iso < today) { result.skipped++; continue; }
    result.rows++;

    var reservation = {
      branchCode: branchCode,
      externalCode: b.code,
      guestName: b.name,
      phone: b.phone,
      partySize: b.guests,
      reservedFor: hubIsoAt_(b.iso, hubSlotStart_(b.slot)),
      timeSlot: b.slot,
      seatingZone: b.zoneLabel,
      depositStatus: b.depositStatus,
      depositAmountBaht: b.amount,
      status: b.status,
      note: b.special
    };
    try {
      if (dryRun) Logger.log('[dry-run] reservation ' + b.code + ' ' + b.iso + ' ' + b.slot + ' x' + b.guests + (b.items.length ? ' +preorder(' + b.items.length + ')' : ''));
      else emitReservationToCrmAfterSheetWrite(reservation);
      result.reservations++;
    } catch (e) {
      result.failed++;
      Logger.log('backfill reservation ' + b.code + ' failed: ' + e);
      continue;
    }

    if (b.items.length === 0 || !hubSendsTickets_(branchCode)) continue;
    // do not create a kitchen ticket for a slot that has already ended
    var end = hubSlotEnd_(b.slot);
    if (end && b.iso === today && Date.parse(hubIsoAt_(b.iso, end)) < nowMs) continue;
    try {
      if (!dryRun) {
        emitBookingAfterSheetWrite({
          branchCode: branchCode,
          externalId: b.code,
          displayName: b.name,
          partySize: b.guests,
          pickupDate: b.iso,
          pickupSlot: b.slot,
          requestedAt: hubRequestedAt_(b.requestedAtMs),
          note: b.special,
          items: b.items
        });
      }
      result.tickets++;
    } catch (e2) {
      result.failed++;
      Logger.log('backfill ticket ' + b.code + ' failed: ' + e2);
    }
  }
  Logger.log((dryRun ? '[dry-run] ' : '') + JSON.stringify(result));
  return result;
}

function crmBackfillPreview() {
  hubBackfillBranch_('ratch', true);
  hubBackfillBranch_('garden', true);
}
function crmBackfillRatchayothin() { return hubBackfillBranch_('ratch', false); }
function crmBackfillGarden() { return hubBackfillBranch_('garden', false); }
/** Attach this one to a daily time-driven trigger (e.g. 06:00) as a safety net. */
function crmBackfillAll() {
  hubBackfillBranch_('ratch', false);
  hubBackfillBranch_('garden', false);
}

// ------------------------------------------------------------------ setup check

/** Run once after setting Script Properties. Shows which settings exist (never the key values) and whether the CRM answers. */
function crmSetupCheck() {
  var lines = [];
  lines.push('HUB_EMITTER_ENABLED = ' + (hubEnabled_() ? 'true' : 'OFF (set to true to start syncing)'));
  ['events', 'reservations'].forEach(function (kind) {
    lines.push('CRM ' + kind + ' URL = ' + (hubUrl_(kind) || 'MISSING (set HUB_BASE_URL)'));
  });
  ['RATCHAYOTHIN', 'GARDEN'].forEach(function (code) {
    var perBranch = !!hubProp_('HUB_INTEGRATION_KEY_' + code);
    var fallback = !!hubProp_('HUB_INTEGRATION_KEY');
    lines.push('key ' + code + ' = ' + (perBranch ? 'set' : (fallback ? 'using HUB_INTEGRATION_KEY fallback (reservations need a per-branch key)' : 'MISSING')));
  });
  lines.push('kitchen tickets sent for = ' + ['RATCHAYOTHIN', 'GARDEN'].filter(hubSendsTickets_).join(', '));
  // An empty body is rejected by the CRM with HTTP 400 before any auth or write, so this only proves the route is reachable.
  ['events', 'reservations'].forEach(function (kind) {
    var url = hubUrl_(kind);
    if (!url) return;
    try {
      var res = UrlFetchApp.fetch(url, { method: 'post', contentType: 'application/json', payload: '{}', muteHttpExceptions: true });
      var code = res.getResponseCode();
      lines.push('reach ' + kind + ' = HTTP ' + code + (code === 400 ? ' (OK: route is live)' : ' (expected 400)'));
    } catch (e) {
      lines.push('reach ' + kind + ' = ERROR ' + e);
    }
  });
  Logger.log(lines.join('\n'));
  return lines;
}
