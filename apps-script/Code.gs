/**
 * Texas IORG event registration – backend (Google Apps Script, bound to a Google Sheet).
 *
 * What it does
 *   register    – checks the request against events.json, recomputes the total, writes the
 *                 registration + one row per attendee to the sheet, emails a confirmation.
 *   createOrder – creates a PayPal order for the amount stored in the sheet (never the browser's number).
 *   capture     – captures the PayPal payment, marks the registration Paid, emails a receipt.
 *
 * Script properties (Project Settings > Script properties):
 *   EVENTS_URL       https://txiorg.com/events.json   (the live events file)
 *   PAYPAL_CLIENT_ID from developer.paypal.com > Apps & Credentials
 *   PAYPAL_SECRET    same place – keep this secret, it only lives here
 *   PAYPAL_ENV       sandbox  or  live
 *   NOTIFY_EMAIL     optional – gets a copy of every confirmation (comma-separate several)
 *   ALERT_EMAIL      optional – gets a short "new registration" alert and a "payment received" alert,
 *                    with a link to the sheet (comma-separate several)
 *   REPLY_TO         optional – reply-to address on emails, e.g. registrations@txiorg.com
 *   ORG_NAME         optional – defaults to "Texas IORG"
 *   CURRENCY         optional – defaults to USD
 *   FEE_PERCENT      optional – card fee percent for the "cover the fee" option, default 3.49
 *   FEE_FIXED        optional – card fixed fee in dollars, default 0.49
 *   PAYMENT_PROVIDER zeffy or paypal (default paypal)
 *   ZEFFY_URL        link to the Zeffy "Registration payment" form (used in emails)
 *   ZEFFY_TIP_PERCENT optional – suggested Zeffy tip shown in emails, percent of total (default 5)
 *   ZEFFY_AMOUNTS_IN_DOLLARS optional – set to true only if Zeffy amounts ever come in dollars instead of cents
 *   ZEFFY_API_KEY    from Zeffy > Settings > Integrations; lets the script read payments
 *   SEND_FROM        optional – address to send from, e.g. txiorg-registration@kantex.net. It must be set up
 *                    in the script owner's Gmail under Settings > Accounts > "Send mail as".
 *   SHEET_ID         only if the script is its own project (made at script.google.com) instead of
 *                    being opened from the sheet: the ID from the sheet's address, between /d/ and /edit
 *   CHECK_PAYABLE_TO optional – defaults to "Grand Assembly of Texas"
 *   CHECK_MAIL_TO    optional – check mailing address; use \n between lines
 */

var REG_SHEET = 'Registrations';
var ATT_SHEET = 'Attendees';
var REG_HEADERS = ['Submitted', 'Confirmation #', 'Event ID', 'Event', 'Event date', 'Registrant',
  'Email', 'Phone', 'Assembly', 'People', 'Amount due', 'Payment method', 'Status',
  'PayPal order ID', 'PayPal capture ID', 'Amount paid', 'Paid at', 'Payer email', 'Waiver accepted', 'Notes', 'Processing fee', 'Registrant title', 'Late fee', 'Payment ID', 'Receipt sent'];
// Base columns. Each event's per-person questions (attendeeFields in events.json) get their own
// columns, added to the right the first time they're used. Columns are matched by header name.
var ATT_HEADERS = ['Confirmation #', 'Event', 'First name', 'Last name', 'Title', 'Registering as', 'Price',
  'Guardian name', 'Guardian phone', 'Registrant email', 'Assembly'];

// Column numbers in the Registrations sheet (1-based)
var COL = {};
REG_HEADERS.forEach(function (h, i) { COL[h] = i + 1; });

function prop(name, fallback) {
  var v = PropertiesService.getScriptProperties().getProperty(name);
  return v == null || v === '' ? fallback : v;
}

function doGet() {
  return json({ ok: true, service: 'txiorg-registration' });
}

function doPost(e) {
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (body.website) return json({ ok: true, ref: 'TX-000000', total: 0 }); // spam honeypot filled in
    if (!body.action) {
      // Zeffy webhook: don't trust the body, just go read payments from Zeffy's API.
      return json({ ok: true, matched: syncZeffy() });
    }
    switch (body.action) {
      case 'register': return json(register(body));
      case 'createOrder': return json(createOrder(String(body.ref || '')));
      case 'capture': return json(capture(String(body.ref || ''), String(body.orderId || '')));
      default: throw new Error('Unknown request.');
    }
  } catch (err) {
    console.error(err);
    return json({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ---------------------------------------------------------------- register

function register(b) {
  var ev = findEvent(b.eventId);
  if (!ev) throw new Error('That event was not found.');
  if (!eventOpen(ev)) throw new Error('Registration for this event is closed.');

  var r = b.registrant || {};
  ['firstName', 'lastName', 'email', 'phone'].forEach(function (k) {
    if (!clean(r[k])) throw new Error('Please fill in your contact information.');
  });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean(r.email))) throw new Error('Please check your email address.');
  if (ev.askAssembly !== false && !clean(r.assembly)) throw new Error('Please enter your assembly.');
  if (ev.waiver && !b.waiverAccepted) throw new Error('Please accept the permission statement.');

  var list = Array.isArray(b.attendees) ? b.attendees : [];
  var max = ev.maxAttendees || 30;
  if (!list.length) throw new Error('Add at least one person.');
  if (list.length > max) throw new Error('This event allows up to ' + max + ' people per registration.');

  // Recompute prices from events.json so the browser can't change them.
  var total = 0;
  var people = list.map(function (a) {
    var t = (ev.tickets || []).filter(function (x) { return x.id === a.ticketId; })[0];
    if (!t) throw new Error('Unknown registration type.');
    if (!clean(a.firstName) || !clean(a.lastName)) throw new Error('Every person needs a first and last name.');
    if (t.minor && (!clean(a.guardianName) || !clean(a.guardianPhone))) {
      throw new Error('Please add a parent or guardian for ' + clean(a.firstName) + '.');
    }
    var price = Number(t.price || 0);
    total += price;
    return {
      firstName: clean(a.firstName), lastName: clean(a.lastName), title: clean(a.title), label: t.label, price: price,
      guardianName: t.minor ? clean(a.guardianName) : '', guardianPhone: t.minor ? fmtPhone(a.guardianPhone) : '',
      answers: answersFor(ev, t, a.extra || {}, clean(a.firstName))
    };
  });
  total = Math.round(total * 100) / 100;

  var checksOk = ev.allowCheck && !(ev.checksOnlyBeforeDeadline && isLate(ev));
  if (total > 0 && b.method === 'check' && !checksOk) {
    throw new Error('Checks are no longer accepted for this event. Please choose online payment.');
  }
  var method = total === 0 ? 'None (free)' : (b.method === 'check' && checksOk ? 'Check' : 'Online');
  var late = total > 0 && isLate(ev) ? Number(ev.lateFee) : 0;
  total = Math.round((total + late) * 100) / 100;
  var fee = method === 'Online' && b.coverFee ? processingFee(total) : 0;
  total = Math.round((total + fee) * 100) / 100;
  var status = total === 0 ? 'Complete' : (method === 'Check' ? 'Awaiting check' : 'Awaiting payment');

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var reg = sheet(REG_SHEET, REG_HEADERS);
    var att = sheet(ATT_SHEET, ATT_HEADERS);
    var ref = newRef(reg);
    var name = clean(r.firstName) + ' ' + clean(r.lastName);
    var row = {};
    row['Submitted'] = new Date();
    row['Confirmation #'] = ref;
    row['Event ID'] = ev.id;
    row['Event'] = ev.title;
    row['Event date'] = ev.date;
    row['Registrant'] = name;
    row['Email'] = clean(r.email);
    row['Phone'] = fmtPhone(r.phone);
    row['Assembly'] = clean(r.assembly);
    row['People'] = people.length;
    row['Amount due'] = total;
    row['Payment method'] = method;
    row['Status'] = status;
    row['Waiver accepted'] = ev.waiver ? (b.waiverAccepted ? 'Yes' : 'No') : '';
    row['Notes'] = clean(b.notes).slice(0, 2000);
    row['Processing fee'] = fee;
    row['Registrant title'] = clean(r.title);
    row['Late fee'] = late;
    reg.appendRow(REG_HEADERS.map(function (h) { return row[h] == null ? '' : safeCell(row[h]); }));

    var records = people.map(function (p) {
      var rec = {
        'Confirmation #': ref, 'Event': ev.title, 'First name': p.firstName, 'Last name': p.lastName, 'Title': p.title,
        'Registering as': p.label, 'Price': p.price, 'Guardian name': p.guardianName,
        'Guardian phone': p.guardianPhone, 'Registrant email': clean(r.email), 'Assembly': clean(r.assembly)
      };
      Object.keys(p.answers).forEach(function (k) { rec[k] = p.answers[k]; });
      return rec;
    });
    appendRecords(att, records);
    SpreadsheetApp.flush();

    if (status !== 'Awaiting payment' || prop('PAYMENT_PROVIDER') === 'zeffy') {
      sendConfirmation(ev, ref, name, clean(r.email), people, total, method, status, fee, late);
    }
    alertNewRegistration(ev, ref, row, people);
    var out = { ok: true, ref: ref, total: total, fee: fee, lateFee: late, status: status };
    // The check mailing address lives only in Script properties, so it isn't in the public site files.
    if (status === 'Awaiting check') out.check = { payableTo: prop('CHECK_PAYABLE_TO', 'Grand Assembly of Texas'),
      mailTo: prop('CHECK_MAIL_TO', '').replace(/\\n/g, '\n') };
    return out;
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------- PayPal

function paypalBase() {
  return prop('PAYPAL_ENV', 'sandbox') === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
}

function paypalToken() {
  var cache = CacheService.getScriptCache();
  var cached = cache.get('pp_token');
  if (cached) return cached;
  var id = prop('PAYPAL_CLIENT_ID'), secret = prop('PAYPAL_SECRET');
  if (!id || !secret) throw new Error('Online payment is not set up yet. Please contact the event team.');
  var res = UrlFetchApp.fetch(paypalBase() + '/v1/oauth2/token', {
    method: 'post',
    headers: { Authorization: 'Basic ' + Utilities.base64Encode(id + ':' + secret) },
    payload: { grant_type: 'client_credentials' },
    muteHttpExceptions: true
  });
  var data = JSON.parse(res.getContentText());
  if (!data.access_token) throw new Error('Could not connect to PayPal.');
  cache.put('pp_token', data.access_token, Math.max(60, Math.min(21600, (data.expires_in || 3600) - 120)));
  return data.access_token;
}

function paypal(method, path, payload) {
  var opts = {
    method: method,
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + paypalToken(), Prefer: 'return=representation' },
    muteHttpExceptions: true
  };
  if (payload) opts.payload = JSON.stringify(payload);
  var res = UrlFetchApp.fetch(paypalBase() + path, opts);
  var text = res.getContentText();
  return { code: res.getResponseCode(), data: text ? JSON.parse(text) : {} };
}

function createOrder(ref) {
  var found = findReg(ref);
  if (!found) throw new Error('Registration not found.');
  var v = found.values;
  if (v[COL['Status'] - 1] === 'Paid') throw new Error('This registration is already paid.');
  var amount = Number(v[COL['Amount due'] - 1]);
  if (!(amount > 0)) throw new Error('Nothing is due for this registration.');

  var res = paypal('post', '/v2/checkout/orders', {
    intent: 'CAPTURE',
    purchase_units: [{
      reference_id: ref,
      invoice_id: ref,
      custom_id: ref,
      description: String(v[COL['Event'] - 1]).slice(0, 120) + ' (' + v[COL['People'] - 1] + ' people)',
      amount: { currency_code: prop('CURRENCY', 'USD'), value: amount.toFixed(2) }
    }],
    application_context: { shipping_preference: 'NO_SHIPPING', brand_name: prop('ORG_NAME', 'Texas IORG') }
  });
  if (res.code >= 300 || !res.data.id) {
    console.error(JSON.stringify(res.data));
    throw new Error('PayPal could not start the payment. Please try again.');
  }
  found.sheet.getRange(found.row, COL['PayPal order ID']).setValue(res.data.id);
  return { ok: true, orderId: res.data.id };
}

function capture(ref, orderId) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var found = findReg(ref);
    if (!found) throw new Error('Registration not found.');
    var v = found.values;
    if (v[COL['Status'] - 1] === 'Paid') return { ok: true, status: 'Paid' };
    if (!orderId || String(v[COL['PayPal order ID'] - 1]) !== orderId) throw new Error('Payment does not match this registration.');

    var res = paypal('post', '/v2/checkout/orders/' + encodeURIComponent(orderId) + '/capture', {});
    var order = res.data;
    if (res.code >= 300) {
      // If it was already captured (double click, retry), read the order instead.
      var issue = order && order.details && order.details[0] && order.details[0].issue;
      if (issue === 'ORDER_ALREADY_CAPTURED') order = paypal('get', '/v2/checkout/orders/' + encodeURIComponent(orderId)).data;
      else if (issue === 'INSTRUMENT_DECLINED') throw new Error('The card or PayPal account was declined. Please try another payment method.');
      else { console.error(JSON.stringify(order)); throw new Error('PayPal could not complete the payment.'); }
    }

    var cap = order.purchase_units && order.purchase_units[0].payments && order.purchase_units[0].payments.captures &&
      order.purchase_units[0].payments.captures[0];
    if (order.status !== 'COMPLETED' || !cap || cap.status !== 'COMPLETED') {
      throw new Error('The payment is still pending with PayPal. We will email you once it clears.');
    }
    var paid = Number(cap.amount.value);
    var due = Number(v[COL['Amount due'] - 1]);
    var status = Math.abs(paid - due) < 0.005 ? 'Paid' : 'Check amount (paid ' + paid.toFixed(2) + ')';

    var s = found.sheet, r = found.row;
    s.getRange(r, COL['Status']).setValue(status);
    s.getRange(r, COL['PayPal capture ID']).setValue(cap.id);
    s.getRange(r, COL['Amount paid']).setValue(paid);
    s.getRange(r, COL['Paid at']).setValue(new Date());
    s.getRange(r, COL['Payer email']).setValue((order.payer && order.payer.email_address) || '');
    SpreadsheetApp.flush();

    var ev = findEvent(v[COL['Event ID'] - 1]) || { title: v[COL['Event'] - 1], date: v[COL['Event date'] - 1] };
    sendConfirmation(ev, ref, v[COL['Registrant'] - 1], v[COL['Email'] - 1], peopleFor(ref), paid, 'Online', 'Paid',
      Number(v[COL['Processing fee'] - 1]) || 0, Number(v[COL['Late fee'] - 1]) || 0);
    s.getRange(r, COL['Receipt sent']).setValue(new Date());
    alertPayment(v, paid, paid, status, 'PayPal');
    return { ok: true, status: 'Paid' };
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------- email

function sendConfirmation(ev, ref, name, email, people, total, method, status, fee, late) {
  var org = prop('ORG_NAME', 'Texas IORG');
  var cur = prop('CURRENCY', 'USD');
  var fmt = function (n) { return '$' + Number(n).toFixed(2); };
  var lines = people.map(function (p) { return p.firstName + ' ' + p.lastName + ' – ' + p.label + (p.price ? ' (' + fmt(p.price) + ')' : ''); });
  if (late) lines.push('Late registration fee (' + fmt(late) + ')');
  if (fee) lines.push('Card processing fee, which you chose to cover (' + fmt(fee) + '). Thank you!');

  var paidNow = status === 'Paid';
  var statusLine = paidNow ? 'Payment received: ' + fmt(total) + ' ' + cur + '.'
    : status === 'Awaiting check' ? 'Amount due by check: ' + fmt(total) + '. Your registration is complete once the check arrives.'
    : status === 'Awaiting payment' ? 'Amount due: ' + fmt(total) + '. Your registration is complete once it is paid.'
    : 'You are registered.';

  var zeffyUrl = prop('ZEFFY_URL', '');
  var payOnline = status === 'Awaiting payment' && prop('PAYMENT_PROVIDER') === 'zeffy';
  var tipPct = Number(prop('ZEFFY_TIP_PERCENT', '5')) || 0;
  var tip = Math.ceil(Number(total) * tipPct) / 100;
  var alreadyPaid = 'Already paid on Zeffy? You are all set. It can take up to 15 minutes for your payment to ' +
    'reach us, and then we will email your receipt. No need to pay again.';
  var zeffyText = payOnline
    ? alreadyPaid + '\n\n' +
      'How to pay online:\n' +
      '  1. Go to ' + zeffyUrl + '\n' +
      '  2. Enter ' + fmt(total) + ' as the amount.\n' +
      '  3. When asked for your confirmation number, enter ' + ref + '.\n' +
      '\n  *** PLEASE READ: THE ZEFFY TIP ***\n' +
      '  Check the tip before you pay. Zeffy does not charge us fees; it pays the card fees\n' +
      '  itself and asks for an optional tip, starting at 17%. About ' + tipPct + '% covers the fees,\n' +
      '  which is ' + fmt(tip) + ' on your total. To use that, open the tip drop-down, choose\n' +
      '  Other and enter ' + tip.toFixed(2) + '. To skip the tip, choose Other and enter 0.\n\n' +
      '  A different email or card on Zeffy is fine. Your confirmation number links the\n' +
      '  payment, and our receipt comes to this email address once it goes through.\n\n'
    : '';
  var zeffyHtml = payOnline
    ? '<p style="border-left:5px solid #2e8b3e;background:#e9f4ec;padding:10px 14px;margin:16px 0">' +
      '<strong>Already paid on Zeffy?</strong> You are all set. It can take up to 15 minutes for your payment to reach us, ' +
      'and then we will email your receipt. No need to pay again.</p>' +
      '<div style="border:2px solid #a3162f;background:#fbeef0;padding:12px 16px;margin:16px 0">' +
      '<p style="margin:0 0 8px"><strong>How to pay online</strong></p>' +
      '<ol style="margin:0 0 8px;padding-left:20px">' +
      '<li><a href="' + h(zeffyUrl) + '">Open the payment page on Zeffy</a></li>' +
      '<li>Enter <strong>' + h(fmt(total)) + '</strong> as the amount.</li>' +
      '<li>When asked for your confirmation number, enter <strong>' + h(ref) + '</strong>.</li></ol>' +
      '<div style="border:3px solid #b8860b;background:#fff6d6;padding:12px 14px;margin:12px 0">' +
      '<p style="margin:0 0 6px;font-size:17px;color:#7a1020"><strong>&#9888; Please read: the Zeffy tip</strong></p>' +
      '<p style="margin:0">Check the tip before you pay. Zeffy does not charge us fees; it pays the card fees itself and asks for an <strong>optional tip</strong>, ' +
      'starting at 17%. About ' + tipPct + '% covers the fees, which is <strong>' + h(fmt(tip)) + '</strong> on your total. ' +
      'To use that, open the tip drop-down, choose <strong>Other</strong> and enter <strong>' + tip.toFixed(2) + '</strong>. ' +
      'To skip the tip, choose Other and enter <strong>0</strong>.</p></div>' +
      '<p style="margin:0">A different email or card on Zeffy is fine. Your confirmation number links the payment, and our receipt comes to this email address once it goes through.</p></div>'
    : '';

  // Check instructions (override with CHECK_PAYABLE_TO / CHECK_MAIL_TO script properties).
  var payee = prop('CHECK_PAYABLE_TO', 'Grand Assembly of Texas');
  var mailTo = prop('CHECK_MAIL_TO', '').replace(/\\n/g, '\n');
  var byCheck = status === 'Awaiting check';
  var due = ev.deadline && !late ? prettyDate(ev.deadline) : '';
  var checkText = byCheck
    ? 'How to pay by check:\n' +
      '  Make the check for ' + fmt(total) + ' payable to "' + payee + '".\n' +
      '  Write ' + ref + ' on the memo line.\n' +
      (mailTo ? '  Mail it to:\n' + mailTo.split('\n').map(function (l) { return '    ' + l; }).join('\n') + '\n' : '  Reply to this email for the mailing address.\n') +
      (due ? '  It needs to arrive by ' + due + '.\n' : '  Please mail it right away.\n') + '\n'
    : '';
  var checkHtml = byCheck
    ? '<div style="border:2px solid #b8860b;background:#fbf4e0;padding:12px 16px;margin:16px 0">' +
      '<p style="margin:0 0 8px"><strong>How to pay by check</strong></p>' +
      '<p style="margin:0 0 8px">Make the check for <strong>' + h(fmt(total)) + '</strong> payable to <strong>' + h(payee) + '</strong>.<br>' +
      'Write <strong>' + h(ref) + '</strong> on the memo line.</p>' +
      (mailTo ? '<p style="margin:0 0 8px">Mail it to:<br>' + mailTo.split('\n').map(h).join('<br>') + '</p>' : '<p style="margin:0 0 8px">Reply to this email for the mailing address.</p>') +
      (due ? '<p style="margin:0">It needs to arrive by ' + h(due) + '.</p>' : '<p style="margin:0">Please mail it right away.</p>') + '</div>'
    : '';
  var addr = ev.address ? String(ev.address).replace(/\n/g, ', ') : '';

  var when = prettyDate(ev.date);
  var subject = paidNow ? 'Payment received, you\'re registered: ' + ev.title + ' (' + ref + ')'
    : payOnline ? 'Registration received: ' + ev.title + ' (' + ref + '), how to pay'
    : 'Registered: ' + ev.title + ' (' + ref + ')';
  var intro = paidNow ? 'Thank you! Your registration for ' + ev.title + (when ? ' on ' + when : '') + ' is paid and complete.'
    : 'Thanks for registering for ' + ev.title + (when ? ' on ' + when : '') + '.';
  var text = 'Hi ' + String(name).split(' ')[0] + ',\n\n' +
    intro + '\n\n' +
    'Confirmation number: ' + ref + '\n' + statusLine + '\n\n' +
    checkText + zeffyText +
    'Registered:\n' + lines.map(function (l) { return '  ' + l; }).join('\n') + '\n\n' +
    (ev.location ? 'Where: ' + ev.location + (addr ? ', ' + addr : '') + '\n' : '') +
    (ev.time ? 'Time: ' + ev.time + '\n' : '') +
    (paidNow ? '\nKeep this email as your receipt. We look forward to seeing you!\n' : '') +
    '\nReply to this email if anything needs to change.\n\n' + org;

  var html = '<div style="font-family:Verdana,Arial,sans-serif;font-size:16px;line-height:1.5;color:#1e1a1b">' +
    '<p>Hi ' + h(String(name).split(' ')[0]) + ',</p>' +
    '<p>' + h(intro) + '</p>' +
    '<p style="font-size:18px">Confirmation number: <strong>' + h(ref) + '</strong><br>' + h(statusLine) + '</p>' +
    checkHtml + zeffyHtml +
    '<p><strong>Registered</strong><br>' + lines.map(h).join('<br>') + '</p>' +
    (ev.location ? '<p><strong>Where:</strong> ' + h(ev.location) + (addr ? ', ' + h(addr) : '') + '<br>' : '<p>') +
    (ev.time ? '<strong>Time:</strong> ' + h(ev.time) : '') + '</p>' +
    (paidNow ? '<p>Keep this email as your receipt. We look forward to seeing you!</p>' : '') +
    '<p>Reply to this email if anything needs to change.</p><p>' + h(org) + '</p></div>';

  var msg = { to: email, subject: subject, body: text, htmlBody: html, name: org };
  if (prop('REPLY_TO')) msg.replyTo = prop('REPLY_TO');
  if (prop('NOTIFY_EMAIL')) msg.bcc = prop('NOTIFY_EMAIL');
  try { sendMail(msg); } catch (err) { console.error('Email failed: ' + err); }
}

// ---------------------------------------------------------------- helpers

function findEvent(id) {
  var cache = CacheService.getScriptCache();
  var raw = cache.get('events');
  if (!raw) {
    var url = prop('EVENTS_URL');
    if (!url) throw new Error('EVENTS_URL is not set in Script properties.');
    raw = UrlFetchApp.fetch(url + (url.indexOf('?') < 0 ? '?' : '&') + 't=' + Date.now()).getContentText();
    cache.put('events', raw, 300); // 5 minutes – edits to events.json show up quickly
  }
  return JSON.parse(raw).filter(function (e) { return e.id === id; })[0] || null;
}

function todayStr() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

// "deadline" is the on-time date; "closes" (if set) is when registration stops.
function isLate(ev) {
  return !!(ev.lateFee && ev.deadline && todayStr() > ev.deadline);
}

function eventOpen(ev) {
  if (ev.open === false) return false;
  var todayStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  var closes = ev.closes || ev.deadline;
  if (closes && todayStr > closes) return false;
  if (ev.date && todayStr > ev.date) return false;
  return true;
}

function sheet(name, headers) {
  var ss = spreadsheet();
  var s = ss.getSheetByName(name);
  if (!s) {
    s = ss.insertSheet(name);
    s.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    s.setFrozenRows(1);
  } else {
    // Add any header this version of the script expects but the tab doesn't have yet, at the end.
    var lastCol = Math.max(s.getLastColumn(), 1);
    var have = s.getRange(1, 1, 1, lastCol).getValues()[0].map(String);
    headers.forEach(function (h) {
      if (have.indexOf(h) < 0) {
        have.push(h);
        s.getRange(1, have.length).setValue(h).setFontWeight('bold');
      }
    });
  }
  return s;
}

// Extra charged when someone chooses to cover the card fee, grossed up so the
// Grand Assembly receives the full registration amount after PayPal's fee.
function processingFee(amount) {
  if (!(amount > 0)) return 0;
  var pct = Number(prop('FEE_PERCENT', '3.49')) / 100;
  var fixed = Number(prop('FEE_FIXED', '0.49'));
  return Math.ceil(((amount + fixed) / (1 - pct) - amount) * 100 - 1e-9) / 100;
}

function findReg(ref) {
  if (!/^TX-[A-Z0-9]{6}$/.test(ref)) return null;
  var s = sheet(REG_SHEET, REG_HEADERS);
  var hit = s.getRange(1, COL['Confirmation #'], s.getLastRow(), 1).createTextFinder(ref).matchEntireCell(true).findNext();
  if (!hit) return null;
  var row = hit.getRow();
  return { sheet: s, row: row, values: s.getRange(row, 1, 1, REG_HEADERS.length).getValues()[0] };
}

function peopleFor(ref) {
  var s = sheet(ATT_SHEET, ATT_HEADERS);
  if (s.getLastRow() < 2) return [];
  var data = s.getRange(1, 1, s.getLastRow(), s.getLastColumn()).getValues();
  var hd = data.shift();
  var c = function (name) { return hd.indexOf(name); };
  return data.filter(function (r) { return r[c('Confirmation #')] === ref; })
    .map(function (r) {
      return { firstName: r[c('First name')], lastName: r[c('Last name')], label: r[c('Registering as')], price: r[c('Price')] };
    });
}

// Write rows by header name, adding any missing headers as new columns on the right.
function appendRecords(s, records) {
  var lastCol = Math.max(s.getLastColumn(), 1);
  var hd = s.getRange(1, 1, 1, lastCol).getValues()[0].map(String);
  records.forEach(function (rec) {
    Object.keys(rec).forEach(function (k) {
      if (hd.indexOf(k) < 0) {
        hd.push(k);
        s.getRange(1, hd.length).setValue(k).setFontWeight('bold');
      }
    });
  });
  var rows = records.map(function (rec) {
    return hd.map(function (h) { return rec[h] == null ? '' : safeCell(rec[h]); });
  });
  var start = s.getLastRow() + 1;
  s.getRange(start, 1, rows.length, hd.length).setValues(rows);
  // Show real dates as dates
  hd.forEach(function (h, i) {
    if (rows.some(function (r) { return r[i] instanceof Date; })) {
      s.getRange(start, i + 1, rows.length, 1).setNumberFormat('mm/dd/yyyy');
    }
  });
}

// Check and tidy one person's answers to the event's per-person questions.
// Ages and divisions are worked out here from the date of birth, not taken from the browser.
function answersFor(ev, ticket, extra, who) {
  var out = {}, raw = {};
  var fields = ev.attendeeFields || [];
  fields.forEach(function (f) { raw[f.id] = clean(extra[f.label]); });
  fields.forEach(function (f) {
    var col = f.column || f.label;
    var applies = !f.tickets || f.tickets.indexOf(ticket.id) >= 0;
    if (applies && f.showWhen) applies = raw[f.showWhen] === 'Yes';
    if (!applies) { out[col] = ''; return; }
    var v = raw[f.id];
    if (f.type === 'derived') {
      var src = raw[f.from];
      if (!/^\d{4}-\d{2}-\d{2}$/.test(src || '')) { out[col] = ''; return; }
      var n = f.calc === 'age' ? ageOn(src, ev.date) : Number(src);
      if (f.ranges) {
        var hit = f.ranges.filter(function (x) { return n >= x.min && n <= x.max; })[0];
        out[col] = hit ? hit.label : '';
      } else {
        out[col] = n;
      }
      return;
    }
    if (f.type === 'checkbox') { out[col] = v === 'Yes' ? 'Yes' : 'No'; return; }
    if (f.required && !v) throw new Error('Please answer "' + f.label + '" for ' + who + '.');
    if (f.type === 'select' && v && (f.options || []).indexOf(v) < 0) throw new Error('Please choose a valid "' + f.label + '" for ' + who + '.');
    if (f.type === 'date' && v) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error('Please check the ' + f.label.toLowerCase() + ' for ' + who + '.');
      if (f.ageMin != null) {
        var age = ageOn(v, ev.date);
        if (age < f.ageMin || age > f.ageMax) {
          throw new Error(who + ' will be ' + age + ' on the event date. Rainbow Girls are ' + f.ageMin + ' to ' + f.ageMax + '.');
        }
      }
      var d = v.split('-').map(Number);
      out[col] = new Date(d[0], d[1] - 1, d[2]);
      return;
    }
    out[col] = v;
  });
  return out;
}

function ageOn(birthIso, onIso) {
  var b = String(birthIso).split('-').map(Number), d = String(onIso).split('-').map(Number);
  var age = d[0] - b[0];
  if (d[1] < b[1] || (d[1] === b[1] && d[2] < b[2])) age -= 1;
  return age;
}

function newRef(s) {
  var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (var tries = 0; tries < 20; tries++) {
    var ref = 'TX-';
    for (var i = 0; i < 6; i++) ref += chars.charAt(Math.floor(Math.random() * chars.length));
    if (!findReg(ref)) return ref;
  }
  throw new Error('Could not create a confirmation number. Please try again.');
}

function prettyDate(d) {
  if (!d) return '';
  var dt = d instanceof Date ? d : new Date(String(d) + 'T12:00:00');
  if (isNaN(dt)) return String(d);
  return Utilities.formatDate(dt, Session.getScriptTimeZone(), 'EEEE, MMMM d, yyyy');
}

// 5125550100 or (512) 555.0100 -> 512-555-0100. Anything that isn't a 10-digit US number is kept as typed.
function fmtPhone(v) {
  var d = clean(v).replace(/\D/g, '');
  if (d.length === 11 && d.charAt(0) === '1') d = d.slice(1);
  return d.length === 10 ? d.slice(0, 3) + '-' + d.slice(3, 6) + '-' + d.slice(6) : clean(v);
}

function clean(v) { return String(v == null ? '' : v).trim().slice(0, 500); }

// Stop spreadsheet formula injection from form text.
function safeCell(v) {
  if (typeof v === 'string' && /^[=+\-@]/.test(v)) return "'" + v;
  return v;
}

function h(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

/** Run once from the editor to create the sheets and approve permissions. */
function setup() {
  sheet(REG_SHEET, REG_HEADERS);
  sheet(ATT_SHEET, ATT_HEADERS);
  Logger.log('Sheets ready. Events URL: ' + prop('EVENTS_URL', '(not set)'));
}


// ---------------------------------------------------------------- Zeffy

/**
 * Reads recent payments from Zeffy and marks matching registrations Paid.
 * Runs every 10 minutes (see installZeffySync) and whenever Zeffy's webhook calls the web app.
 * Matching: the confirmation number (TX-XXXXXX) the payer typed in; failing that, the payer's
 * email plus the exact amount on a single unpaid registration. Anything else goes to the
 * "Unmatched payments" tab for a person to sort out.
 */
function syncZeffy() {
  var key = prop('ZEFFY_API_KEY');
  if (!key) throw new Error('ZEFFY_API_KEY is not set in Script properties.');
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var payments = zeffyPayments(key);
    var reg = sheet(REG_SHEET, REG_HEADERS);
    var unmatched = sheet('Unmatched payments', ['Seen', 'Zeffy payment ID', 'Amount', 'Payer email', 'Payer name', 'Code found', 'Reason']);
    var seen = knownPaymentIds(reg, unmatched);
    var count = 0;
    payments.forEach(function (pmt) {
      var id = String(zf(pmt, ['id', 'paymentId', 'payment_id']) || '');
      if (!id || seen[id]) return;
      if (!zeffySucceeded(pmt)) return;
      var amount = zeffyAmount(pmt);
      var email = String(zf(pmt, ['email', 'payerEmail', 'buyerEmail', 'contact.email', 'buyer.email', 'payer.email', 'donor.email']) || '').toLowerCase();
      var name = String(zf(pmt, ['name', 'payerName', 'buyer.name', 'contact.name']) ||
        [zf(pmt, ['firstName', 'buyer.firstName', 'contact.firstName']), zf(pmt, ['lastName', 'buyer.lastName', 'contact.lastName'])].join(' ')).trim();
      var codes = (JSON.stringify(pmt).toUpperCase().match(/TX-[A-Z0-9]{6}/g) || []);
      var found = null, reason = '';
      for (var i = 0; i < codes.length && !found; i++) found = findReg(codes[i]);
      if (!found && !codes.length && email && amount) {
        found = findUnpaidByEmailAmount(reg, email, amount);
        if (!found) reason = 'No confirmation number, and no single unpaid registration for this email and amount';
      }
      if (!found && !reason) reason = codes.length ? 'Confirmation number ' + codes[0] + ' not found' : 'No confirmation number';
      if (!found) {
        unmatched.appendRow([new Date(), id, amount, email, name, codes.join(' '), reason].map(safeCell));
        alertUnmatched(amount, email, name, reason);
        return;
      }
      if (found.values[COL['Status'] - 1] === 'Paid') {
        var dup = 'Registration ' + found.values[COL['Confirmation #'] - 1] + ' was already paid (possible duplicate)';
        unmatched.appendRow([new Date(), id, amount, email, name, codes.join(' '), dup].map(safeCell));
        alertUnmatched(amount, email, name, dup);
        return;
      }
      markZeffyPaid(found, id, amount, email);
      count++;
    });
    return count;
  } finally {
    lock.releaseLock();
  }
}

function markZeffyPaid(found, id, amount, email) {
  var s = found.sheet, r = found.row, v = found.values;
  var due = Number(v[COL['Amount due'] - 1]);
  var already = Number(v[COL['Amount paid'] - 1]) || 0;
  var paid = Math.round((already + amount) * 100) / 100;
  var status = paid + 0.005 >= due ? 'Paid' : 'Check amount (paid ' + paid.toFixed(2) + ' of ' + due.toFixed(2) + ')';
  var ids = String(v[COL['Payment ID'] - 1] || '');
  s.getRange(r, COL['Status']).setValue(status);
  s.getRange(r, COL['Payment method']).setValue('Online (Zeffy)');
  s.getRange(r, COL['Amount paid']).setValue(paid);
  s.getRange(r, COL['Paid at']).setValue(new Date());
  s.getRange(r, COL['Payer email']).setValue(email);
  s.getRange(r, COL['Payment ID']).setValue(ids ? ids + ' ' + id : id);
  SpreadsheetApp.flush();
  alertPayment(v, amount, paid, status, 'Zeffy');
  if (status === 'Paid') {
    var ref = v[COL['Confirmation #'] - 1];
    var ev = findEvent(v[COL['Event ID'] - 1]) || { title: v[COL['Event'] - 1], date: v[COL['Event date'] - 1] };
    sendConfirmation(ev, ref, v[COL['Registrant'] - 1], v[COL['Email'] - 1], peopleFor(ref), paid, 'Online', 'Paid',
      0, Number(v[COL['Late fee'] - 1]) || 0);
    s.getRange(r, COL['Receipt sent']).setValue(new Date());
  }
}

function zeffyPayments(key) {
  var out = [];
  var url = 'https://api.zeffy.com/api/v1/payments?limit=100';
  for (var page = 0; page < 5 && url; page++) {
    var res = UrlFetchApp.fetch(url, { headers: { Authorization: 'Bearer ' + key }, muteHttpExceptions: true });
    if (res.getResponseCode() >= 300) throw new Error('Zeffy API error ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 300));
    var body = JSON.parse(res.getContentText());
    var list = Array.isArray(body) ? body : (body.data || body.payments || body.results || body.items || []);
    out = out.concat(list);
    var next = body.next || body.nextPage || (body.pagination && (body.pagination.next || body.pagination.nextUrl)) ||
      (body.links && body.links.next) || '';
    url = typeof next === 'string' && /^https?:/.test(next) ? next : '';
  }
  return out;
}

function zeffySucceeded(p) {
  var st = String(zf(p, ['status', 'state', 'paymentStatus']) || 'succeeded').toLowerCase();
  return !/(fail|refund|cancel|declin|pending|dispute)/.test(st);
}

// Amount actually paid, in dollars. Zeffy's API reports amounts in cents (a $1.00 payment comes back
// as 100), so they're divided by 100. If Zeffy ever switches to dollars, set ZEFFY_AMOUNTS_IN_DOLLARS
// to true in Script properties.
function zeffyAmount(p) {
  var cents = zf(p, ['amountInCents', 'amount_cents', 'amountCents', 'totalAmountInCents', 'netAmountInCents']);
  if (cents != null && cents !== '') return Math.round(Number(cents)) / 100;
  var v = zf(p, ['amount', 'totalAmount', 'total', 'amount.value', 'amount.amount', 'total.value']);
  if (v && typeof v === 'object') v = v.value != null ? v.value : v.amount;
  var n = Number(v);
  if (isNaN(n)) return 0;
  var inDollars = String(prop('ZEFFY_AMOUNTS_IN_DOLLARS', '')).toLowerCase() === 'true';
  return inDollars ? Math.round(n * 100) / 100 : Math.round(n) / 100;
}

// First non-empty value among several possible field paths ("a.b" for nested).
function zf(obj, paths) {
  for (var i = 0; i < paths.length; i++) {
    var cur = obj, parts = paths[i].split('.');
    for (var j = 0; j < parts.length && cur != null; j++) cur = cur[parts[j]];
    if (cur != null && cur !== '') return cur;
  }
  return null;
}

function knownPaymentIds(reg, unmatched) {
  var seen = {};
  if (reg.getLastRow() > 1) {
    reg.getRange(2, COL['Payment ID'], reg.getLastRow() - 1, 1).getValues().forEach(function (r) {
      String(r[0] || '').split(/\s+/).forEach(function (x) { if (x) seen[x] = true; });
    });
  }
  if (unmatched.getLastRow() > 1) {
    unmatched.getRange(2, 2, unmatched.getLastRow() - 1, 1).getValues().forEach(function (r) { if (r[0]) seen[String(r[0])] = true; });
  }
  return seen;
}

function findUnpaidByEmailAmount(reg, email, amount) {
  if (reg.getLastRow() < 2) return null;
  var data = reg.getRange(2, 1, reg.getLastRow() - 1, REG_HEADERS.length).getValues();
  var hits = [];
  data.forEach(function (row, i) {
    if (String(row[COL['Email'] - 1]).toLowerCase() === email &&
        row[COL['Status'] - 1] === 'Awaiting payment' &&
        Math.abs(Number(row[COL['Amount due'] - 1]) - amount) < 0.005) hits.push(i + 2);
  });
  if (hits.length !== 1) return null;
  return { sheet: reg, row: hits[0], values: reg.getRange(hits[0], 1, 1, REG_HEADERS.length).getValues()[0] };
}

/** Run once from the editor to check Zeffy every 10 minutes. */
function installZeffySync() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncZeffy' || t.getHandlerFunction() === 'onStatusEdit') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('syncZeffy').timeBased().everyMinutes(10).create();
  ScriptApp.newTrigger('onStatusEdit').forSpreadsheet(spreadsheet()).onEdit().create();
  Logger.log('Zeffy sync will run every 10 minutes. Setting a Status to Paid in the sheet now emails a receipt.');
}

/**
 * Runs when someone edits the sheet (installed by installZeffySync). When a Status on the
 * Registrations tab is changed to "Paid" by hand (a check arrived), this fills in Amount paid and
 * Paid at if they're blank and emails the registrant a receipt, once.
 */
function onStatusEdit(e) {
  try {
    var rng = e && e.range;
    if (!rng || rng.getSheet().getName() !== REG_SHEET) return;
    var s = sheet(REG_SHEET, REG_HEADERS);
    var statusCol = COL['Status'];
    if (statusCol < rng.getColumn() || statusCol > rng.getLastColumn()) return;
    for (var r = rng.getRow(); r <= rng.getLastRow(); r++) {
      if (r < 2) continue;
      var v = s.getRange(r, 1, 1, REG_HEADERS.length).getValues()[0];
      if (String(v[statusCol - 1]).trim().toLowerCase() !== 'paid') continue;
      if (v[COL['Receipt sent'] - 1]) continue;
      var ref = v[COL['Confirmation #'] - 1];
      if (!ref || !v[COL['Email'] - 1]) continue;
      var due = Number(v[COL['Amount due'] - 1]) || 0;
      var paid = Number(v[COL['Amount paid'] - 1]) || due;
      if (!v[COL['Amount paid'] - 1]) s.getRange(r, COL['Amount paid']).setValue(paid);
      if (!v[COL['Paid at'] - 1]) s.getRange(r, COL['Paid at']).setValue(new Date());
      s.getRange(r, COL['Receipt sent']).setValue(new Date());
      SpreadsheetApp.flush();
      var ev = findEvent(v[COL['Event ID'] - 1]) || { title: v[COL['Event'] - 1], date: v[COL['Event date'] - 1] };
      sendConfirmation(ev, ref, v[COL['Registrant'] - 1], v[COL['Email'] - 1], peopleFor(ref), paid,
        v[COL['Payment method'] - 1] || 'Check', 'Paid', Number(v[COL['Processing fee'] - 1]) || 0, Number(v[COL['Late fee'] - 1]) || 0);
      alertPayment(v, paid, paid, 'Paid', 'hand');
    }
  } catch (err) {
    console.error('onStatusEdit: ' + err);
  }
}

/** Run from the editor to see what Zeffy sends for your most recent payment. */
function zeffyDebug() {
  var list = zeffyPayments(prop('ZEFFY_API_KEY'));
  Logger.log('Payments returned: ' + list.length);
  if (list.length) Logger.log(JSON.stringify(list[0], null, 2));
}


// Send from SEND_FROM (a Gmail "Send mail as" address) when it's set up; otherwise send normally
// from the script owner's address. A bad or unverified SEND_FROM never stops an email going out.
// ---------------------------------------------------------------- alerts to the team (ALERT_EMAIL)

function sheetLink() {
  try { return spreadsheet().getUrl(); } catch (err) { return ''; }
}

function sendAlert(subject, lines) {
  var to = prop('ALERT_EMAIL', '');
  if (!to) return;
  var link = sheetLink();
  var body = lines.join('\n') + (link ? '\n\nOpen the sheet: ' + link : '');
  var html = '<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5">' +
    lines.map(function (l) { return l ? '<div>' + h(l) + '</div>' : '<div>&nbsp;</div>'; }).join('') +
    (link ? '<p><a href="' + h(link) + '">Open the sheet</a></p>' : '') + '</div>';
  try {
    sendMail({ to: to, subject: subject, body: body, htmlBody: html, name: prop('ORG_NAME', 'Texas IORG') + ' Registration' });
  } catch (err) { console.error('Alert email failed: ' + err); }
}

function money(n) { return '$' + (Number(n) || 0).toFixed(2); }

function alertNewRegistration(ev, ref, row, people) {
  var who = row['Registrant'] + (row['Assembly'] ? ', ' + row['Assembly'] : '');
  var lines = [
    who + ' registered ' + people.length + (people.length === 1 ? ' person' : ' people') + ' for ' + ev.title + '.',
    (row['Registrant title'] ? 'Title: ' + row['Registrant title'] : ''),
    'Email: ' + row['Email'] + '   Phone: ' + row['Phone'],
    '',
    'People: ' + people.map(function (p) { return p.firstName + ' ' + p.lastName + ' (' + p.label + ')'; }).join(', '),
    'Total: ' + money(row['Amount due']) + (row['Late fee'] ? ' (includes ' + money(row['Late fee']) + ' late fee)' : ''),
    'Paying by: ' + (row['Payment method'] === 'Online' ? 'Online' : row['Payment method']),
    'Status: ' + row['Status'],
    'Confirmation #: ' + ref
  ].filter(function (l, i) { return l !== '' || i === 3; });
  sendAlert('New registration: ' + who + ' (' + people.length + ') ' + ref, lines);
}

function alertPayment(v, amount, paidTotal, status, source) {
  var ref = v[COL['Confirmation #'] - 1];
  var who = v[COL['Registrant'] - 1] + (v[COL['Assembly'] - 1] ? ', ' + v[COL['Assembly'] - 1] : '');
  var full = status === 'Paid';
  sendAlert((full ? 'Paid: ' : 'Partial payment: ') + ref + ' ' + money(amount) + ' from ' + v[COL['Registrant'] - 1], [
    who + ' paid ' + money(amount) + (source === 'hand' ? ' (marked Paid in the sheet).' : ' on ' + source + '.'),
    'Event: ' + v[COL['Event'] - 1],
    'Amount due: ' + money(v[COL['Amount due'] - 1]) + '   Paid so far: ' + money(paidTotal),
    'Status: ' + status,
    'Confirmation #: ' + ref
  ]);
}

function alertUnmatched(amount, email, name, reason) {
  sendAlert('Payment needs a look: ' + money(amount) + ' from ' + (name || email || 'unknown'), [
    'A Zeffy payment came in that the script could not match to a registration.',
    'Amount: ' + money(amount),
    'Payer: ' + [name, email].filter(String).join(', '),
    'Reason: ' + reason,
    '',
    'It is listed on the "Unmatched payments" tab. Find the registration and mark it paid by hand.'
  ]);
}

/** Run from the editor to send yourself a sample of each alert. */
function testAlerts() {
  if (!prop('ALERT_EMAIL', '')) throw new Error('Set ALERT_EMAIL in Script properties first.');
  var ev = { title: 'Sample Event' };
  alertNewRegistration(ev, 'TX-SAMPLE', { 'Registrant': 'Jane Sample', 'Assembly': 'Austin #5', 'Registrant title': 'Mother Advisor',
    'Email': 'jane@example.com', 'Phone': '512-555-0100', 'Amount due': 60, 'Late fee': 0, 'Payment method': 'Online',
    'Status': 'Awaiting payment' }, [{ firstName: 'Amy', lastName: 'Sample', label: 'Rainbow Girl' }, { firstName: 'Jane', lastName: 'Sample', label: 'Adult' }]);
  var v = []; v[COL['Confirmation #'] - 1] = 'TX-SAMPLE'; v[COL['Registrant'] - 1] = 'Jane Sample'; v[COL['Assembly'] - 1] = 'Austin #5';
  v[COL['Event'] - 1] = 'Sample Event'; v[COL['Amount due'] - 1] = 60;
  alertPayment(v, 60, 60, 'Paid', 'Zeffy');
  Logger.log('Two sample alerts sent to ' + prop('ALERT_EMAIL'));
}

function sendMail(msg) {
  var from = prop('SEND_FROM', '');
  if (from) {
    try {
      var aliases = GmailApp.getAliases().map(function (a) { return String(a).toLowerCase(); });
      if (aliases.indexOf(from.toLowerCase()) >= 0) {
        var opts = { from: from, name: msg.name, htmlBody: msg.htmlBody };
        if (msg.replyTo) opts.replyTo = msg.replyTo;
        if (msg.bcc) opts.bcc = msg.bcc;
        GmailApp.sendEmail(msg.to, msg.subject, msg.body, opts);
        return;
      }
      console.warn('SEND_FROM ' + from + ' is not a verified "Send mail as" address in this Gmail account; sending normally.');
    } catch (err) {
      console.warn('Sending as ' + from + ' failed (' + err + '); sending normally.');
    }
  }
  MailApp.sendEmail(msg);
}

/** Run from the editor to check the "Send mail as" setup and send yourself a test. */
function testSendFrom() {
  Logger.log('SEND_FROM: ' + prop('SEND_FROM', '(not set)'));
  Logger.log('Gmail "Send mail as" addresses: ' + GmailApp.getAliases().join(', '));
  var me = Session.getEffectiveUser().getEmail();
  sendMail({ to: me, subject: 'TXIORG registration: send-from test', body: 'If this shows your SEND_FROM address as the sender, it works.',
    htmlBody: '<p>If this shows your SEND_FROM address as the sender, it works.</p>', name: prop('ORG_NAME', 'Texas IORG') });
  Logger.log('Test email sent to ' + me);
}


// The sheet this script writes to: the one it's attached to, or SHEET_ID if it runs on its own.
function spreadsheet() {
  var id = prop('SHEET_ID', '');
  if (id) return SpreadsheetApp.openById(id.trim());
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('No sheet found. Set SHEET_ID in Script properties to the ID of the Google Sheet.');
  return ss;
}
