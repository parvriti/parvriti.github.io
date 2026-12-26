/* =====================================================================
   dev.js - the admin-only Developer panel (dev.html).

   A vitals dashboard for the builder (Parv). Everything is computed ON OPEN
   with a single read-only crawl of the collections - no continuous tracking,
   no `usage` collection, no cron, nothing running on any other page. Storage
   is MEASURED; egress + daily ops are honest, clearly-labelled ESTIMATES
   (byte counts are JSON-length proxies, ~±20% vs Firestore's real wire size).

   Cheap by design: one .get() per collection when you open it (or tap Refresh),
   and nothing else. A quota monitor that burns quota would be a bug.
   ===================================================================== */
(function () {
  'use strict';

  var GiB = 1073741824;             // storage cap unit
  var EGRESS_CAP = 10 * GiB;        // 10 GiB / month
  var WRITE_CAP = 20000, READ_CAP = 50000;   // per day
  var DOC_LIMIT = 1048576;          // Firestore hard 1 MiB per-document ceiling

  // blob field per collection (the base64/geometry payload that dominates size)
  var COLS = [
    { id: 'notes',         label: 'Open When notes', ic: '💌', blob: 'voice' },
    { id: 'roomItems',     label: 'Board items',     ic: '📌', blob: 'img' },
    { id: 'canvasStrokes', label: 'Doodle strokes',  ic: '✏️', blob: ['pts', 'png'] },
    { id: 'savedDoodles',  label: 'Kept doodles',    ic: '🖼', blob: ['items', 'img'] },
    { id: 'cycle',         label: 'Cycle logs',      ic: '🌸', blob: null }
  ];
  // the caps the app enforces today (mirrored from open-when.js / board.js / doodle.js)
  var CAPS = [
    { name: 'Voice note', ic: '🎙', cap: 900000, src: 'open-when.js' },
    { name: 'Board photo', ic: '🖼', cap: 980000, src: 'board.js' },
    { name: 'Kept doodle', ic: '🌸', cap: 950000, src: 'doodle.js' }
  ];

  var db = null, DATA = null, loads = 20;
  var WORKER = 'https://parvriti-push.parvbajaj2000.workers.dev';
  var HOME = { riti: null, parv: null, tog: null };   // live homeState snapshots
  var STALE_H = 168;                                   // must match common.js STALE + worker samePlaceFresh

  function $(id) { return document.getElementById(id); }
  function status(t) { var e = $('devStatus'); if (e) e.textContent = t || ''; }

  /* ── formatting ── */
  function fmtBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < GiB) return (n / (1024 * 1024)).toFixed(2) + ' MB';
    return (n / GiB).toFixed(2) + ' GB';
  }
  function fmtPct(p) {
    if (p <= 0) return '0%';
    if (p < 0.1) return '<0.1%';
    if (p < 10) return p.toFixed(1) + '%';
    return Math.round(p) + '%';
  }
  function fmtNum(n) { return Math.round(n).toLocaleString('en-US'); }

  /* ── health colour: lots of headroom = green, filling = amber, tight = red ── */
  function tone(pct) { return pct >= 85 ? 'hot' : pct >= 55 ? 'warn' : 'ok'; }
  function toneCap(pct) { return pct >= 90 ? 'hot' : pct >= 75 ? 'warn' : 'ok'; }

  /* animate a bar from 0 → pct with its health colour */
  function setBar(el, pct, t) {
    if (!el) return;
    el.className = t || tone(pct);
    el.style.width = '0%';
    var w = Math.max(pct <= 0 ? 0 : 1.5, Math.min(100, pct));   // always show a sliver if non-zero
    requestAnimationFrame(function () { requestAnimationFrame(function () { el.style.width = w + '%'; }); });
  }

  /* ── reset clocks (Firestore daily quotas reset at midnight US Pacific, not IST) ── */
  function ptResetIn() {
    try {
      var parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour12: false, hour: '2-digit', minute: '2-digit' }).formatToParts(new Date());
      var h = 0, m = 0;
      parts.forEach(function (x) { if (x.type === 'hour') h = +x.value; if (x.type === 'minute') m = +x.value; });
      if (h === 24) h = 0;
      var mins = 24 * 60 - (h * 60 + m);
      return Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm';
    } catch (e) { return '·'; }
  }
  function monthResetIn() {
    var now = new Date(), end = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    var d = Math.ceil((end - now) / 86400000);
    return d + (d === 1 ? ' day' : ' days');
  }

  /* ── the crawl: one .get() per collection, aggregate sizes ── */
  /* mirrors the validation in periods.js: a doc failing this is silently dropped
     from her history, which is exactly the kind of quiet loss worth surfacing */
  function validCycle(id, v) {
    if (typeof id !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(id)) return false;
    if (!v || typeof v.start !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v.start)) return false;
    var p = v.start.split('-'), d = new Date(+p[0], +p[1] - 1, +p[2]);
    if (isNaN(d.getTime())) return false;
    return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2) === v.start;
  }
  var SANITY = { cycleBad: 0, sigless: 0 };

  function crawl() {
    if (!db) return;
    status('reading your data…');
    SANITY = { cycleBad: 0, sigless: 0 };
    var refresh = $('devRefresh'); if (refresh) refresh.disabled = true;
    var out = {};
    var jobs = COLS.map(function (c) {
      return db.collection(c.id).get().then(function (snap) {
        var count = 0, bytes = 0, blob = 0, largest = 0;
        snap.forEach(function (doc) {
          var data = doc.data() || {}, b = 0;
          try { b = JSON.stringify(data).length; } catch (e) {}
          // these ride the crawl we are already paying for: zero extra reads
          if (c.id === 'cycle' && !validCycle(doc.id, data)) SANITY.cycleBad++;
          if (c.id === 'savedDoodles' && !data.sig) SANITY.sigless++;
          bytes += b; count++; if (b > largest) largest = b;
          if (c.blob) {
            var fields = (typeof c.blob === 'string') ? [c.blob] : c.blob;   // a collection can have >1 blob field (doodles: pts + png fills)
            for (var fi = 0; fi < fields.length; fi++) {
              var v = data[fields[fi]];
              if (typeof v === 'string') blob += v.length;
              else if (v != null) { try { blob += JSON.stringify(v).length; } catch (e) {} }
            }
          }
        });
        out[c.id] = { count: count, bytes: bytes, blob: blob, largest: largest };
      }).catch(function () { out[c.id] = { count: 0, bytes: 0, blob: 0, largest: 0, err: true }; });
    });
    Promise.all(jobs).then(function () {
      DATA = out; render();
      status('updated just now · read ' + totalDocs() + ' docs');
      if (refresh) refresh.disabled = false;
    });
  }
  function totalDocs() { var n = 0; for (var k in DATA) n += DATA[k].count; return n; }

  /* ── render everything ── */
  function render() {
    if (!DATA) return;
    var total = 0, maxCol = 1;
    COLS.forEach(function (c) { var d = DATA[c.id] || {}; total += (d.bytes || 0); if ((d.bytes || 0) > maxCol) maxCol = d.bytes; });

    // Storage (measured)
    var stoPct = total / GiB * 100;
    $('stoUsed').textContent = fmtBytes(total);
    $('stoPct').textContent = fmtPct(stoPct);
    setBar($('stoBar'), stoPct, tone(stoPct));

    var rows = '';
    COLS.forEach(function (c) {
      var d = DATA[c.id] || { count: 0, bytes: 0, blob: 0, largest: 0 };
      var share = maxCol ? (d.bytes / maxCol * 100) : 0;
      var blobPct = d.bytes ? Math.round(d.blob / d.bytes * 100) : 0;
      rows += '<div class="dev-col">' +
        '<div class="dev-col-top"><span class="dev-col-l">' + c.ic + ' ' + c.label + '</span>' +
        '<span class="dev-col-r"><b>' + d.count + '</b> · ' + fmtBytes(d.bytes) + (d.err ? ' ⚠︎' : '') + '</span></div>' +
        '<div class="dev-bar tiny"><i class="rose" style="width:' + Math.max(d.bytes ? 2 : 0, share) + '%"></i></div>' +
        '<div class="dev-col-sub">' + (d.blob ? blobPct + '% blob · ' : '') + 'largest ' + fmtBytes(d.largest) + '</div>' +
        '</div>';
    });
    $('stoTable').innerHTML = rows;

    renderEstimates();
    renderLimits();
    renderChecks();
  }

  /* ══ Checks ══════════════════════════════════════════════════════════
     Everything here is either free (local state, or counted during the crawl we
     already pay for) or explicitly on demand. Nothing runs on its own, and an
     unreachable Firestore is reported as "unknown" rather than as a fault. */
  var PROBE = [
    { c: 'notes', want: 'read' }, { c: 'presence', want: 'read' }, { c: 'pings', want: 'read' },
    { c: 'roomItems', want: 'read' }, { c: 'canvasStrokes', want: 'read' }, { c: 'savedDoodles', want: 'read' },
    { c: 'settings', want: 'read' }, { c: 'homeState', want: 'read' }, { c: 'workerHealth', want: 'read' },
    { c: 'openWhenReads', want: 'read' }, { c: 'flightActive', want: 'read' }, { c: 'flights', want: 'read' },
    { c: 'cycle', want: 'read' }, { c: 'faults', want: 'read' },
    // worker-only by design: a READ here SHOULD fail
    { c: 'deviceTokens', want: 'denied' }, { c: 'celebrations', want: 'denied' }, { c: 'homeArrivals', want: 'denied' }
  ];
  var probeResult = null;
  /* NOT of the form __x__: firestore RESERVES that pattern and answers
     INVALID_ARGUMENT, which made every probe look unreachable. A normal id that
     simply does not exist still evaluates the rule, costs one read, downloads
     nothing, and comes back as a plain 'not found'. */
  var PROBE_ID = 'zz-probe-does-not-exist';

  function chkRow(label, state, detail) {
    var mark = state === 'ok' ? '✓' : state === 'unknown' ? '·' : '⚠';
    return '<div class="dev-home-r ' + (state === 'ok' ? 'ok' : state === 'unknown' ? '' : 'warn') + '">' +
      '<b>' + mark + ' ' + esc(label) + '</b><span>' + esc(detail || '') + '</span></div>';
  }

  function renderChecks() {
    var host = $('devChecks'); if (!host) return;
    var rows = '';

    // the dot, and why it is lit
    var verdict = '', why = '';
    try { verdict = sessionStorage.getItem('parvritiDevAlert') || ''; why = sessionStorage.getItem('parvritiDevAlertWhy') || ''; } catch (e) {}
    rows += chkRow('settings dot', verdict ? 'warn' : 'ok', verdict ? (verdict + ': ' + why) : 'not lit, nothing is asking for you');

    // app version and update health, all local
    var failed = 0;
    try { failed = +(localStorage.getItem('parvritiUpdateFailed') || 0); } catch (e) {}
    rows += chkRow('last app update', failed ? 'warn' : 'ok', failed ? ('a downloaded update failed to install ' + ago(failed)) : 'installed cleanly');
    var ctrl = !!(navigator.serviceWorker && navigator.serviceWorker.controller);
    rows += chkRow('service worker', ctrl ? 'ok' : 'unknown', ctrl ? 'controlling this page' : 'not controlling yet (normal right after a refresh)');
    var perm = (typeof Notification === 'undefined') ? 'unsupported' : Notification.permission;
    rows += chkRow('notifications on THIS device', perm === 'granted' ? 'ok' : 'warn', perm + (perm === 'granted' ? '' : ', pushes will not arrive here'));

    // data sanity, counted during the crawl
    rows += chkRow('cycle records', SANITY.cycleBad ? 'warn' : 'ok', SANITY.cycleBad ? (SANITY.cycleBad + ' malformed, silently dropped from her history') : 'all well formed');
    // editing a kept doodle clears its signature on purpose, so this is expected, not a fault
    rows += chkRow('kept doodles', 'ok', SANITY.sigless ? (SANITY.sigless + ' edited, so Keep cannot toggle those from the pad (by design)') : 'all have a signature');

    // push targets the dot is watching, and the baseline it compares against
    var tb = {};
    try { tb = JSON.parse(localStorage.getItem('parvritiTokenBase') || '{}'); } catch (e) {}
    if (tb.parv || tb.riti) {
      rows += chkRow('push target baseline', 'ok', 'last healthy: Parv ' + (tb.parv || 0) + ', Riti ' + (tb.riti || 0) + '. The dot speaks up only if one of these drops to zero.');
    }

    // anything that actually went wrong this session
    var log = [];
    try { log = JSON.parse(sessionStorage.getItem('parvritiDevLog') || '[]'); } catch (e) {}
    var lastF = log[log.length - 1];
    rows += chkRow('faults this session', log.length ? 'warn' : 'ok', log.length ? (log.length + ' recorded, newest: ' + lastF.kind + (lastF.n > 1 ? ' x' + lastF.n : '') + ' on ' + (lastF.page || '?')) : 'none');

    // the rules probe, only if you asked for it
    if (probeResult === 'running') rows += chkRow('firestore rules', 'unknown', 'probing…');
    else if (probeResult) {
      var bad = probeResult.filter(function (r) { return r.got !== r.want && r.got !== 'unknown'; });
      var unk = probeResult.filter(function (r) { return r.got === 'unknown'; });
      rows += chkRow('firestore rules', bad.length ? 'warn' : (unk.length ? 'unknown' : 'ok'),
        bad.length ? bad.map(function (r) { return r.c + ' is ' + r.got + ', expected ' + r.want; }).join(' · ')
          : (unk.length ? (unk.length + ' unreachable, try again when online') : (probeResult.length + ' collections behave exactly as the rules say')));
    }

    rows += renderWorkerHealth();

    rows += verRow;   // computed once; appending it asynchronously stacked a copy per render
    host.innerHTML = rows;
  }

  /* Reading the cache list is async, but the card is rebuilt several times during a
     deep check. Appending after the rebuild therefore left one extra copy of this
     row per render. Compute it ONCE, then render it synchronously with the rest. */
  var verRow = '';
  function loadVersionRow(then) {
    var sc = document.querySelector('script[src*="js/common.js?v="]');
    var m = sc && sc.src.match(/[?&]v=(\d+)/), pv = m ? m[1] : '?';
    if (!window.caches || !caches.keys) {
      verRow = chkRow('app version', 'unknown', 'this page is v' + pv + ', cache storage is not available here');
      if (then) then(); return;
    }
    caches.keys().then(function (keys) {
      var mine = keys.filter(function (k) { return /^parvriti-v\d+$/.test(k); });
      var okv = mine.length === 1 && mine[0] === 'parvriti-v' + pv;
      verRow = chkRow('app version', okv ? 'ok' : 'warn',
        'this page is v' + pv + ', cache is ' + (mine.length ? mine.join(' + ') : 'none') + (mine.length > 1 ? ' (an activate did not finish)' : ''));
      if (then) then();
    }).catch(function () { verRow = ''; if (then) then(); });
  }

  /* the worker's view: deviceTokens is read:false and homeArrivals is ruleless, so
     these two facts are invisible to the app itself. Counts and ages only, never a
     token string (the worker masks them out before they leave Firestore). */
  var workerHealth = null;
  function askWorker() {
    var user = firebase.auth().currentUser;
    if (!user) { workerHealth = { error: 'sign-in needed' }; renderChecks(); return Promise.resolve(); }
    workerHealth = 'running'; renderChecks();
    return user.getIdToken()
      .then(function (idt) { return fetch(WORKER + '/dev/health', { method: 'POST', headers: { Authorization: 'Bearer ' + idt } }); })
      .then(function (r) { return r.json(); })
      .then(function (j) { workerHealth = j; })
      .catch(function () { workerHealth = { error: 'could not reach the worker' }; });
  }
  function renderWorkerHealth() {
    if (!workerHealth) return '';
    if (workerHealth === 'running') return chkRow('the worker', 'unknown', 'asking…');
    var w = workerHealth, rows = '';
    if (w.error || w.ok === false) return chkRow('the worker', 'warn', w.error || 'reported a problem');
    // push targets: somebody at zero means every notification to them vanishes silently
    if (!w.tokens) rows += chkRow('push targets', 'unknown', 'could not be read, try again');
    else {
      ['parv', 'riti'].forEach(function (p) {
        var t = w.tokens[p] || { count: 0 };
        var name = p === 'parv' ? 'Parv' : 'Riti';
        if (!t.count) rows += chkRow('push targets: ' + name, 'warn', 'NONE. every notification to them vanishes silently');
        else {
          var age = t.newest ? (Date.now() - t.newest) / 86400000 : 999;
          rows += chkRow('push targets: ' + name, age > 30 ? 'warn' : 'ok',
            t.count + (t.count === 1 ? ' device' : ' devices') + ', last seen ' + ago(t.newest) + (age > 30 ? ' (that phone may have stopped opening the app)' : ''));
        }
      });
    }
    // a Shortcut that iOS quietly disabled stops reporting arrivals
    if (!w.arrivals) rows += chkRow('home shortcuts', 'unknown', 'could not be read, try again');
    else {
      ['parv', 'riti'].forEach(function (p) {
        var a = w.arrivals[p], name = p === 'parv' ? 'Parv' : 'Riti';
        if (!a) { rows += chkRow('home shortcuts: ' + name, 'unknown', 'no record yet'); return; }
        var days = a.at ? (Date.now() - a.at) / 86400000 : 999;
        rows += chkRow('home shortcuts: ' + name, days > 14 ? 'warn' : 'ok',
          (a.home || 'somewhere') + ', ' + ago(a.at) + (days > 14 ? ' (nothing in over 2 weeks: the Shortcut may be switched off)' : ''));
      });
    }
    /* The bot's NAME is the notification: it is the only field CarPlay renders, so a
       bot renamed in BotFather silently shows the wrong sentence, and a revoked token
       shows nothing at all. Both fail in the car, where you cannot fix them. */
    if (w.bots) {
      [['home', 'got home safe'], ['heart', 'thinking of you']].forEach(function (pair) {
        var b = w.bots[pair[0]] || {}, label = 'car bot: ' + pair[1];
        if (b.state === 'ok') rows += chkRow(label, 'ok', '\u201c' + esc(b.name) + '\u201d' + (b.username ? ' \u00b7 @' + esc(b.username) : ''));
        else if (b.state === 'renamed') rows += chkRow(label, 'warn', 'named \u201c' + esc(b.name) + '\u201d, the car would show that instead of \u201c' + esc(b.expected) + '\u201d');
        else if (b.state === 'revoked') rows += chkRow(label, 'warn', 'token rejected by Telegram (revoked in BotFather?), the car gets nothing');
        else if (b.state === 'nosecret') rows += chkRow(label, 'warn', 'no token set, the car gets nothing');
        else rows += chkRow(label, 'unknown', 'could not reach Telegram, try again');
      });
    }
    var miss = Object.keys(w.secrets || {}).filter(function (k) { return !w.secrets[k]; });
    rows += chkRow('worker secrets', miss.length ? 'warn' : 'ok', miss.length ? ('MISSING: ' + miss.join(', ')) : 'all present');
    return rows;
  }

  /* the dot fires on a push target that was healthy and went to zero. If that was
     deliberate (she turned notifications off), this accepts the new state as normal
     and the dot stops, until it changes again. */
  function acceptTokenState() {
    if (!db) return;
    db.collection('workerHealth').doc('tokens').get().then(function (s) {
      var d = s.exists ? (s.data() || {}) : {};
      var base = { parv: +d.parv || 0, riti: +d.riti || 0 };
      try { localStorage.setItem('parvritiTokenBase', JSON.stringify(base)); } catch (e) {}
      if (window.parvritiRefreshDevAlert) window.parvritiRefreshDevAlert();
      setTimeout(renderChecks, 400);
      status('noted: notifications are off on purpose, the dot will not warn about it');
    }).catch(function () { status('could not read it, try again'); });
  }

  function runProbe() {
    if (!db) return;
    probeResult = 'running'; renderChecks();
    askWorker().then(renderChecks);
    var b = $('devProbe'); if (b) b.disabled = true;
    Promise.all(PROBE.map(function (p) {
      // a get on a document that does not exist still evaluates the rule, costs one
      // read, and downloads nothing: the cheapest possible permission test
      return db.collection(p.c).doc(PROBE_ID).get()
        .then(function () { return { c: p.c, want: p.want, got: 'read' }; })
        .catch(function (e) { return { c: p.c, want: p.want, got: (e && e.code === 'permission-denied') ? 'denied' : 'unknown' }; });
    })).then(function (res) {
      probeResult = res; if (b) b.disabled = false; renderChecks();
      /* We have just read the very facts the dot exists to watch. Its own check is
         throttled to once per 30 minutes, so without this the card could show
         "Riti has NO push target" three lines under "the dot is not lit". */
      if (window.parvritiRefreshDevAlert) window.parvritiRefreshDevAlert();
      setTimeout(renderChecks, 700);
    });
  }

  /* egress + ops both scale with the loads/day model */
  function renderEstimates() {
    var n = DATA.notes || {}, r = DATA.roomItems || {}, s = DATA.canvasStrokes || {}, cy = DATA.cycle || {}, sd = DATA.savedDoodles || {};
    // egress: blob-heavy pages re-pull their whole collection on each open
    // (savedDoodles is lazy: the shelf pulls it only when opened, ~once per doodles session, so it rides the same per-load model)
    var perLoad = (n.bytes || 0) + (r.bytes || 0) + (s.bytes || 0) + (sd.bytes || 0);
    var monthly = perLoad * loads * 30;
    var egrPct = monthly / EGRESS_CAP * 100;
    $('egrUsed').textContent = fmtBytes(monthly) + ' / mo';
    $('egrPct').textContent = fmtPct(egrPct);
    setBar($('egrBar'), egrPct, tone(egrPct));
    $('egrReset').textContent = monthResetIn();

    // ops: presence heartbeat dominates; page loads add doc reads
    var writes = 1150 + loads * 2;
    var reads = 1150 + loads * ((n.count || 0) + (r.count || 0) + (cy.count || 0) + (sd.count || 0) + 3);
    var wrPct = writes / WRITE_CAP * 100, rdPct = reads / READ_CAP * 100;
    $('wrNum').textContent = '~' + fmtNum(writes);
    $('rdNum').textContent = '~' + fmtNum(reads);
    setBar($('wrBar'), wrPct, tone(wrPct));
    setBar($('rdBar'), rdPct, tone(rdPct));
    $('opReset').textContent = ptResetIn();
  }

  /* limits & nudges: each cap as a gauge vs the 1 MiB doc ceiling */
  function renderLimits() {
    var html = '';
    CAPS.forEach(function (c) {
      var pct = c.cap / DOC_LIMIT * 100, t = toneCap(pct);
      var nudge = pct >= 90
        ? 'Within a hair of the 1 MiB doc limit; body + metadata could tip a write over. Lower to ~700 KB for headroom.'
        : (pct >= 75 ? 'Comfortable, but not much spare room above the payload.' : 'Plenty of headroom.');
      html += '<div class="dev-lim">' +
        '<div class="dev-col-top"><span class="dev-col-l">' + c.ic + ' ' + c.name + ' cap</span>' +
        '<span class="dev-col-r dev-num">' + fmtBytes(c.cap) + ' · ' + Math.round(pct) + '%</span></div>' +
        '<div class="dev-bar sm"><i class="' + t + '" style="width:' + Math.min(100, pct) + '%"></i></div>' +
        '<div class="dev-col-sub ' + (t === 'hot' ? 'hot-t' : '') + '">' + nudge + ' <span class="dev-src">' + c.src + '</span></div>' +
        '</div>';
    });
    // doodle strokes: a doc-COUNT concern, not bytes
    var sc = (DATA.canvasStrokes || {}).count || 0, sPct = sc / 300 * 100;
    html += '<div class="dev-lim">' +
      '<div class="dev-col-top"><span class="dev-col-l">✏️ Doodle strokes</span>' +
      '<span class="dev-col-r dev-num">' + sc + ' / ~300</span></div>' +
      '<div class="dev-bar sm"><i class="' + tone(sPct) + '" style="width:' + Math.min(100, sPct) + '%"></i></div>' +
      '<div class="dev-col-sub">' + (sc > 300 ? 'Heavy pad; consider flattening old strokes.' : 'Well under a heavy pad. Every stroke is its own doc.') + '</div>' +
      '</div>';
    $('devLimits').innerHTML = html;
    // animate the gauge fills
    requestAnimationFrame(function () {
      var bars = $('devLimits').querySelectorAll('.dev-bar > i');
      for (var i = 0; i < bars.length; i++) { var w = bars[i].style.width; bars[i].style.width = '0%'; (function (el, ww) { requestAnimationFrame(function () { el.style.width = ww; }); })(bars[i], w); }
    });
  }

  /* ── loads/day stepper (re-models egress + ops, no re-crawl) ── */
  function wireLoads() {
    var el = $('devLoads'); if (!el) return;
    var min = +el.getAttribute('data-min'), max = +el.getAttribute('data-max'), step = +el.getAttribute('data-step');
    el.addEventListener('click', function (e) {
      var up = e.target.closest('.ss-up'), dn = e.target.closest('.ss-dn');
      if (!up && !dn) return;
      loads = Math.max(min, Math.min(max, loads + (up ? step : -step)));
      el.querySelector('.ss-val').textContent = loads;
      if (navigator.vibrate) { try { navigator.vibrate(6); } catch (e2) {} }
      if (DATA) renderEstimates();
    });
  }

  /* ══ Home & Together (live homeState, worker-authoritative) ══ */
  function ago(ms) {
    if (!ms) return 'never';
    var s = (Date.now() - ms) / 1000;
    if (s < 90) return Math.round(s) + 's ago';
    var m = s / 60; if (m < 90) return Math.round(m) + 'm ago';
    var h = m / 60; if (h < 48) return h.toFixed(1) + 'h ago';
    return (h / 24).toFixed(1) + 'd ago';
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }
  // mirror the app's client render: atHome is only trusted within the STALE window
  function shownHome(d) { return !!(d && d.atHome && d.since && (Date.now() - d.since) < STALE_H * 3600 * 1000); }

  function readHome() {
    if (!db) return;
    var host = $('devHome'); if (host) host.textContent = 'reading…';
    Promise.all([
      db.collection('homeState').doc('riti').get(),
      db.collection('homeState').doc('parv').get(),
      db.collection('homeState').doc('together').get()
    ]).then(function (r) {
      HOME.riti = r[0].exists ? r[0].data() : null;
      HOME.parv = r[1].exists ? r[1].data() : null;
      HOME.tog = r[2].exists ? r[2].data() : null;
      renderHome();
    }).catch(function () { if (host) host.textContent = 'could not read home state'; });
  }

  function renderHome() {
    var host = $('devHome'); if (!host) return;
    var tog = HOME.tog || {};
    var now = Date.now();
    var togOn = !!(tog.together && tog.since && (now - tog.since) < STALE_H * 3600 * 1000);
    var rows = '';

    if (togOn) {
      // is the extended (>72h) same-place window the only thing holding this on?
      var pAge = tog.partnerAt ? (now - tog.partnerAt) : 0;
      var extended = tog.via === 'same-place' && pAge > 72 * 3600 * 1000;
      rows += '<div class="dev-home-r ' + (extended ? 'warn' : 'ok') + '">' +
        '<b>💞 Together right now</b>' +
        '<span>since ' + esc(ago(tog.since)) + (tog.homeLabel ? ' · ' + esc(tog.homeLabel) : '') + '</span>' +
        '<span>via ' + esc(tog.via || '?') + (tog.partnerAt ? ' · partner arrived ' + esc(ago(tog.partnerAt)) : '') + '</span>' +
        (extended ? '<span class="dev-flag">⚠ held on only by the 7-day window · review</span>' : '') +
        '</div>';
    } else {
      rows += '<div class="dev-home-r"><b>↔️ Apart</b><span>' +
        (tog.since ? 'since ' + esc(ago(tog.since)) : 'no together record') +
        (tog.via === 'manual-revert' ? ' · manually reverted' : '') + '</span></div>';
    }
    ['riti', 'parv'].forEach(function (p) {
      var d = HOME[p], name = p === 'riti' ? 'Riti' : 'Parv';
      var home = shownHome(d);
      var backend = d && d.atHome;
      var note = (backend && !home) ? ' <span class="dev-flag">(backend home, but ' + STALE_H + 'h-stale)</span>' : '';
      rows += '<div class="dev-home-r"><b>' + (home ? '🏡' : '🚪') + ' ' + name + (home ? ' home' : ' away') + '</b>' +
        '<span>' + (d && d.since ? 'since ' + esc(ago(d.since)) : 'no record') + note + '</span></div>';
    });
    host.innerHTML = rows;

    // buttons reflect current state
    var btns = $('devHomeBtns'); if (btns) btns.hidden = false;
    var bRiti = $('devRiti'), bParv = $('devParv'), bApart = $('devApart');
    // re-enable the per-person buttons every render (override() disables all three
    // while a write is in flight; only bApart is state-gated, so these two must be
    // explicitly restored or they'd stay dead after the first override).
    if (bRiti) { bRiti.textContent = shownHome(HOME.riti) ? '🚪 Set Riti away' : '🏡 Set Riti home'; bRiti.disabled = false; }
    if (bParv) { bParv.textContent = shownHome(HOME.parv) ? '🚪 Set Parv away' : '🏡 Set Parv home'; bParv.disabled = false; }
    if (bApart) bApart.disabled = !togOn;
  }

  function override(payload, label) {
    var user = firebase.auth().currentUser;
    if (!user) { status('sign-in needed'); return; }
    ['devApart', 'devRiti', 'devParv'].forEach(function (id) { var b = $(id); if (b) b.disabled = true; });
    status(label + '…');
    user.getIdToken().then(function (idt) {
      return fetch(WORKER + '/home/override', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + idt },
        body: JSON.stringify(payload)
      });
    }).then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        status(res.ok ? label + ' ✓' : ('failed: ' + (res.j && res.j.error || '?')));
        setTimeout(readHome, 400);   // let the write land, then re-read
      })
      .catch(function () { status('network error'); readHome(); });
  }

  /* ══ Worker crons: heartbeat age per cron (workerHealth/<cron>, worker-written) ══
     `every` is the cron's cadence in hours; a marker older than 1.5x that is flagged.
     Needs the read-only /workerHealth rule published, else it says so. */
  var CRONS = [
    { id: 'celebration', label: '🎂 Midnight wish' },
    { id: 'cycle',       label: '🌙 9am cycle nudge' },
    { id: 'capsule',     label: '⏳ 9am capsule nudge' },
    { id: 'flight',      label: '✈️ Flight poll (hourly beat)' }
  ];
  /* the same thresholds the Settings dot uses, so the card and the dot can never
     disagree. The flight beat is written only on the hour, so it is legitimately
     up to an hour old at any moment, and free-plan crons run late. */
  function cronMaxH(id) { var m = window.parvritiCronMax || { celebration: 36, cycle: 36, capsule: 36, flight: 3 }; return m[id] || 36; }
  function readHealth() {
    if (!db) return;
    var host = $('devHealth'); if (host) host.textContent = 'reading…';
    Promise.all(CRONS.map(function (c) { return db.collection('workerHealth').doc(c.id).get(); })).then(function (snaps) {
      var now = Date.now(), rows = '';
      CRONS.forEach(function (c, i) {
        var d = snaps[i].exists ? snaps[i].data() : null;
        var at = d && d.at ? +d.at : 0;
        var late = at ? (now - at) > cronMaxH(c.id) * 3600 * 1000 : true;
        rows += '<div class="dev-home-r ' + (late ? 'warn' : 'ok') + '"><b>' + c.label + '</b><span>' +
          (at ? 'last ran ' + esc(ago(at)) : 'never ran') +
          (late ? ' <span class="dev-flag">' + (at ? '⚠ overdue' : '⚠ no heartbeat yet') + '</span>' : ' ✓') +
          (d && d.note ? ' · ' + esc(d.note) : '') +
          '</span></div>';
      });
      if (host) host.innerHTML = rows;
    }).catch(function (e) {
      var denied = e && e.code === 'permission-denied';
      if (host) host.textContent = denied ? 'publish the workerHealth read rule (firestore.rules) to see this' : 'could not read worker health';
    });
  }

  /* ══ Faults (both phones) ══════════════════════════════════════════════
     What common.js's recorder caught on either phone: faults/parv and faults/riti
     (two reads, on open and on Refresh), plus anything on THIS device that has not
     been delivered yet. Mute and "mark all seen" live on faults/parv, so every one of
     Parv's devices agrees about them. Nothing here ever reaches Riti. */
  var FAULTS = null, FAULT_KEEP = 30 * 86400000;
  function readFaults() {
    if (!db) return;
    var prefs = window.parvritiFaultPrefs;
    Promise.all([db.collection('faults').doc('parv').get(), db.collection('faults').doc('riti').get()]).then(function (s) {
      FAULTS = { parv: s[0].exists ? (s[0].data() || {}) : {}, riti: s[1].exists ? (s[1].data() || {}) : {}, err: '' };
      try { if (prefs) prefs.save(FAULTS.parv); } catch (e) {}
      renderFaults();
      /* the dot re-checks at most every 30 minutes, so on first open the Checks card could say
         "not lit" right above a fault this card calls new. Sync it once, as the deep check does. */
      if (!readFaults._synced) {
        readFaults._synced = true;
        if (window.parvritiRefreshDevAlert) window.parvritiRefreshDevAlert();
        setTimeout(renderChecks, 700);
      }
    }).catch(function (e) {
      // judge this device's own faults by the last known mute list + seen time, exactly as the dot does
      var known = {};
      try { known = prefs ? prefs.read() : {}; } catch (x) {}
      FAULTS = { parv: { muted: known.muted || {}, seenAt: known.seenAt || 0 }, riti: {}, err: (e && e.code === 'permission-denied') ? 'denied' : 'offline' };
      renderFaults();
    });
  }
  function isFresh(e, seen) { return Math.max(+e.last || 0, +e.r || 0) > seen; }   // happened OR arrived after "seen"
  function faultList() {
    var now = Date.now(), list = [], mineId = '';
    var api = window.parvritiFaults;
    try { mineId = api && api.device ? api.device().id : ''; } catch (e) {}
    var byKey = {};
    [['riti', 'Riti'], ['parv', 'Parv']].forEach(function (p) {
      var f = (FAULTS[p[0]] && FAULTS[p[0]].f) || {};
      for (var k in f) {
        var e = f[k];
        if (e && e.s && now - (+e.last || 0) < FAULT_KEEP) { byKey[k] = { e: e, who: p[1] + (e.d ? ' · ' + e.d : ''), key: k }; list.push(byKey[k]); }
      }
    });
    // this device's outbox: new ones are added; one fresher than its delivered copy REPLACES that row
    var local = [];
    try { local = api && api.local ? api.local() : []; } catch (e) {}
    local.forEach(function (e) {
      if (!e || !e.s || now - (+e.last || 0) >= FAULT_KEEP) return;
      var row = byKey[e.s + '_' + mineId];
      if (row) {
        if ((+row.e.last || 0) >= (+e.last || 0)) return;   // the delivered copy is already as fresh
        row.e = e; row.who = 'this device · newest not sent yet'; return;
      }
      list.push({ e: e, who: 'this device · not sent yet', key: 'local_' + e.s });
    });
    list.sort(function (a, b) { return (+b.e.last || 0) - (+a.e.last || 0); });
    return list;
  }
  function renderFaults() {
    var host = $('devFaults'); if (!host || !FAULTS) return;
    var muted = (FAULTS.parv && FAULTS.parv.muted) || {}, seen = +(FAULTS.parv && FAULTS.parv.seenAt) || 0;
    var list = faultList(), fresh = 0, rows = '', counted = {};
    // count distinct faults exactly the way the dot does, so the card and the dot never disagree
    list.forEach(function (x) { var e = x.e; if (!e.q && !muted[e.s] && isFresh(e, seen) && !counted[e.s]) { counted[e.s] = 1; fresh++; } });
    if (FAULTS.err === 'denied') rows += chkRow('fault inbox', 'warn', 'publish the faults rule (firestore.rules) so Riti’s phone can report here. Only this device is shown until then.');
    else if (FAULTS.err) rows += chkRow('fault inbox', 'unknown', 'could not be read, showing this device only. Try again when online.');
    if (!list.length) rows += chkRow('faults', 'ok', 'nothing has broken on either phone in the last 30 days');
    else rows += chkRow('faults', fresh ? 'warn' : 'ok', fresh ? (fresh + ' new since you last looked') : 'nothing new since you last looked');
    list.slice(0, 15).forEach(function (x) {
      var e = x.e, isMuted = !!muted[e.s], isNew = !e.q && !isMuted && isFresh(e, seen);
      rows += '<div class="dev-home-r' + (isNew ? ' warn' : '') + '">' +
        '<b>' + (isNew ? '⚠ ' : '') + esc(x.who) + '</b>' +
        '<span>' + esc(e.k) + (e.f ? ' · ' + esc(e.f) + (e.l ? ':' + esc(e.l) : '') : '') + (e.p ? ' · on ' + esc(e.p) : '') + (e.v ? ' · v' + esc(e.v) : '') + '</span>' +
        (e.m ? '<span>' + esc(e.m) + '</span>' : '') +
        '<span>' + esc(e.n || 1) + 'x · last ' + esc(ago(+e.last)) +
          (e.q ? ' · never lights the dot' : '') + (isMuted ? ' · muted' : '') + '</span>' +
        (e.q ? '' : '<button type="button" class="dev-fault-mute" data-sig="' + esc(e.s) + '" data-act="' + (isMuted ? 'unmute' : 'mute') + '">' + (isMuted ? 'Unmute' : 'Mute') + '</button>') +
        '</div>';
    });
    if (list.length > 15) rows += chkRow('older', 'unknown', (list.length - 15) + ' more, older than these');
    host.innerHTML = rows;
    var sb = $('devFaultSeen'); if (sb) sb.disabled = !fresh;
  }
  /* feedback right under the Faults card: the page's status line is thousands of pixels up */
  function faultMsg(t) {
    status(t);
    var m = $('devFaultMsg'); if (m) m.textContent = t || '';
  }
  function afterFaultWrite(msg) {
    faultMsg(msg);
    try { sessionStorage.removeItem('parvritiFaultLast'); } catch (e) {}   // the dot must re-read, not reuse what it knew
    readFaults();
    if (window.parvritiRefreshDevAlert) window.parvritiRefreshDevAlert();
    setTimeout(renderChecks, 700);
  }
  function faultWriteFailed(e) {
    faultMsg(e && e.code === 'permission-denied' ? 'publish the faults rule first (firestore.rules)' : 'could not save, try again');
    renderFaults();   // put the buttons back the way they were
  }
  function muteFault(sig, mute) {
    if (!db || !sig) return;
    var m = {}; m[sig] = mute ? true : firebase.firestore.FieldValue.delete();
    faultMsg(mute ? 'muting…' : 'unmuting…');
    db.collection('faults').doc('parv').set({ muted: m }, { merge: true })
      .then(function () { afterFaultWrite(mute ? 'muted: it will never light the dot again' : 'unmuted'); }, faultWriteFailed);
  }
  function markFaultsSeen() {
    if (!db) return;
    var sb = $('devFaultSeen'); if (sb) sb.disabled = true;   // no second write while this one is in flight
    faultMsg('marking seen…');
    db.collection('faults').doc('parv').set({ seenAt: Date.now() }, { merge: true })
      .then(function () { afterFaultWrite('all faults marked seen'); }, faultWriteFailed);
  }
  /* ── the car relay (Telegram -> CarPlay), admin only ─────────────────
     CarPlay shows a notification's SENDER but never its text, and a web app can
     never be a CarPlay app, so our own pushes are unreadable while driving. With
     this on the worker sends Parv's "got home safe" / "thinking of you" as a
     Telegram bot NAMED that sentence, which the car does show, and SKIPS the push,
     so there is never a double. Off restores the push path untouched.
     settings/app is already write-gated to Parv by the published rules, so this
     needs no new rule; workerHealth/telegram is the worker's own receipt. */
  var tgCfg = null, tgBeat = null;
  function tgMsg(t) { var e = $('devTgMsg'); if (e) e.textContent = t || ''; status(t || ''); }
  function readTg() {
    if (!db) return;
    var host = $('devTg'); if (host) host.textContent = 'reading\u2026';
    Promise.all([
      db.collection('settings').doc('app').get(),
      db.collection('workerHealth').doc('telegram').get()
    ]).then(function (s) {
      tgCfg = s[0].exists ? (s[0].data() || {}) : {};
      tgBeat = s[1].exists ? (s[1].data() || {}) : null;
      renderTg();
    }).catch(function (e) {
      tgCfg = null; tgBeat = null;
      if (host) host.textContent = (e && e.code === 'permission-denied') ? 'only Parv can read this' : 'could not read it, try Refresh';
      var b = $('devTgToggle'); if (b) { b.disabled = true; b.textContent = 'Turn on'; }
    });
  }
  function renderTg() {
    var host = $('devTg'); if (!host) return;
    var on = !!(tgCfg && tgCfg.tgEnabled === true);
    var at = tgCfg && +tgCfg.tgDrivingAt || 0;
    var inCar = on && tgCfg.tgDriving === true && at > 0 && (Date.now() - at) <= 6 * 3600000;
    var rows = '<div class="dev-home-r ' + (on ? 'ok' : '') + '"><b>' + (on ? 'on' : 'off') + '</b><span>' +
      (on ? 'the bot rides along in the car' : 'pushes only') + '</span></div>';
    if (on) {
      /* A dead CarPlay automation cannot be detected directly: it simply stops calling.
         Its silence is the only signal, so a signal that has not moved in two weeks is
         flagged the same way a silent Arrive Shortcut is. Same threshold, same wording. */
      var STALE = 14 * 86400000;
      var stale = at > 0 && !inCar && (Date.now() - at) > STALE;
      var carTxt, carState;
      if (inCar) { carTxt = 'in the car \u00b7 ' + esc(ago(at)); carState = 'ok'; }
      else if (at > 0) {
        carTxt = 'not in the car \u00b7 ' + esc(ago(at)) +
          (stale ? ' <span class="dev-flag">\u26a0 nothing in over 2 weeks: the automation may be switched off</span>' : '');
        carState = stale ? 'warn' : '';
      } else { carTxt = 'no car signal yet, set up the two Shortcuts'; carState = 'warn'; }
      rows += '<div class="dev-home-r ' + carState + '"><b>car</b><span>' + carTxt + '</span></div>';
    }
    if (tgBeat && tgBeat.at) {
      var failed = String(tgBeat.note || '').indexOf('FAILED') > -1;
      rows += '<div class="dev-home-r ' + (failed ? 'warn' : 'ok') + '"><b>last</b><span>' + esc(ago(+tgBeat.at)) +
        (tgBeat.note ? ' \u00b7 ' + esc(tgBeat.note) : '') + '</span></div>';
    }
    host.innerHTML = rows;
    var b = $('devTgToggle');
    if (b) { b.disabled = false; b.textContent = on ? 'Turn off' : 'Turn on'; }
  }
  function toggleTg() {
    if (!db || !tgCfg) return;
    var want = !(tgCfg.tgEnabled === true);
    var b = $('devTgToggle'); if (b) b.disabled = true;   // no second write while this one is in flight
    tgMsg(want ? 'turning on\u2026' : 'turning off\u2026');
    db.collection('settings').doc('app').set({ tgEnabled: want }, { merge: true })
      .then(function () {
        tgCfg.tgEnabled = want; renderTg();
        tgMsg(want ? 'on: the bot rides along while the car is connected' : 'off: pushes only');
      }, function () {
        tgMsg("couldn't save that, try again");
        var bb = $('devTgToggle'); if (bb) bb.disabled = false;
      });
  }

  function wireFaults() {
    var host = $('devFaults');
    if (host) host.addEventListener('click', function (ev) {
      var b = ev.target && ev.target.closest ? ev.target.closest('.dev-fault-mute') : null;
      if (!b) return;
      b.disabled = true;
      muteFault(b.getAttribute('data-sig'), b.getAttribute('data-act') === 'mute');
    });
    var sb = $('devFaultSeen'); if (sb) sb.addEventListener('click', markFaultsSeen);
  }

  function wireHome() {
    var a = $('devApart'); if (a) a.addEventListener('click', function () { override({ action: 'apart' }, 'Marking apart'); });
    var r = $('devRiti'); if (r) r.addEventListener('click', function () { override({ action: 'home', person: 'riti', atHome: !shownHome(HOME.riti) }, 'Updating Riti'); });
    var p = $('devParv'); if (p) p.addEventListener('click', function () { override({ action: 'home', person: 'parv', atHome: !shownHome(HOME.parv) }, 'Updating Parv'); });
  }

  /* ── boot (admin only, gated exactly like settings.js) ── */
  function boot() {
    if (boot._on) return; boot._on = true;
    var u = window.__parvritiUser;
    if (!u || u.person !== 'parv') { location.replace('index.html'); return; }
    try { db = firebase.firestore(); } catch (e) { status('Firestore did not load.'); return; }
    wireLoads();
    wireHome();
    wireFaults();
    var rb = $('devRefresh'); if (rb) rb.addEventListener('click', function () { crawl(); readHome(); readHealth(); readFaults(); readTg(); if (window.parvritiRefreshDevAlert) window.parvritiRefreshDevAlert(); });
    var pb = $('devProbe'); if (pb) pb.addEventListener('click', runProbe);
    var ab = $('devAccept'); if (ab) ab.addEventListener('click', acceptTokenState);
    var tb = $('devTgToggle'); if (tb) tb.addEventListener('click', toggleTg);
    loadVersionRow(function () { if (DATA) renderChecks(); });
    crawl();
    readHome();
    readHealth();
    readFaults();
    readTg();
  }
  /* back arrow → native back, so it returns to the Settings entry this was
     opened from instead of PUSHING a new one. A plain href here pushed a fresh
     settings entry, and settings' own back is history.back(), so the two
     ping-ponged dev↔settings forever. Falls back to settings.html. */
  (function () {
    var back = document.querySelector('.set-back');
    if (!back) return;
    back.addEventListener('click', function (e) {
      e.preventDefault();
      if (history.length > 1) history.back();
      else location.href = 'settings.html';
    });
  })();

  if (window.__parvritiAuthed) boot();
  else window.addEventListener('parvriti-authed', boot);
})();
