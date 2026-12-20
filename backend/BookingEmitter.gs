/**
 * mana-booking → mana-smart-crm queue event emitter.
 * Call only after the booking row has been successfully written to its Sheet.
 *
 * Script Properties:
 *   HUB_EMITTER_ENABLED  'true' to enable (defaults to off)
 *   HUB_EVENTS_URL       e.g. https://mana-smart-crm-dev.vercel.app/api/v1/events
 *   HUB_INTEGRATION_KEY  Branch integration key (GARDEN or RATCHAYOTHIN)
 */
function emitBookingAfterSheetWrite(booking, sheetId, rowNumber) {
  var properties = PropertiesService.getScriptProperties();
  if (properties.getProperty('HUB_EMITTER_ENABLED') !== 'true') {
    return { sent: false, reason: 'disabled' };
  }

  var items = Array.isArray(booking.items) ? booking.items : [];
  if (items.length === 0) return { sent: false, reason: 'no_preorder_items' };

  var payload = {
    eventType: 'booking',
    source: 'mana-booking',
    idempotencyKey: deterministicKey_('mana-booking', String(sheetId) + ':' + String(rowNumber)),
    branchCode: String(booking.branchCode || '').trim().toUpperCase(),
    externalId: String(booking.externalId || rowNumber),
    displayName: String(booking.displayName || '').trim(),
    requestedAt: booking.requestedAt || new Date().toISOString(),
    items: items.map(function (item) {
      var normalized = { name: String(item.name || '').trim() };
      if (item.quantity !== undefined && item.quantity !== null && item.quantity !== '') normalized.quantity = Number(item.quantity);
      if (item.note) normalized.note = String(item.note);
      return normalized;
    })
  };
  if (booking.partySize !== undefined && booking.partySize !== null && booking.partySize !== '') {
    payload.partySize = Number(booking.partySize);
  }
  if (booking.pickupDate) payload.pickupDate = String(booking.pickupDate);
  if (booking.pickupSlot) payload.pickupSlot = String(booking.pickupSlot);
  if (booking.note) payload.note = String(booking.note);

  var url = properties.getProperty('HUB_EVENTS_URL');
  var key = properties.getProperty('HUB_INTEGRATION_KEY');
  if (!url || !key) {
    Logger.log('emitBookingAfterSheetWrite skipped: missing HUB_EVENTS_URL or HUB_INTEGRATION_KEY');
    return { sent: false, reason: 'missing_config' };
  }

  var response = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-integration-key': key },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  var status = response.getResponseCode();
  if (status < 200 || status >= 300) throw new Error('CRM booking emitter returned HTTP ' + status);
  return { sent: true, status: status };
}

function deterministicKey_(source, stableRecordId) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, source + ':' + stableRecordId);
  var hex = bytes.map(function (b) { return ('0' + ((b + 256) % 256).toString(16)).slice(-2); }).join('');
  return source + ':' + hex;
}

/**
 * Sync every booking (with or without pre-order) into CRM /reservations table.
 * Script Properties:
 *   HUB_EMITTER_ENABLED   'true' to enable (defaults to off)
 *   HUB_RESERVATIONS_URL  e.g. https://mana-smart-crm.vercel.app/api/v1/reservations
 *   HUB_INTEGRATION_KEY   Branch integration key (GARDEN or RATCHAYOTHIN)
 */
function emitReservationToCrmAfterSheetWrite(reservation) {
  var properties = PropertiesService.getScriptProperties();
  if (properties.getProperty('HUB_EMITTER_ENABLED') !== 'true') {
    return { sent: false, reason: 'disabled' };
  }
  var url = properties.getProperty('HUB_RESERVATIONS_URL');
  var key = properties.getProperty('HUB_INTEGRATION_KEY');
  if (!url || !key) {
    return { sent: false, reason: 'missing_config' };
  }

  var payload = {
    branchCode: String(reservation.branchCode || '').trim().toUpperCase(),
    externalCode: String(reservation.externalCode || '').trim(),
    guestName: String(reservation.guestName || '').trim(),
    phone: String(reservation.phone || '').trim(),
    partySize: Number(reservation.partySize || 1),
    reservedFor: String(reservation.reservedFor),
    timeSlot: reservation.timeSlot ? String(reservation.timeSlot) : undefined,
    seatingZone: reservation.seatingZone ? String(reservation.seatingZone) : undefined,
    depositStatus: reservation.depositStatus || 'none',
    depositAmountBaht: Number(reservation.depositAmountBaht || 0),
    status: reservation.status || 'pending',
    source: 'mana-booking',
    note: reservation.note ? String(reservation.note) : undefined
  };

  var response = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-integration-key': key },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  var status = response.getResponseCode();
  if (status < 200 || status >= 300) throw new Error('CRM reservation emitter returned HTTP ' + status);
  return { sent: true, status: status };
}
