/* =====================================================================
   push-worker - a tiny Cloudflare Worker that sends a push notification
   to the OTHER person's devices.

   It is the one piece that has to live on a server, because a phone can
   only receive a push, never send one directly (Google shut the client
   path down in 2024). Nothing here is secret in the code itself; the
   secrets are set as Worker variables (see push-worker/README.md).

   Flow when the site calls POST <worker-url>:
     1. Verify the caller is one of the three allowed accounts (their
        Firebase ID token, checked with Google).
     2. Mint a short-lived Google access token from the service account.
     3. Look up the recipient's device tokens in Firestore.
     4. Send each one an FCM push; prune any that have died.

   Secrets / vars to set (dashboard → Settings → Variables, or wrangler):
     SERVICE_ACCOUNT  (secret) = the whole Firebase service-account JSON
     FIREBASE_API_KEY (var)    = the public web API key (used to verify callers)
     TELEGRAM_BOT_HOME  (secret) = bot token whose NAME is "Riti got home safe"
     TELEGRAM_BOT_HEART (secret) = bot token whose NAME is "Riti is thinking of you"
     TELEGRAM_CHAT_PARV (secret) = Parv's Telegram chat id (the relay's only recipient)
   ===================================================================== */

const PROJECT_ID = 'parvriti';
const ALLOWED = ['parvbajaj2000@gmail.com', 'aritika2000@gmail.com', 'parvbajaj2480@gmail.com'];
/* The two sentences, written once. Each is the title of a push AND the required
   NAME of the bot that carries it to the car, because the name is the only field
   CarPlay renders. /dev/health asserts Telegram's reported names against these, so
   the check cannot drift from what we actually send. Keep the emoji: it is part of
   the name in BotFather. */
function heartTitle(sender) { return (sender === 'parv' ? 'Parv' : 'Riti') + ' is thinking of you \u{1F497}'; }
function homeTitle(sender)  { return (sender === 'riti' ? 'Riti' : 'Parv') + ' got home safe \u{1F3E1}'; }
/* the bots exist to tell PARV about RITI, so their names are always Riti's phrasing */
const BOT_NAMES = { heart: heartTitle('riti'), home: homeTitle('riti') };

const ADMINS = ['parvbajaj2000@gmail.com', 'parvbajaj2480@gmail.com'];   // Parv's accounts: the only callers of the dev-panel /home/override
const SITE = 'https://parvriti.github.io';
const CORS = {
  'Access-Control-Allow-Origin': SITE,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization'
};

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const path = new URL(request.url).pathname;
    // "Arrive home" iPhone automations hit this; auth is a per-person secret,
    // NOT a Firebase token, because a Shortcut cannot mint one.
    if (path === '/automation/home') return handleHomeArrival(request, env);
    // A Home Screen / Lock Screen / Watch Shortcut sends the "thinking of you" heart
    // here; auth is the same per-person secret (a Shortcut cannot mint a Firebase token).
    if (path === '/automation/heartbeat') return handleHeartbeat(request, env);
    // flight tracker: the site resolves a flight (Firebase-token authed); the Worker looks
    // it up via AeroDataBox and stores it. Feature is off-by-default per person in Settings.
    if (path === '/flight/add') return handleFlightAdd(request, env);
    // clear the live Home tracker (flightActive/now is worker-only, so the site asks us);
    // the kept log record in /flights is left untouched.
    if (path === '/flight/clear') return handleFlightClear(request, env);
    // dev-panel manual override of the home/together state (Firebase-token authed, admin only):
    // revert a mislabeled-geofence "Together", or set a person's home/away line by hand.
    if (path === '/home/override') return handleHomeOverride(request, env);
    // admin-only health report for the Developer panel: the two facts the app
    // itself can never see, because their collections are worker-only.
    if (path === '/dev/health') return handleDevHealth(request, env);
    // read-only status for a future Home Screen widget. Its own secret, because a
    // widget's token sits in a widget's source on a phone: see handleWidgetStatus.
    if (path === '/widget/status') return handleWidgetStatus(request, env);
    // CarPlay / Bluetooth connect + disconnect Shortcuts report the car here, so the
    // relay only takes over while Parv is actually in the car.
    if (path === '/automation/driving') return handleDriving(request, env);
    // everything else is the site's own "send a push to the other person" call.
    return handlePush(request, env);
  },

  /* Three Cron Triggers (wrangler.toml):
       "30 18 * * *"  = 00:00 IST -> birthday / anniversary wish to BOTH phones.
       "30 3 * * *"   = 09:00 IST -> cycle heads-up (upcoming period + phase changes),
                                     per person, gated on their own Periods visibility,
                                     plus the time-capsule "unlocked today" nudge.
       "*\/15 * * * *" = flight poll, AND a birthday catch-up: if the midnight tick was
                        skipped or its token mint failed, the wish still goes out the
                        same day (only when the sent-marker is confirmed missing).
     Every cron writes a workerHealth/<cron> heartbeat so the dev panel can show
     "last ran Xh ago"; a stale one is how a dead cron becomes visible BEFORE a
     missed birthday. */
  async scheduled(event, env, ctx) {
    if (event.cron === '*/15 * * * *') {
      ctx.waitUntil(runFlightPoll(event, env));
      // skip the one tick that coincides with the midnight run itself (18:30 UTC), or the
      // two would race on a missing marker and both send. First catch-up is 00:15 IST.
      const d = new Date(event.scheduledTime || Date.now());
      if (!(d.getUTCHours() === 18 && d.getUTCMinutes() === 30)) ctx.waitUntil(runCelebration(event, env, true));
      return;
    }
    if (event.cron === '30 3 * * *') { ctx.waitUntil(runCycleNudges(event, env)); ctx.waitUntil(runCapsuleNudges(event, env)); }
    else ctx.waitUntil(runCelebration(event, env, false));
  }
};

/* ══════════════ the site's push (caller proven by their Firebase ID token) ══════════════ */
async function handlePush(request, env) {
  if (request.method !== 'POST') return json({ error: 'POST only' }, 405);

  let body;
  try { body = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
  const to = body && body.to;
  const title = body && body.title;
  const text = (body && body.body) || '';
  let link = (body && body.url) || (SITE + '/open-when.html');
  // a notification tap must only ever open our own origin. Accept exactly SITE or SITE + '/...'
  // (the trailing-slash check blocks a look-alike like https://parvriti.github.io.evil.com).
  if (typeof link !== 'string' || (link !== SITE && link.indexOf(SITE + '/') !== 0)) link = SITE + '/open-when.html';
  if (!to || !title) return json({ error: 'missing to/title' }, 400);

  // 1) the caller must be one of us
  const idToken = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!idToken) return json({ error: 'no token' }, 401);
  const v = await verifyCaller(idToken, env.FIREBASE_API_KEY);
  if (!v.email) return json({ error: 'verify', detail: v.detail }, 403);
  if (ALLOWED.indexOf(v.email.toLowerCase()) === -1) return json({ error: 'notallowed', email: v.email }, 403);

  // 2) service-account access token
  let sa;
  try { sa = JSON.parse(env.SERVICE_ACCOUNT); } catch (e) { return json({ error: 'no service account' }, 500); }
  const accessToken = await getAccessToken(sa);
  if (!accessToken) return json({ error: 'auth failed' }, 500);

  // 2b) respect the recipient's per-type toggle + the master mute (Settings matrix)
  const type = body && body.type;
  const gate = await getNotif(accessToken);
  if (gate.muteAll) { console.log('push: muted-all'); return json({ ok: true, muted: 'all' }); }
  if (type && gate.n['n_' + type + '_' + to] === false) { console.log('push: ' + type + '->' + to + ' opted out'); return json({ ok: true, muted: type }); }

  // 2c) the in-app heart button lands HERE, not on /automation/heartbeat, so the car copy
  // has to start here too. Only a heart, and only from Riti's verified account: the bot is
  // named "Riti is thinking of you", so nobody else may trigger it. tgRelay itself checks
  // the recipient, the Settings switch and the car. It runs beside the push rather than
  // before it, so a slow Telegram cannot hold the push back, and it never rejects.
  const relay = (type === 'heart' && personFromEmail(v.email.toLowerCase()) === 'riti')
    ? tgRelay('heart', to, env, accessToken, gate) : false;

  // 3) recipient device tokens (none is fine: the car copy may still be on its way)
  const devices = await getTokens(to, accessToken);

  // 4) send; prune ONLY tokens FCM says are dead (never on a transient error)
  let sent = 0;
  for (const d of devices) {
    const res = await sendPush(accessToken, d.token, title, text, link);
    if (res.ok) sent++;
    else if (res.dead) await deleteDoc(d.name, accessToken);
  }
  const car = await relay;
  return json({ ok: true, sent, car });
}

/* ══════════════ "thinking of you" heartbeat (POST /automation/heartbeat) ══════════════
   The in-app love button needs a signed-in page; a Home Screen / Lock Screen / Watch
   Shortcut cannot mint a Firebase token, so this takes the SAME per-person secret the
   home Shortcut uses. Identity is the matched secret, never a body field, so the sender
   cannot be spoofed. It sends the identical heart the in-app button sends -
   "<sender> is thinking of you 💗" to the PARTNER - and honours muteAll + the recipient's
   n_heart toggle, exactly like the in-app path (handlePush type 'heart').
   Set HEARTBEAT_SECRET_RITI / _PARV to use dedicated secrets; otherwise it falls back to
   HOME_SECRET_RITI / _PARV, so no new secret is needed to turn this on. */
async function handleHeartbeat(request, env) {
  if (request.method !== 'POST') return json({ error: 'POST only' }, 405);
  const secret = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!secret) { console.log('heart: missing key'); return json({ error: 'unauthorized' }, 401); }
  let sender = null;
  if (timingSafeEqual(secret, env.HEARTBEAT_SECRET_RITI || env.HOME_SECRET_RITI || '')) sender = 'riti';
  else if (timingSafeEqual(secret, env.HEARTBEAT_SECRET_PARV || env.HOME_SECRET_PARV || '')) sender = 'parv';
  if (!sender) { console.log('heart: bad key'); return json({ error: 'unauthorized' }, 401); }

  const recipient = sender === 'riti' ? 'parv' : 'riti';
  let sa;
  try { sa = JSON.parse(env.SERVICE_ACCOUNT); } catch (e) { console.log('heart: no service account'); return json({ error: 'server' }, 500); }
  const accessToken = await getAccessToken(sa);
  if (!accessToken) { console.log('heart: no access token'); return json({ error: 'server' }, 500); }

  const gate = await getNotif(accessToken);
  if (gate.muteAll) { console.log('heart: muted-all'); return json({ ok: true, muted: 'all' }); }
  if (gate.n['n_heart_' + recipient] === false) { console.log('heart: ' + recipient + ' opted out'); return json({ ok: true, muted: 'heart' }); }

  const title = heartTitle(sender);
  const link = SITE + '/index.html?moment=heart&who=' + sender;
  // the car gets a readable copy ALONGSIDE the push, never instead of it
  const relayed = await tgRelay('heart', recipient, env, accessToken, gate);
  const devices = await getTokens(recipient, accessToken);
  let sent = 0;
  for (const d of devices) {
    const res = await sendPush(accessToken, d.token, title, '', link);
    if (res.ok) sent++;
    else if (res.dead) await deleteDoc(d.name, accessToken);
  }
  console.log('heart: ' + sender + ' -> ' + recipient + ' sent ' + sent + '/' + devices.length + (relayed ? ' + car' : ''));
  return json({ ok: true, sent, car: relayed });
}

/* ══════════════ "got home safe" (POST /automation/home) ══════════════
   An iPhone "Arrive" automation calls this when Riti or Parv reaches one of
   their homes. WHO arrived is decided ONLY by which secret matched, so a
   client cannot spoof identity with a body field. The Shortcut also sends a
   coarse { "home": "parv-gurugram" | "parv-rohtak" | "riti-noida" | "riti-gurugram" }
   label (unique per place, so the two Gurugram homes never collide) - never
   coordinates - used only to answer "are we together?" (same place, both
   present) and never put in the notification.

   Default rule is "apart, one per day":
     • this arrival puts you TOGETHER (partner's last arrival is the SAME place,
       recent, and after their last leave) -> stay silent, you're in the same
       room. A stale partner arrival is treated as unknown and DOES ping - a
       redundant ping beats a missed one;
     • otherwise -> notify, but at most the FIRST arrival per IST day, so a
       daytime travel arrival still pings while errand in/out doesn't spam.
   The rule ('always'|'apart'|'evening'|'off'), the one-per-day flag, an evening
   cutoff hour, the "together" freshness window, and per-home mutes are all read
   live from settings/app, so the
   admin Settings page can retune this with no redeploy. Repeated geofence fires
   within DEDUP_MS are swallowed as bounces. Nothing is stored beyond the coarse
   current-home label used for the together-check. */
const DEDUP_MS = 10 * 60 * 1000;   // 10 minutes
/* Unique per-place labels, so his Gurugram and her Gurugram never collide (both
   sending bare "gurugram" used to read as "together" when they were actually
   apart). Each phone's Arrive automation sends the label for the place it fires
   at. The shared spots - parv-gurugram, riti-noida, and parv-rohtak (Riti visits
   after the wedding) - have an automation on BOTH phones, which is the ONLY way
   the worker can ever know you're together there. A place unknown to the sender
   is dropped. */
const HOMES = {
  parv: ['parv-gurugram', 'parv-rohtak', 'riti-noida'],
  riti: ['riti-noida', 'riti-gurugram', 'parv-gurugram', 'parv-rohtak']
};

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || a.length === 0) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

/* everything in Asia/Kolkata (UTC+5:30); Workers run in UTC. */
function istShift(ms) { return new Date(ms + 5.5 * 3600 * 1000); }
function istDay(ms) { const d = istShift(ms); return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()); }
function istHour(ms) { return istShift(ms).getUTCHours(); }
function fval(v) {
  if (!v) return undefined;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return parseInt(v.integerValue, 10);
  if ('stringValue' in v) return v.stringValue;
  if ('doubleValue' in v) return v.doubleValue;
  return undefined;
}

/* live home-safe config from settings/app (flat fields), with safe defaults so
   the feature works fully before the Settings page ever writes the doc. */
async function getHomeCfg(accessToken) {
  const d = {
    enabled: true, rule: 'apart', onePerDay: true, afterHour: 18,
    homes: { 'riti-noida': true, 'riti-gurugram': true, 'parv-rohtak': true, 'parv-gurugram': true },
    muteAll: false, nHome: { riti: true, parv: true }, tgEnabled: false, tgDriving: false, tgDrivingAt: 0
  };
  try {
    const r = await fetch(DOCS + '/settings/app', { headers: { Authorization: 'Bearer ' + accessToken } });
    if (!r.ok) return d;
    const f = (await r.json()).fields || {};
    if ('hsEnabled' in f) d.enabled = fval(f.hsEnabled) !== false;
    if ('hsRule' in f) d.rule = fval(f.hsRule) || d.rule;
    if ('hsOnePerDay' in f) d.onePerDay = fval(f.hsOnePerDay) !== false;
    if ('hsAfterHour' in f) { const v = fval(f.hsAfterHour); if (typeof v === 'number' && v >= 0 && v <= 23) d.afterHour = v; }
    const map = { hsHomeRitiNoida: 'riti-noida', hsHomeRitiGurugram: 'riti-gurugram', hsHomeParvRohtak: 'parv-rohtak', hsHomeParvGurugram: 'parv-gurugram' };
    for (const k in map) if (k in f) d.homes[map[k]] = fval(f[k]) !== false;
    d.muteAll = fval(f.muteAll) === true;
    if ('n_home_riti' in f) d.nHome.riti = fval(f.n_home_riti) !== false;
    if ('n_home_parv' in f) d.nHome.parv = fval(f.n_home_parv) !== false;
    /* Car relay. The switch moved into Settings as n_car_parv, matching the n_<thing>_<person>
       shape of every other notification cell. Fall back to the old tgEnabled ONLY while the new
       field does not exist yet, so the live value keeps working the moment this deploys and
       before the cell has ever been tapped. Presence, not truthiness: once the cell is written,
       turning it OFF must win over a stale tgEnabled:true. */
    d.tgEnabled = (f.n_car_parv !== undefined) ? fval(f.n_car_parv) === true : fval(f.tgEnabled) === true;
    d.tgDriving = fval(f.tgDriving) === true;
    d.tgDrivingAt = f.tgDrivingAt ? Number(f.tgDrivingAt.integerValue) : 0;
  } catch (e) {}
  return d;
}

/* the site's per-type notification gate (Settings matrix). n_<type>_<recipient>
   booleans + a master muteAll. Absent key = allowed (on by default). */
async function getNotif(accessToken) {
  const d = { muteAll: false, n: {}, tgEnabled: false, tgDriving: false, tgDrivingAt: 0 };
  try {
    const r = await fetch(DOCS + '/settings/app', { headers: { Authorization: 'Bearer ' + accessToken } });
    if (!r.ok) return d;
    const f = (await r.json()).fields || {};
    d.muteAll = fval(f.muteAll) === true;
    /* Car relay. The switch moved into Settings as n_car_parv, matching the n_<thing>_<person>
       shape of every other notification cell. Fall back to the old tgEnabled ONLY while the new
       field does not exist yet, so the live value keeps working the moment this deploys and
       before the cell has ever been tapped. Presence, not truthiness: once the cell is written,
       turning it OFF must win over a stale tgEnabled:true. */
    d.tgEnabled = (f.n_car_parv !== undefined) ? fval(f.n_car_parv) === true : fval(f.tgEnabled) === true;
    d.tgDriving = fval(f.tgDriving) === true;
    d.tgDrivingAt = f.tgDrivingAt ? Number(f.tgDrivingAt.integerValue) : 0;
    for (const k in f) if (k.indexOf('n_') === 0) d.n[k] = fval(f[k]);
  } catch (e) {}
  return d;
}

async function handleHomeArrival(request, env) {
  if (request.method !== 'POST') return json({ error: 'POST only' }, 405);

  const secret = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!secret) { console.log('home: missing key'); return json({ error: 'unauthorized' }, 401); }

  // identity is derived from the secret alone
  let sender = null;
  if (timingSafeEqual(secret, env.HOME_SECRET_RITI || '')) sender = 'riti';
  else if (timingSafeEqual(secret, env.HOME_SECRET_PARV || '')) sender = 'parv';
  if (!sender) { console.log('home: bad key'); return json({ error: 'unauthorized' }, 401); }

  const recipient = sender === 'riti' ? 'parv' : 'riti';
  const title = homeTitle(sender);

  // coarse home label from the body + optional event ('arrive' default, or
  // 'leave' from the silent Leave automations). Read the body once.
  let home = '', event = 'arrive';
  try {
    const b = await request.json();
    if (b) {
      if (typeof b.home === 'string') home = b.home.toLowerCase().trim();
      if (typeof b.event === 'string') event = b.event.toLowerCase().trim();
    }
  } catch (e) {}
  const rawHome = home;
  if (home && HOMES[sender].indexOf(home) === -1) home = '';
  // verification log (shows in `wrangler tail`): exactly what the phone sent + whether it was accepted
  console.log('RX /automation/home: person=' + sender + ' event=' + event + ' home="' + rawHome + '"' + (home !== rawHome ? ' (DROPPED: not in ' + sender + "'s allowed homes)" : ' (accepted)'));

  let sa;
  try { sa = JSON.parse(env.SERVICE_ACCOUNT); } catch (e) { console.log('home: no service account'); return json({ error: 'server' }, 500); }
  const accessToken = await getAccessToken(sa);
  if (!accessToken) { console.log('home: no access token'); return json({ error: 'server' }, 500); }

  const now = Date.now();

  // "leave" is silent: it only flips the home/away state for the ambient line.
  if (event === 'leave') {
    await setHomeState(sender, false, now, accessToken);
    await setArrival(sender, { leftAt: now }, accessToken);
    await setTogether(false, now, accessToken);   // leaving anywhere ends "together"
    console.log('home: ' + sender + ' left ' + (home || '?'));
    return json({ ok: true, left: true });
  }

  const cfg = await getHomeCfg(accessToken);
  // the sender's OWN record: an unreadable one is treated as "no record" (we're about
  // to overwrite it with this arrival anyway); only the partner lookup below is strict.
  const state = (await getArrival(sender, accessToken)) || Object.assign({}, EMPTY_ARRIVAL);

  // swallow geofence double-fires; keep current-home fresh. A REAL leave since the
  // last arrival (leftAt > at) is never a bounce: they went out and came back, so it
  // must fall through and record a fresh arrival. (Before this guard, "arrive 10:00,
  // leave 10:04, back 10:07" was swallowed here and both phones showed "away".)
  if (state.at && (now - state.at) < DEDUP_MS && !(state.leftAt > state.at)) {
    if (home && home !== state.home) await setArrival(sender, { at: now, home: home }, accessToken);
    await setHomeState(sender, true, now, accessToken);   // a bounce still means "here" (re-asserts the line if a manual "away" slipped in)
    console.log('home: ' + sender + ' deduped bounce');
    return json({ ok: true, deduped: true });
  }
  // record the arrival (time + current home) whether or not we notify
  await setArrival(sender, home ? { at: now, home: home } : { at: now }, accessToken);
  await setHomeState(sender, true, now, accessToken);   // for the optional home/away line

  // Are we together? Two independent signals, because iOS geofences on two phones
  // routinely disagree on the LABEL for the same place (real case: both physically at
  // parv-gurugram, but Parv's phone fired 'parv-rohtak' - a mislabeled geofence):
  //   1. SAME place label, partner still there, within the client's 168h self-heal; OR
  //   2. both hit a home within ~6 min of each other -> you ARRIVED TOGETHER, whatever
  //      the labels say (a real ground-truth signal, and label-agnostic).
  // Either person actually leaving clears it at once (the 'leave' branch above), a
  // false "together" self-heals, and a couple who lives together co-locates far more
  // often than they land at separate homes 6 min apart - so this errs the right way.
  let together = false, togMeta = null, togKnown = true;
  if (home) {
    const partner = await getArrival(recipient, accessToken);
    if (partner === null) {
      // the partner's record could not be READ (transient Firestore error, not "no record").
      // Don't let an unknown overwrite a true "Together" with false: leave the flag alone.
      togKnown = false;
      console.log('home: partner record unreadable, leaving together untouched');
    } else {
      const stillThere = partner.at > (partner.leftAt || 0);                                  // partner arrived and hasn't left since
      const samePlaceFresh = partner.home === home && (now - partner.at) < 168 * 3600 * 1000; // same label, within the 7-day self-heal (they stay home for long stretches)
      const arrivedTogether = Math.abs(now - partner.at) < 6 * 60 * 1000;                      // OR within ~6 min -> arrived together, label-agnostic
      if (stillThere && (samePlaceFresh || arrivedTogether)) {
        together = true;
        // provenance for the dev panel: which signal set it + how stale the partner's
        // arrival was (a same-place match older than 72h is one ONLY the extended
        // 7-day window enables, so the panel can flag it for review).
        togMeta = { via: arrivedTogether ? 'arrived-together' : 'same-place', partnerAt: partner.at, homeLabel: home };
      }
    }
  }
  if (togKnown) await setTogether(together, now, accessToken, togMeta);   // drives the "Together right now" line for both

  // Settings matrix: master mute + this recipient's "got home safe" toggle
  if (cfg.muteAll) { console.log('home: muted-all'); return json({ ok: true, muted: 'all' }); }
  if (!cfg.nHome[recipient]) { console.log('home: ' + recipient + ' opted out'); return json({ ok: true, muted: 'recipient' }); }
  if (!cfg.enabled || cfg.rule === 'off') { console.log('home: off'); return json({ ok: true, muted: 'off' }); }
  if (home && cfg.homes[home] === false) { console.log('home: ' + home + ' muted'); return json({ ok: true, muted: 'home' }); }

  // "apart" rule: if this arrival puts you together, stay silent - no point
  // announcing "got home safe" to someone already in the same room.
  if (cfg.rule === 'apart' && together) {
    console.log('home: together at ' + home + ', silent');
    return json({ ok: true, muted: 'together' });
  }
  // "evening" - only after the cutoff hour
  if (cfg.rule === 'evening' && istHour(now) < cfg.afterHour) { console.log('home: before ' + cfg.afterHour + ':00 IST'); return json({ ok: true, muted: 'early' }); }
  // at most one ping per IST day
  if (cfg.onePerDay && state.sentDay === istDay(now)) { console.log('home: already sent today'); return json({ ok: true, muted: 'already-today' }); }

  // the car gets a readable copy ALONGSIDE the push, never instead of it. Placed
  // AFTER every mute rule above, so the bot inherits muteAll, the recipient toggle,
  // the apart/evening rules and one-per-day: a muted arrival stays muted everywhere.
  const relayed = await tgRelay('home', recipient, env, accessToken, cfg);
  const devices = await getTokens(recipient, accessToken);
  const link = SITE + '/index.html?moment=home&who=' + sender;   // tap -> Home plays the "got home safe" animation
  let sent = 0;
  for (const d of devices) {
    const res = await sendPush(accessToken, d.token, title, '', link);
    if (res.ok) sent++;
    else if (res.dead) await deleteDoc(d.name, accessToken);
  }
  if (sent > 0 && cfg.onePerDay) await setArrival(sender, { sentDay: istDay(now) }, accessToken);
  console.log('home: ' + sender + '(' + (home || '?') + ') -> ' + recipient + ' sent ' + sent + '/' + devices.length + (relayed ? ' + car' : ''));
  return json({ ok: true, sent, car: relayed });
}

/* POST /automation/driving  { "driving": true|false }
   Two iPhone Personal Automations on Parv's phone call this: CarPlay (or the car's
   Bluetooth) Connects sends true, Disconnects sends false. Auth is HOME_SECRET_PARV,
   the secret his Shortcuts already hold, because this only ever says something about
   him and can send nobody a notification.
   Riti's key is refused: the relay is Parv-only, so her car is not a thing here. */
async function handleDriving(request, env) {
  if (request.method !== 'POST') return json({ error: 'POST only' }, 405);
  const secret = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!secret || !env.HOME_SECRET_PARV || !timingSafeEqual(secret, env.HOME_SECRET_PARV)) {
    console.log('driving: bad key');
    return json({ error: 'unauthorized' }, 401);
  }
  let body = {};
  try { body = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
  const driving = body.driving === true || body.driving === 'true' || body.driving === 1;
  let sa;
  try { sa = JSON.parse(env.SERVICE_ACCOUNT); } catch (e) { return json({ error: 'server' }, 500); }
  const accessToken = await getAccessToken(sa);
  if (!accessToken) return json({ error: 'server' }, 500);
  const now = Date.now();
  try {
    const q = 'updateMask.fieldPaths=tgDriving&updateMask.fieldPaths=tgDrivingAt';
    await fetch(DOCS + '/settings/app?' + q, {
      method: 'PATCH', headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { tgDriving: { booleanValue: driving }, tgDrivingAt: { integerValue: String(now) } } })
    });
  } catch (e) { return json({ error: 'server' }, 500); }
  console.log('driving: parv ' + (driving ? 'in the car' : 'out of the car') + (body.source ? ' (' + body.source + ')' : ''));
  await healthMark('driving', accessToken, driving ? 'in the car' : 'out of the car');
  return json({ ok: true, driving: driving, at: now });
}

/* GET /widget/status - the single read a Home Screen widget needs, and the only way
   to get it without a Firebase sign-in. A widget host (Scriptable, a Claude widget,
   a Shortcut) cannot mint a Firebase token, and /homeState is read-gated to the two
   of us, so the Worker reads it with the service account and hands back the one line
   the widget draws: "Riti is home", "Riti is away" or "You're together".

   Auth is a per-person READ-ONLY secret, deliberately NOT HOME_SECRET_*. Those can
   write an arrival and fire a notification at the other person; a widget token lives
   in a widget's source on a phone, so it must never be able to SEND anything. If it
   leaks, the worst case is someone learns a true/false.

   The reply carries home/away and together only. No place, no home label, no arrival
   history, so a leaked token cannot map anyone's movements. Unset secret = 401, so
   this endpoint stays shut until the widget is actually built. */
async function handleWidgetStatus(request, env) {
  const secret = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  let who = null;
  if (secret && env.WIDGET_SECRET_RITI && timingSafeEqual(secret, env.WIDGET_SECRET_RITI)) who = 'riti';
  else if (secret && env.WIDGET_SECRET_PARV && timingSafeEqual(secret, env.WIDGET_SECRET_PARV)) who = 'parv';
  if (!who) { console.log('widget: bad or missing key'); return json({ error: 'unauthorized' }, 401); }

  const them = who === 'riti' ? 'parv' : 'riti';
  let sa;
  try { sa = JSON.parse(env.SERVICE_ACCOUNT); } catch (e) { return json({ error: 'server' }, 500); }
  const accessToken = await getAccessToken(sa);
  if (!accessToken) return json({ error: 'server' }, 500);

  const both = await Promise.all([getHomeState(them, accessToken), getHomeState('together', accessToken)]);
  const theirs = both[0], tog = both[1];
  const together = tog.together === true;
  const name = them === 'riti' ? 'Riti' : 'Parv';
  const state = together ? 'together' : (theirs.atHome === true ? 'home' : 'away');
  return json({
    ok: true,
    state: state,                                        // 'together' | 'home' | 'away'
    line: together ? "You're together" : name + ' is ' + state,
    them: name,
    since: (together ? tog.since : theirs.since) || null, // ms, or null if never set
    at: Date.now()
  });
}
/* one read of homeState/<person> or homeState/together. Missing doc or any error
   reads as "unknown", which handleWidgetStatus shows as away rather than throwing:
   a widget that says the wrong thing is better than a widget that says nothing. */
async function getHomeState(doc, accessToken) {
  try {
    const r = await fetch(DOCS + '/homeState/' + doc, { headers: { Authorization: 'Bearer ' + accessToken } });
    if (!r.ok) return {};
    const f = ((await r.json()) || {}).fields || {};
    return { atHome: fval(f.atHome), together: fval(f.together), since: f.since ? Number(f.since.integerValue) : null };
  } catch (e) { return {}; }
}

/* homeArrivals/<person>: { at (ms), home (coarse label), sentDay (IST date) }.
   No coordinates, ever. Written by the service account, so no client rule is
   needed (the app never touches this collection). */
/* Returns the record, an EMPTY record when the doc simply doesn't exist yet (404),
   or null when it could not be read at all (5xx / network). Callers that decide
   something destructive from the partner's record (the together-check) must treat
   null as "unknown" and skip, never as "not there". */
const EMPTY_ARRIVAL = { at: 0, home: '', sentDay: '', leftAt: 0 };
async function getArrival(person, accessToken) {
  try {
    const r = await fetch(DOCS + '/homeArrivals/' + person, { headers: { Authorization: 'Bearer ' + accessToken } });
    if (r.status === 404) return Object.assign({}, EMPTY_ARRIVAL);
    if (!r.ok) return null;
    const f = (await r.json()).fields || {};
    return {
      at: f.at && f.at.integerValue ? parseInt(f.at.integerValue, 10) : 0,
      home: f.home && f.home.stringValue ? f.home.stringValue : '',
      sentDay: f.sentDay && f.sentDay.stringValue ? f.sentDay.stringValue : '',
      leftAt: f.leftAt && f.leftAt.integerValue ? parseInt(f.leftAt.integerValue, 10) : 0
    };
  } catch (e) { return null; }
}
async function setArrival(person, obj, accessToken) {
  try {
    const fields = {}, mask = [];
    if ('at' in obj) { fields.at = { integerValue: String(obj.at) }; mask.push('at'); }
    if ('home' in obj) { fields.home = { stringValue: obj.home }; mask.push('home'); }
    if ('sentDay' in obj) { fields.sentDay = { stringValue: obj.sentDay }; mask.push('sentDay'); }
    if ('leftAt' in obj) { fields.leftAt = { integerValue: String(obj.leftAt) }; mask.push('leftAt'); }
    if (!mask.length) return;
    const q = mask.map(function (m) { return 'updateMask.fieldPaths=' + m; }).join('&');
    await fetch(DOCS + '/homeArrivals/' + person + '?' + q, {
      method: 'PATCH', headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: fields })
    });
  } catch (e) {}
}

/* homeState/<person> = { atHome, since } - the ONLY home data the app reads (via
   a read-only rule). Just a boolean + timestamp, never a location. Written here
   on every arrive (true) and leave (false). */
async function setHomeState(person, atHome, ms, accessToken) {
  try {
    await fetch(DOCS + '/homeState/' + person + '?updateMask.fieldPaths=atHome&updateMask.fieldPaths=since', {
      method: 'PATCH', headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { atHome: { booleanValue: !!atHome }, since: { integerValue: String(ms) } } })
    });
  } catch (e) {}
}

/* homeState/together = { together, since } - a shared boolean (never a location)
   that BOTH apps read to show the "Together right now" line. Written true on an
   arrival that puts you at the same place as your partner, false on every leave
   and on any arrival that does not. The same read-only /homeState rule covers it. */
async function setTogether(on, ms, accessToken, meta) {
  try {
    const m = meta || {};
    // provenance fields (via/partnerAt/homeLabel) let the dev panel show WHEN and HOW
    // "Together" was set, and offer a manual revert. Cleared when apart. The client
    // render ignores them (it only reads together + since), so this is additive.
    const fields = {
      together: { booleanValue: !!on },
      since: { integerValue: String(ms) },
      via: { stringValue: on ? (m.via || 'same-place') : (m.via || '') },   // ''|same-place|arrived-together|manual-revert
      partnerAt: { integerValue: String(on ? (m.partnerAt || 0) : 0) },      // partner's arrival ms at match time
      homeLabel: { stringValue: on ? (m.homeLabel || '') : '' }             // where they matched
    };
    const mask = ['together', 'since', 'via', 'partnerAt', 'homeLabel'].map(function (k) { return 'updateMask.fieldPaths=' + k; }).join('&');
    await fetch(DOCS + '/homeState/together?' + mask, {
      method: 'PATCH', headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: fields })
    });
  } catch (e) {}
}

/* Dev-panel manual overrides (admin only, Firebase-token authed exactly like
   /flight/*). Lets Parv correct the home/together state from inside the app
   without waiting for a real arrive/leave event:
     { action: 'apart' }                     -> force homeState/together = false
     { action: 'home', person, atHome:bool } -> set homeState/<person> home/away
   homeState is worker-only for writes (the app has a read-only rule), so the
   panel routes through here rather than writing Firestore directly. */
async function handleHomeOverride(request, env) {
  if (request.method !== 'POST') return json({ error: 'POST only' }, 405);
  const idToken = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!idToken) return json({ error: 'no token' }, 401);
  const v = await verifyCaller(idToken, env.FIREBASE_API_KEY);
  if (!v.email) return json({ error: 'verify', detail: v.detail }, 403);
  // admin only: the dev panel is gated to Parv on the page, so the endpoint must be too
  // (ALLOWED would also admit Riti's token). Mirrors common.js personFor(): Riti's
  // address maps to 'riti', every other allowed address is Parv.
  if (ADMINS.indexOf(v.email.toLowerCase()) === -1) return json({ error: 'notallowed' }, 403);
  let body; try { body = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
  const action = body && typeof body.action === 'string' ? body.action : '';
  let sa; try { sa = JSON.parse(env.SERVICE_ACCOUNT); } catch (e) { return json({ error: 'no sa' }, 500); }
  const at = await getAccessToken(sa);
  if (!at) return json({ error: 'auth failed' }, 500);
  const now = Date.now();
  if (action === 'apart') {
    await setTogether(false, now, at, { via: 'manual-revert' });
    console.log('home-override: ' + v.email + ' forced apart');
    return json({ ok: true, together: false });
  }
  if (action === 'home') {
    const person = body.person === 'parv' ? 'parv' : body.person === 'riti' ? 'riti' : '';
    if (!person) return json({ error: 'bad person' }, 400);
    const atHome = body.atHome !== false;
    await setHomeState(person, atHome, now, at);
    if (!atHome) {
      await setArrival(person, { leftAt: now }, at);          // keep the arrival record consistent with "away"
      await setTogether(false, now, at, { via: 'manual-revert' });   // one person away => not together
    }
    console.log('home-override: ' + v.email + ' set ' + person + ' atHome=' + atHome);
    return json({ ok: true, person: person, atHome: atHome });
  }
  return json({ error: 'bad action' }, 400);
}

/* Push targets per person: counts and ages only. The field mask means the token
   STRINGS are never even requested, so they cannot leak into any response or doc.
   Returns null when unreadable, which every caller must treat as unknown. */
async function countTokens(accessToken) {
  try {
    const r = await fetch(DOCS + '/deviceTokens?pageSize=100&mask.fieldPaths=person&mask.fieldPaths=updatedAt',
      { headers: { Authorization: 'Bearer ' + accessToken } });
    if (!r.ok) return null;
    const docs = (await r.json()).documents || [];
    const by = { parv: [], riti: [] };
    for (const d of docs) {
      const f = d.fields || {};
      const p = f.person && f.person.stringValue;
      const u = (f.updatedAt && f.updatedAt.timestampValue) ? Date.parse(f.updatedAt.timestampValue) : 0;
      if (by[p]) by[p].push(u);
    }
    const out = {};
    for (const p of ['parv', 'riti']) {
      const list = by[p].sort((a, b) => a - b);
      out[p] = { count: list.length, oldest: list.length ? list[0] : 0, newest: list.length ? list[list.length - 1] : 0 };
    }
    return out;
  } catch (e) { return null; }
}

/* workerHealth/tokens = { at, parv, riti }: the push-target count per person,
   refreshed on the hourly beat. The app cannot read deviceTokens (read:false), so
   this tiny doc is how the Settings dot can notice that somebody's last device
   stopped being reachable, WITHOUT the phone having to call the worker at all. */
async function markTokenCounts(accessToken) {
  const t = await countTokens(accessToken);
  if (!t) return;   // unreadable: leave the old counts alone rather than writing a false zero
  try {
    await fetch(DOCS + '/workerHealth/tokens?updateMask.fieldPaths=at&updateMask.fieldPaths=parv&updateMask.fieldPaths=riti', {
      method: 'PATCH', headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: {
        at: { integerValue: String(Date.now()) },
        parv: { integerValue: String(t.parv.count) },
        riti: { integerValue: String(t.riti.count) }
      } })
    });
  } catch (e) {}
}

/* Developer-panel health (admin only, Firebase-token authed like /home/override).
   Reports ONLY what the app cannot read for itself:
     · deviceTokens  read:false in the rules, so the site cannot see whether a
       person still has a working push target. Somebody at zero tokens means every
       notification to them vanishes in total silence.
     · homeArrivals  ruleless (worker-only). A phone whose Shortcut got disabled
       silently stops appearing here, and Together can never fire again.
   Never returns a token STRING: the field mask keeps them out of the response
   entirely, and secrets are reported as booleans, never values. 5 subrequests. */
async function handleDevHealth(request, env) {
  if (request.method !== 'POST') return json({ error: 'POST only' }, 405);
  const idToken = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!idToken) return json({ error: 'no token' }, 401);
  const v = await verifyCaller(idToken, env.FIREBASE_API_KEY);
  if (!v.email) return json({ error: 'verify', detail: v.detail }, 403);
  if (ADMINS.indexOf(v.email.toLowerCase()) === -1) return json({ error: 'notallowed' }, 403);

  const out = {
    ok: true, at: Date.now(), tokens: null, arrivals: null,
    secrets: {   // presence only. A missing one here is why pushes or flights died.
      serviceAccount: !!env.SERVICE_ACCOUNT, firebaseApiKey: !!env.FIREBASE_API_KEY,
      homeSecretParv: !!env.HOME_SECRET_PARV, homeSecretRiti: !!env.HOME_SECRET_RITI,
      aerodataboxKey: !!env.AERODATABOX_KEY,
      telegramBotHome: !!env.TELEGRAM_BOT_HOME, telegramBotHeart: !!env.TELEGRAM_BOT_HEART,
      telegramChatParv: !!env.TELEGRAM_CHAT_PARV
    },
    bots: null   // filled below; null means we did not ask
  };
  let sa;
  try { sa = JSON.parse(env.SERVICE_ACCOUNT); } catch (e) { out.ok = false; out.error = 'no service account'; return json(out); }
  const at = await getAccessToken(sa);
  if (!at) { out.ok = false; out.error = 'could not mint a service-account token'; return json(out); }

  out.tokens = await countTokens(at);   // null when unreadable, which the panel shows as unknown rather than as a fault

  // last arrival per person: getArrival returns null when it could not be READ,
  // which must stay "unknown" and never be rendered as "the Shortcut is dead"
  try {
    const a = await getArrival('parv', at), b = await getArrival('riti', at);
    out.arrivals = {
      parv: a ? { at: a.at, home: a.home, leftAt: a.leftAt } : null,
      riti: b ? { at: b.at, home: b.home, leftAt: b.leftAt } : null
    };
  } catch (e) {}
  /* The bot's NAME is the notification: it is the only field CarPlay renders. A token
     revoked in BotFather, or a bot renamed there, breaks the car silently and you find
     out while driving. So ask Telegram who each bot currently is, and compare against
     the same constants that title the pushes. Two fetches, only on the Probe button. */
  out.bots = {
    home:  await botIdentity(env.TELEGRAM_BOT_HOME,  BOT_NAMES.home),
    heart: await botIdentity(env.TELEGRAM_BOT_HEART, BOT_NAMES.heart)
  };
  console.log('dev-health: served to ' + v.email);
  return json(out);
}

/* Ask Telegram who a bot is. Never throws: an unreachable Telegram must read as
   "unknown" in the panel, never as "your bot is broken", exactly like getArrival. */
async function botIdentity(token, expected) {
  if (!token) return { state: 'nosecret', expected: expected };
  try {
    const r = await fetch('https://api.telegram.org/bot' + token + '/getMe');
    const d = await r.json().catch(() => ({}));
    if (r.status === 401) return { state: 'revoked', expected: expected };
    if (!r.ok || !d || d.ok !== true || !d.result) return { state: 'unknown', expected: expected };
    const name = d.result.first_name || '';
    return { state: name === expected ? 'ok' : 'renamed', name: name,
             username: d.result.username || '', expected: expected };
  } catch (e) { return { state: 'unknown', expected: expected }; }
}

/* ══════════════ midnight birthday / anniversary push ══════════════ */
function pad2(n) { return (n < 10 ? '0' : '') + n; }

function celebrationTitle(event) {
  var when = (event && event.scheduledTime) ? event.scheduledTime : Date.now();
  var ist = new Date(when + 5.5 * 3600 * 1000);   // shift so UTC getters read IST wall-clock
  var y = ist.getUTCFullYear();
  var md = pad2(ist.getUTCMonth() + 1) + '-' + pad2(ist.getUTCDate());
  if (md === '04-20') return { id: 'riti-' + y, title: 'Happy Riti Day 🎂❤️' };
  if (md === '12-10') return { id: 'parv-' + y, title: 'Happy Pavu Day 🎂❤️' };
  if (md === '07-29') return { id: 'anniv-' + y, title: 'Happy ' + (y - 2019) + ' years, my love 🐣' };
  return null;
}

/* catchUp=false: the midnight tick. Marks its heartbeat every night (celebration day
   or not), then sends unless the marker says "already sent" (an unreadable marker
   still sends: better a rare duplicate than a missed birthday).
   catchUp=true: the every-15-min safety net. Costs nothing on a normal day (returns
   before minting a token), never touches the heartbeat (so a dead midnight cron
   still reads as dead), and sends ONLY when the marker is confirmed missing (404),
   so a flaky Firestore read can't repeat the wish every 15 minutes. */
async function runCelebration(event, env, catchUp) {
  const occ = celebrationTitle(event);
  if (catchUp && !occ) return;                      // catch-up tick on a normal day: nothing to do, no token needed
  let sa;
  try { sa = JSON.parse(env.SERVICE_ACCOUNT); } catch (e) { return; }
  const accessToken = await getAccessToken(sa);
  if (!accessToken) return;
  if (!catchUp) await healthMark('celebration', accessToken);
  if (!occ) return;                                 // nothing to celebrate today
  const st = await celebrationState(occ.id, accessToken);
  if (st === 'done') return;                        // never send the same one twice
  if (catchUp && st !== 'missing') { console.log('celebration catch-up: marker ' + st + ', not sending'); return; }
  const devices = (await getTokens('parv', accessToken)).concat(await getTokens('riti', accessToken));
  for (const d of devices) {
    const res = await sendPush(accessToken, d.token, occ.title, '', SITE + '/index.html?moment=celebrate');   // tap -> Home shows the takeover
    if (!res.ok && res.dead) await deleteDoc(d.name, accessToken);
  }
  await celebrationMark(occ.id, accessToken);
  console.log('celebration: ' + occ.id + ' sent to ' + devices.length + ' device(s)' + (catchUp ? ' (catch-up)' : ''));
}

/* 'done' = marker exists (already sent), 'missing' = confirmed 404, 'unknown' = could
   not tell (5xx / network). The two callers treat 'unknown' differently on purpose. */
async function celebrationState(id, accessToken) {
  try {
    const r = await fetch(DOCS + '/celebrations/' + id, { headers: { Authorization: 'Bearer ' + accessToken } });
    if (r.ok) return 'done';
    if (r.status === 404) return 'missing';
    return 'unknown';
  } catch (e) { return 'unknown'; }
}

/* workerHealth/<cron> = { at, note }: one heartbeat per cron run, written by the SA
   (the app has a read-only rule). The dev panel shows each marker's age; a stale
   one is the only way a dead cron becomes visible before something is missed. */
async function healthMark(cron, accessToken, note) {
  try {
    await fetch(DOCS + '/workerHealth/' + cron + '?updateMask.fieldPaths=at&updateMask.fieldPaths=note', {
      method: 'PATCH', headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { at: { integerValue: String(Date.now()) }, note: { stringValue: String(note || '') } } })
    });
  } catch (e) {}
}
async function celebrationMark(id, accessToken) {
  try {
    await fetch(DOCS + '/celebrations?documentId=' + encodeURIComponent(id), {
      method: 'POST', headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { at: { integerValue: String(Date.now()) } } })
    });
  } catch (e) {}
}

/* ══════════════ cycle heads-up (upcoming period + phase changes) ══════════════
   Runs at 09:00 IST. Rebuilds her cycle day, the predicted period window, and the
   current phase server-side from settings/app + the latest logged period (the same
   model periods.js draws on-screen). For EACH person it is gated on THEIR OWN Periods
   visibility (Parv sees Periods by default; Riti only if she turned it on) plus their
   own toggles - all OFF by default - plus the master mute. At most one period heads-up
   per cycle and one note per phase per cycle (a cycleNudges marker guards repeats).
   Tapping opens straight to the Periods tab. No location; nothing stored but the marker. */
const CY_MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];   // 'Sep' to match periods.js SHORTM (the app the notification opens)
function isoToMs(iso) { const p = String(iso).split('-'); return Date.UTC(+p[0], +p[1] - 1, +p[2]); }
function isoAdd(iso, n) { const d = new Date(isoToMs(iso) + n * 86400000); return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()); }
function isoDiff(a, b) { return Math.round((isoToMs(b) - isoToMs(a)) / 86400000); }
function cyFmt(iso) { const p = String(iso).split('-'); return (+p[2]) + ' ' + CY_MON[+p[1] - 1]; }

/* the same phase boundaries periods.js derives from EXPECT. Only the five real phases
   are ever notified; due/late/overdue collapse to 'due' (not in the notify set). */
function cyPhase(day, len, expect) {
  const RANGE = 2, open = expect - RANGE, ov = expect - 14;
  const fFrom = Math.max(len + 1, ov - 3), fTo = Math.max(fFrom, ov + 3);
  if (day <= len) return 'menstrual';
  if (day < fFrom) return 'follicular';
  if (day <= fTo) return 'fertile';
  if (day < open - 2) return 'luteal';
  if (day < open) return 'pms';
  return 'due';
}
/* the four phases detected by a day-to-day transition. Menstrual is handled separately
   below (it is not a "transition" - day 1's previous day is also menstrual): it fires
   once per cycle on the first 9am tick where the period is logged and still ongoing, so
   it lands whether the drop was tapped before or after 9am (the copy says "has started"
   rather than "today", so it reads right on day 1 or day 2). */
const CY_NOTIFY = { follicular: 1, fertile: 1, luteal: 1, pms: 1 };

/* recipient-aware, purely informative copy (agreed with Parv: no advice, no poetry). */
function cyPhaseMsg(recipient, phase, day) {
  const Her = recipient === 'parv' ? 'Her' : 'Your';
  const poss = recipient === 'parv' ? 'her' : 'your';
  if (phase === 'menstrual') return { title: Her + ' period has started 🌊', body: 'Cycle day ' + day + '. A new cycle begins.' };
  if (phase === 'follicular') return { title: 'Follicular phase started 🌱', body: 'Cycle day ' + day + '. Post-period, before ovulation.' };
  if (phase === 'fertile') return { title: 'Fertile window started ☀️', body: 'Cycle day ' + day + '. ' + Her + ' most fertile days (ovulation).' };
  if (phase === 'luteal') return { title: 'Luteal phase started 🌙', body: 'Cycle day ' + day + '. After ovulation, before ' + poss + ' period.' };
  return { title: 'PMS phase started 💜', body: 'Cycle day ' + day + '. The final stretch before ' + poss + ' period.' };
}
function cyPeriodMsg(recipient, lead, openIso, closeIso) {
  const Her = recipient === 'parv' ? 'Her' : 'Your';
  const title = lead === 0
    ? Her + ' period window opens today 💗'
    : Her + ' period is about ' + lead + (lead === 1 ? ' day' : ' days') + ' away 💗';
  return { title: title, body: 'Predicted window: ' + cyFmt(openIso) + ' to ' + cyFmt(closeIso) + '.' };
}

/* per-person cycle config from settings/app. Visibility defaults match the app:
   Parv sees Periods unless turned off; Riti only if turned on. All toggles OFF. */
async function getCycleCfg(accessToken) {
  const d = {
    muteAll: false, cyLen: 31,
    vis: { parv: true, riti: false },
    period: { parv: false, riti: false },
    phase: { parv: false, riti: false },
    lead: 2
  };
  try {
    const r = await fetch(DOCS + '/settings/app', { headers: { Authorization: 'Bearer ' + accessToken } });
    if (!r.ok) return d;
    const f = (await r.json()).fields || {};
    d.muteAll = fval(f.muteAll) === true;
    if ('cyLen' in f) { const v = fval(f.cyLen); if (typeof v === 'number' && v >= 18 && v <= 45) d.cyLen = Math.round(v); }
    d.vis.parv = fval(f.v_periods_parv) !== false;
    d.vis.riti = fval(f.v_periods_riti) === true;
    d.period.parv = fval(f.cyNotifPeriod_parv) === true;
    d.period.riti = fval(f.cyNotifPeriod_riti) === true;
    d.phase.parv = fval(f.cyNotifPhase_parv) === true;
    d.phase.riti = fval(f.cyNotifPhase_riti) === true;
    { const v = fval(f.cyNotifLead); if (typeof v === 'number' && v >= 0 && v <= 7) d.lead = Math.round(v); }
  } catch (e) {}
  return d;
}

/* the latest logged period (doc id = start date). Returns { start, len } or null. */
async function getLastCycle(accessToken) {
  try {
    const r = await fetch(DOCS + ':runQuery', {
      method: 'POST', headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'cycle' }],
          orderBy: [{ field: { fieldPath: 'start' }, direction: 'DESCENDING' }],
          limit: 5
        }
      })
    });
    if (!r.ok) return null;
    const rows = await r.json();
    for (const row of rows) {
      if (row.document && row.document.fields && row.document.fields.start) {
        const f = row.document.fields;
        const start = f.start.stringValue;
        let len = f.len && f.len.integerValue ? parseInt(f.len.integerValue, 10) : (f.len && f.len.doubleValue ? Math.round(f.len.doubleValue) : 4);
        if (!(len > 0 && len < 15)) len = 4;
        // regex + round-trip: reject an impossible date (e.g. 2026-02-30) that the regex passes but
        // Date rolls over. periods.js rejects these too, so the two must agree on "the latest period".
        // rows are start-DESC, so the first valid one is the newest valid period.
        if (/^\d{4}-\d{2}-\d{2}$/.test(start || '') && isoAdd(start, 0) === start) return { start: start, len: len };
      }
    }
    return null;
  } catch (e) { return null; }
}

async function cyMarked(id, accessToken) {
  try { const r = await fetch(DOCS + '/cycleNudges/' + encodeURIComponent(id), { headers: { Authorization: 'Bearer ' + accessToken } }); return r.ok; }
  catch (e) { return true; }   // on error, skip rather than risk a duplicate
}
async function cyMark(id, accessToken) {
  try {
    await fetch(DOCS + '/cycleNudges?documentId=' + encodeURIComponent(id), {
      method: 'POST', headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { at: { integerValue: String(Date.now()) } } })
    });
  } catch (e) {}
}

async function cySendTo(person, msg, accessToken, link) {
  const devices = await getTokens(person, accessToken);
  link = link || (SITE + '/periods.html?n=1');   // default: tap -> opens straight to the Periods tab
  let sent = 0;
  for (const d of devices) {
    const res = await sendPush(accessToken, d.token, msg.title, msg.body, link);
    if (res.ok) sent++;
    else if (res.dead) await deleteDoc(d.name, accessToken);
  }
  return sent;
}

async function runCycleNudges(event, env) {
  let sa;
  try { sa = JSON.parse(env.SERVICE_ACCOUNT); } catch (e) { return; }
  const accessToken = await getAccessToken(sa);
  if (!accessToken) return;
  await healthMark('cycle', accessToken);   // before any business early-return: "the cron ticked", not "it sent"

  const cfg = await getCycleCfg(accessToken);
  if (cfg.muteAll) { console.log('cycle: muted-all'); return; }

  const last = await getLastCycle(accessToken);
  if (!last) { console.log('cycle: no logs'); return; }

  const now = (event && event.scheduledTime) ? event.scheduledTime : Date.now();
  const todayIso = istDay(now);
  const EXPECT = cfg.cyLen, RANGE = 2, len = last.len;
  const day = isoDiff(last.start, todayIso) + 1;        // cycle day 1 = the start date
  if (day < 1) { console.log('cycle: future start?'); return; }

  const openIso = isoAdd(last.start, EXPECT - RANGE - 1);   // window bounds match periods.js
  const closeIso = isoAdd(last.start, EXPECT + RANGE - 1);
  const phaseToday = cyPhase(day, len, EXPECT);
  const phaseYest = cyPhase(day - 1, len, EXPECT);
  // menstrual fires once per cycle while the period is ongoing (reliable whether the
  // drop was tapped before or after 9am); the other four fire on their transition day.
  const startedPhase = (day <= len) ? 'menstrual'
    : ((phaseToday !== phaseYest && CY_NOTIFY[phaseToday]) ? phaseToday : null);

  for (const person of ['parv', 'riti']) {
    if (!cfg.vis[person]) continue;   // Periods hidden for them -> self-muted

    if (cfg.period[person] && isoDiff(todayIso, openIso) === cfg.lead) {
      const id = 'period-' + person + '-' + last.start;
      if (!(await cyMarked(id, accessToken))) {
        const n = await cySendTo(person, cyPeriodMsg(person, cfg.lead, openIso, closeIso), accessToken);
        if (n > 0) await cyMark(id, accessToken);   // only mark once actually delivered (mirrors the got-home sentDay guard), so a device registered later that day still gets this cycle's nudge
        console.log('cycle: period -> ' + person + ' sent ' + n);
      }
    }

    if (cfg.phase[person] && startedPhase) {
      const id = 'phase-' + person + '-' + last.start + '-' + startedPhase;
      if (!(await cyMarked(id, accessToken))) {
        const n = await cySendTo(person, cyPhaseMsg(person, startedPhase, day), accessToken);
        if (n > 0) await cyMark(id, accessToken);   // only mark once actually delivered (mirrors the got-home sentDay guard), so a device registered later that day still gets this cycle's nudge
        console.log('cycle: phase ' + startedPhase + ' -> ' + person + ' sent ' + n);
      }
    }
  }
}

/* Open-When notification prefs from settings/app (muteAll + each person's n_openwhen toggle). */
async function getOwNotif(accessToken) {
  const d = { muteAll: false, ow: { parv: true, riti: true } };   // n_openwhen defaults on
  try {
    const r = await fetch(DOCS + '/settings/app', { headers: { Authorization: 'Bearer ' + accessToken } });
    if (!r.ok) return d;
    const f = (await r.json()).fields || {};
    d.muteAll = fval(f.muteAll) === true;
    d.ow.parv = fval(f.n_openwhen_parv) !== false;
    d.ow.riti = fval(f.n_openwhen_riti) !== false;
  } catch (e) {}
  return d;
}

/* "A time capsule just unlocked" - a morning nudge on the day a sealed Open-When note ripens
   (they get pinged when it's sealed, then otherwise forget it's waiting). Rides the same 09:00 IST
   cron. Queries notes whose openDate == today, pushes the recipient (note.side) ONCE, deduped by a
   capsule-<noteId> marker in cycleNudges, respecting muteAll + the recipient's own n_openwhen. Tap
   opens straight to that envelope. Fires only on the exact unlock day (no backlog of missed ones). */
async function runCapsuleNudges(event, env) {
  let sa;
  try { sa = JSON.parse(env.SERVICE_ACCOUNT); } catch (e) { return; }
  const accessToken = await getAccessToken(sa);
  if (!accessToken) return;
  await healthMark('capsule', accessToken);

  const notif = await getOwNotif(accessToken);
  if (notif.muteAll) { console.log('capsule: muted-all'); return; }

  const now = (event && event.scheduledTime) ? event.scheduledTime : Date.now();
  const todayIso = istDay(now);

  let rows;
  try {
    const r = await fetch(DOCS + ':runQuery', {
      method: 'POST', headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ structuredQuery: {
        from: [{ collectionId: 'notes' }],
        where: { fieldFilter: { field: { fieldPath: 'openDate' }, op: 'EQUAL', value: { stringValue: todayIso } } },
        limit: 25
      } })
    });
    if (!r.ok) { console.log('capsule: query failed ' + r.status); return; }
    rows = await r.json();
  } catch (e) { return; }

  for (const row of rows) {
    if (!row.document || !row.document.fields) continue;
    const f = row.document.fields;
    const side = f.side && f.side.stringValue;                 // the recipient of this envelope
    if (side !== 'parv' && side !== 'riti') continue;
    if (!notif.ow[side]) continue;                             // recipient turned Open-When notifications off
    const noteId = row.document.name.split('/').pop();
    const id = 'capsule-' + noteId;
    if (await cyMarked(id, accessToken)) continue;             // already nudged (reuses the cycleNudges marker store)
    const emotion = (f.emotion && f.emotion.stringValue) || '';
    const author = side === 'riti' ? 'Parv' : 'Riti';
    const link = SITE + '/open-when.html?open=' + encodeURIComponent(emotion) + '&side=' + side;
    const n = await cySendTo(side, { title: 'A time capsule just unlocked 💌', body: author + ' left this for today 🌸' }, accessToken, link);
    if (n > 0) await cyMark(id, accessToken);
    console.log('capsule: ' + noteId + ' -> ' + side + ' sent ' + n);
  }
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: Object.assign({ 'Content-Type': 'application/json' }, CORS) });
}

/* verify the site visitor's Firebase ID token via Google (no crypto needed).
   Returns { email, detail } so a failure explains itself instead of a blank 403. */
async function verifyCaller(idToken, apiKey) {
  try {
    if (!apiKey) return { email: null, detail: 'FIREBASE_API_KEY missing in Worker' };
    const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + apiKey, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken })
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return { email: null, detail: 'lookup ' + r.status + ': ' + ((d.error && d.error.message) || 'unknown') };
    const u = d.users && d.users[0];
    const email = u && u.email;
    if (email && u.emailVerified === false) return { email: null, detail: 'email not verified' };   // don't trust an unverified email (defense-in-depth if a non-Google provider is ever enabled)
    return { email: email || null, detail: email ? 'ok' : 'no email on account' };
  } catch (e) { return { email: null, detail: 'exception: ' + (e && e.message ? e.message : e) }; }
}

/* service-account JWT -> OAuth2 access token */
async function getAccessToken(sa) {
  try {
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT' };
    const claim = {
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/datastore',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now, exp: now + 3600
    };
    const enc = (o) => b64url(new TextEncoder().encode(JSON.stringify(o)));
    const unsigned = enc(header) + '.' + enc(claim);
    const key = await importKey(sa.private_key);
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
    const jwt = unsigned + '.' + b64url(new Uint8Array(sig));
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=' + jwt
    });
    const d = await r.json();
    return d.access_token || null;
  } catch (e) { return null; }
}

async function importKey(pem) {
  const b = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey('pkcs8', der.buffer, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
}

function b64url(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const DOCS = 'https://firestore.googleapis.com/v1/projects/' + PROJECT_ID + '/databases/(default)/documents';

/* look up all device tokens for a person (collection deviceTokens, field person) */
async function getTokens(person, accessToken) {
  try {
    const r = await fetch(DOCS + ':runQuery', {
      method: 'POST', headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'deviceTokens' }],
          where: { fieldFilter: { field: { fieldPath: 'person' }, op: 'EQUAL', value: { stringValue: person } } }
        }
      })
    });
    if (!r.ok) return [];
    const rows = await r.json();
    const out = [];
    for (const row of rows) {
      if (row.document && row.document.fields && row.document.fields.token) {
        out.push({ name: row.document.name, token: row.document.fields.token.stringValue });
      }
    }
    return out;
  } catch (e) { return []; }
}

async function deleteDoc(name, accessToken) {
  try {
    await fetch('https://firestore.googleapis.com/v1/' + name, { method: 'DELETE', headers: { Authorization: 'Bearer ' + accessToken } });
  } catch (e) {}
}

/* ══════════════ the car relay (Telegram -> CarPlay) ══════════════
   CarPlay shows a notification's SENDER but never its body. Apple's CarPlay
   Developer Guide (2026-10-13, p28): "notifications must only include
   information such as the sender and group name in the title and subtitle. The
   contents of the message must never be shown in CarPlay." A PWA can never be
   a CarPlay app, so our own FCM pushes are invisible in the car no matter what
   they say.

   So the sentence travels as the SENDER. A Telegram bot NAMED "Riti got home
   safe" puts exactly that on the car screen, in the one field Apple permits.
   Verified on the real head unit 2026-12-26: the bot name rendered in full and
   the body was stripped, which is also why there is ONE BOT PER SENTENCE - the
   body can never carry content, so a second message needs a second bot.

   Parv only; Riti's path never reaches here. Off unless settings/app.tgEnabled
   is true AND the token is set, and a failure falls straight back to FCM, so a
   missing secret or a Telegram outage degrades to the old behaviour instead of
   swallowing a notification. */
function tgStamp() {   // IST clock time, the body the phone shows under the name (CarPlay drops it)
  const d = new Date(Date.now() + 5.5 * 3600000);
  const m = d.getUTCMinutes();
  let h = d.getUTCHours();
  const ap = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return h + ':' + (m < 10 ? '0' : '') + m + ' ' + ap;
}
async function tgSend(token, chatId, text) {
  if (!token || !chatId) return { ok: false, why: 'not configured' };
  try {
    const r = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: String(chatId), text: text || '\u00b7' })
    });
    if (r.ok) return { ok: true };
    const d = await r.json().catch(() => ({}));
    return { ok: false, why: 'HTTP ' + r.status + (d && d.description ? ' ' + d.description : '') };
  } catch (e) { return { ok: false, why: 'network' }; }
}
/* true = delivered to the car, so the caller SKIPS its FCM loop. false = not
   relayed for any reason, so the caller sends over FCM exactly as it always did.
   Every outcome is stamped into workerHealth/telegram, which the dev panel reads
   (CRON_MAX is an explicit id allowlist, so this doc is never read as a cron). */
/* Is Parv in the car right now?
   The push is the everyday channel and always goes out. The bot is the CAR channel
   and rides ALONGSIDE it, only while the car is connected, because CarPlay will not
   show a web push at all and will not show any notification's body.
   So: no car signal, no bot. Until the two Shortcuts are set up this stays silent,
   which is why the dev panel says "waiting for the car" rather than just "on".
   A forgotten disconnect expires, so a dead automation costs a quiet bot, never a
   missed notification: the push went out either way. */
const DRIVING_TTL_MS = 6 * 3600000;
function inCar(cfg, now) {
  if (cfg.tgDriving !== true || !cfg.tgDrivingAt) return false;   // no car, no bot
  return (now - cfg.tgDrivingAt) <= DRIVING_TTL_MS;               // a forgotten disconnect expires
}
async function tgRelay(kind, recipient, env, accessToken, cfg) {
  if (recipient !== 'parv' || !cfg || cfg.tgEnabled !== true) return false;
  if (!inCar(cfg, Date.now())) return false;
  const token = kind === 'home' ? env.TELEGRAM_BOT_HOME : env.TELEGRAM_BOT_HEART;
  const r = await tgSend(token, env.TELEGRAM_CHAT_PARV, tgStamp());
  await healthMark('telegram', accessToken, kind + ': ' + (r.ok ? 'sent' : 'FAILED, fell back to push (' + r.why + ')'));
  return r.ok;
}

async function sendPush(accessToken, token, title, text, link) {
  try {
    const message = {
      message: {
        token: token,
        webpush: {
          notification: { title: title, body: text, icon: SITE + '/icon-192.png', badge: SITE + '/icon-192.png' },
          fcm_options: { link: link }
        }
      }
    };
    const r = await fetch('https://fcm.googleapis.com/v1/projects/' + PROJECT_ID + '/messages:send', {
      method: 'POST', headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(message)
    });
    if (r.ok) return { ok: true };
    // Only these mean the token itself is gone; everything else is transient → keep it.
    const d = await r.json().catch(() => ({}));
    const err = d.error || {};
    const code = (err.details && err.details[0] && err.details[0].errorCode) || err.status || '';
    // Only prune on a definitively-dead token. INVALID_ARGUMENT also covers a malformed PAYLOAD,
    // so treating it as dead could delete every recipient token in one bad send.
    const dead = r.status === 404 || code === 'UNREGISTERED' || code === 'SENDER_ID_MISMATCH';
    return { ok: false, dead: dead };
  } catch (e) { return { ok: false, dead: false }; }   // network blip → do NOT delete
}

/* ══════════════ FLIGHT TRACKER ══════════════
   POST /flight/add {number, date, who:'P'|'R'|'PR'} (Firebase-token authed) resolves the
   flight via AeroDataBox and writes it: flights/<id> (kept log record) + flightActive/now
   (what the Home reads). A 15-minute cron re-polls the active flight to detect take-off /
   landing / big delay and pushes the partner who is NOT flying (SOLO trips only; a
   together "PR" flight never pushes). Every path fails open — an API/network error just
   skips the round, so the Home shows nothing rather than breaking. Needs env.AERODATABOX_KEY
   (RapidAPI). This whole feature is off-by-default per person in Settings. */
const ADB_HOST = 'aerodatabox.p.rapidapi.com';

function fms(u) {   // AeroDataBox UTC is "2026-08-31 11:42Z" (a space, already Z) - normalise before parsing
  if (!u) return NaN;
  const m = String(u).match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?Z?$/);
  return m ? Date.parse(m[1] + 'T' + m[2] + ':' + (m[3] || '00') + 'Z') : Date.parse(u);
}
function flightPhase(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'arrived') return 'landed';
  if (s === 'departed' || s === 'enroute' || s === 'approaching') return 'air';
  if (s === 'canceled' || s === 'canceleduncertain') return 'cancelled';
  if (s === 'diverted') return 'diverted';
  return 'boarding';   // expected / checkin / boarding / gateclosed / delayed(pre-dep) / unknown / scheduled
}
function mapFlight(f) {
  const dep = f.departure || {}, arr = f.arrival || {};
  const q = [].concat(dep.quality || [], arr.quality || []);
  return {
    number: String(f.number || '').replace(/\s+/g, ''),
    airline: (f.airline && f.airline.name) || '', aircraft: (f.aircraft && f.aircraft.model) || '',
    from: (dep.airport && dep.airport.iata) || '', fromCity: (dep.airport && dep.airport.municipalityName) || '',
    to: (arr.airport && arr.airport.iata) || '', toCity: (arr.airport && arr.airport.municipalityName) || '',
    depTz: (dep.airport && dep.airport.timeZone) || '', arrTz: (arr.airport && arr.airport.timeZone) || '',
    depSchedUtc: (dep.scheduledTime && dep.scheduledTime.utc) || '',
    depEstUtc: ((dep.revisedTime || dep.scheduledTime || {}).utc) || '',
    arrSchedUtc: (arr.scheduledTime && arr.scheduledTime.utc) || '',
    arrEstUtc: ((arr.predictedTime || arr.revisedTime || arr.scheduledTime || {}).utc) || '',
    depTerminal: dep.terminal || '', depGate: dep.gate || '', arrTerminal: arr.terminal || '',
    date: (((dep.scheduledTime && dep.scheduledTime.local) || '').slice(0, 10)) || '',
    routeText: [(dep.airport && dep.airport.municipalityName), (arr.airport && arr.airport.municipalityName)].filter(Boolean).join(' to '),
    distanceKm: (f.greatCircleDistance && Math.round(f.greatCircleDistance.km)) || 0,
    status: f.status || '', phase: flightPhase(f.status), live: q.indexOf('Live') >= 0,
    // guard: a time object can arrive with only .local (no .utc) -> fms() is NaN ->
    // {doubleValue: NaN} serializes to null and Firestore 400s the WHOLE write. Keep it finite.
    delayMin: (function () {
      var p = arr.predictedTime && arr.predictedTime.utc, s = arr.scheduledTime && arr.scheduledTime.utc;
      if (!p || !s) return 0;
      var d = Math.round((fms(p) - fms(s)) / 60000);
      return isFinite(d) ? d : 0;
    })()
  };
}
async function resolveFlight(number, date, env) {
  try {
    const r = await fetch('https://' + ADB_HOST + '/flights/number/' + encodeURIComponent(number) + '/' + date,
      { headers: { 'x-rapidapi-host': ADB_HOST, 'x-rapidapi-key': env.AERODATABOX_KEY } });
    if (!r.ok) return { error: 'api ' + r.status };
    const arr = await r.json();
    if (!Array.isArray(arr) || !arr.length) return { error: 'not-found' };
    return mapFlight(arr[0]);
  } catch (e) { return { error: 'net' }; }
}
function encField(v) {   // JS value -> Firestore REST field (fval() is the reverse, for one field)
  if (v === null || v === undefined || v === '') return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  return { stringValue: String(v) };
}
function decodeFields(fields) { const o = {}; for (const k in fields) o[k] = fval(fields[k]); return o; }
async function writeFlightDoc(docPath, obj, accessToken, mask) {
  // No mask -> full document write (creates/replaces). With `mask` (an array of field
  // names) -> a MERGE that touches only those fields, so client-owned fields on the log
  // record (who / route / date / a soft-delete flag / edits) are never clobbered.
  try {
    const keys = mask || Object.keys(obj);
    const fields = {}; for (const k of keys) if (k in obj) fields[k] = encField(obj[k]);
    let url = DOCS + docPath;
    if (mask) url += '?' + mask.map(function (k) { return 'updateMask.fieldPaths=' + encodeURIComponent(k); }).join('&');
    const r = await fetch(url, {
      method: 'PATCH', headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: fields })
    });
    return r.ok;
  } catch (e) { return false; }
}
async function clearActiveFlight(accessToken) {
  try { await fetch(DOCS + '/flightActive/now', { method: 'DELETE', headers: { Authorization: 'Bearer ' + accessToken } }); } catch (e) {}
}
function personFromEmail(email) { return email === 'aritika2000@gmail.com' ? 'riti' : 'parv'; }

async function handleFlightAdd(request, env) {
  if (request.method !== 'POST') return json({ error: 'POST only' }, 405);
  let body; try { body = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
  // strict types: reject a non-string number/date/who up front so an array can't String-coerce past the format regex
  if (!body || typeof body.number !== 'string' || typeof body.date !== 'string' || typeof body.who !== 'string') return json({ error: 'bad request' }, 400);
  const number = body.number.replace(/\s+/g, '').toUpperCase();
  const date = body.date, who = body.who;
  // airline code (2-3 chars, must contain a letter) + 1-4 digit number + optional suffix letter; rejects pure-digit / junk so no wasted API call
  if (!/^([A-Z]{2,3}|[A-Z]\d|\d[A-Z])\d{1,4}[A-Z]?$/.test(number)) return json({ error: 'bad number' }, 400);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: 'bad date' }, 400);
  if (who !== 'P' && who !== 'R' && who !== 'PR') return json({ error: 'bad who' }, 400);
  const idToken = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!idToken) return json({ error: 'no token' }, 401);
  const v = await verifyCaller(idToken, env.FIREBASE_API_KEY);
  if (!v.email) return json({ error: 'verify', detail: v.detail }, 403);
  if (ALLOWED.indexOf(v.email.toLowerCase()) === -1) return json({ error: 'notallowed' }, 403);

  const f = await resolveFlight(number, date, env);
  if (f.error) return json({ error: f.error }, f.error === 'not-found' ? 404 : 502);

  let sa; try { sa = JSON.parse(env.SERVICE_ACCOUNT); } catch (e) { return json({ error: 'no sa' }, 500); }
  const at = await getAccessToken(sa);
  if (!at) return json({ error: 'auth failed' }, 500);

  const id = number + '_' + date;
  // re-add / Undo of the SAME still-live flight: carry its push-dedup so a delay push can't re-fire
  let prevPushed = '';
  try {
    const ex = await fetch(DOCS + '/flightActive/now', { headers: { Authorization: 'Bearer ' + at } });
    if (ex.ok) { const ed = await ex.json(); if (ed.fields) { const dd = decodeFields(ed.fields); if ((dd.number + '_' + dd.date) === id) prevPushed = String(dd.pushed || ''); } }
  } catch (e) {}
  const rec = Object.assign({}, f, { id: id, who: who, landed: f.phase === 'landed', addedBy: personFromEmail(v.email.toLowerCase()), addedAt: Date.now(), pushed: prevPushed });
  if (!(await writeFlightDoc('/flights/' + id, rec, at))) return json({ error: 'write' }, 502);   // kept log record; report a failed write instead of a false success
  // live Home tracker only for a flight that's still trackable (already-over states go to the log only)
  if (f.phase !== 'landed' && f.phase !== 'cancelled' && f.phase !== 'diverted') {
    if (!(await writeFlightDoc('/flightActive/now', rec, at))) return json({ error: 'write' }, 502);
  }
  return json({ ok: true, flight: f });
}

/* Free the Home screen: delete flightActive/now (worker-only per the rules). The
   kept /flights record stays, so the flight is still in the log. */
async function handleFlightClear(request, env) {
  if (request.method !== 'POST') return json({ error: 'POST only' }, 405);
  const idToken = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!idToken) return json({ error: 'no token' }, 401);
  const v = await verifyCaller(idToken, env.FIREBASE_API_KEY);
  if (!v.email) return json({ error: 'verify', detail: v.detail }, 403);
  if (ALLOWED.indexOf(v.email.toLowerCase()) === -1) return json({ error: 'notallowed' }, 403);
  let sa; try { sa = JSON.parse(env.SERVICE_ACCOUNT); } catch (e) { return json({ error: 'no sa' }, 500); }
  const at = await getAccessToken(sa);
  if (!at) return json({ error: 'auth failed' }, 500);
  await clearActiveFlight(at);
  return json({ ok: true });
}

async function runFlightPoll(event, env) {
  let sa; try { sa = JSON.parse(env.SERVICE_ACCOUNT); } catch (e) { return; }
  const at = await getAccessToken(sa); if (!at) return;
  // heartbeat once an hour (the :00 tick), not all 96 runs a day: enough to prove the
  // poll is alive, cheap on the write quota. Written before the "no active flight" exit.
  if (new Date(event && event.scheduledTime ? event.scheduledTime : Date.now()).getUTCMinutes() === 0) {
    await healthMark('flight', at);
    await markTokenCounts(at);   // same hourly moment: one extra read and one tiny write
  }
  let cur;
  try {
    const r = await fetch(DOCS + '/flightActive/now', { headers: { Authorization: 'Bearer ' + at } });
    if (!r.ok) return;                              // 404 = no active flight -> exit (cheap, dormant)
    const d = await r.json(); if (!d.fields) return;
    cur = decodeFields(d.fields);
  } catch (e) { return; }
  if (!cur || !cur.number || !cur.date) return;

  const now = Date.now();
  const arrMs = fms(cur.arrEstUtc || cur.arrSchedUtc);
  if (cur.landed && arrMs && now - arrMs > 3 * 3600 * 1000) { await clearActiveFlight(at); return; }   // landed hrs ago -> fade
  const schedArrMs = fms(cur.arrSchedUtc);
  if (schedArrMs && now - schedArrMs > 6 * 3600 * 1000) { await clearActiveFlight(at); return; }   // 6h past scheduled arrival: it's over even if AeroDataBox never flipped to 'arrived' -> stop tracking + polling

  const f = await resolveFlight(cur.number, cur.date, env);
  if (f.error) { if (f.error === 'not-found') await clearActiveFlight(at); return; }   // aged out of the API -> clear so the cron goes dormant; a transient error just waits for the next tick

  const id = cur.number + '_' + cur.date;
  let pushed = String(cur.pushed || '');
  const prev = cur.phase, next = f.phase;
  if (cur.who === 'P' || cur.who === 'R') {        // SOLO -> push the partner who ISN'T flying
    const flyer = cur.who === 'P' ? 'parv' : 'riti', flyerName = flyer === 'riti' ? 'Riti' : 'Parv';
    const other = flyer === 'parv' ? 'riti' : 'parv';
    if (next === 'air' && prev !== 'air' && pushed.indexOf('off') < 0) { await flightPush(other, flyerName + ' just took off ✈️', 'See you in a bit', at); pushed += 'off,'; }
    if (next === 'landed' && prev !== 'landed' && pushed.indexOf('land') < 0) { await flightPush(other, flyerName + ' has landed safe 💗', '', at); pushed += 'land,'; }
    if (f.delayMin >= 30 && pushed.indexOf('delay') < 0) { await flightPush(other, 'Flight delayed ~' + f.delayMin + 'm', cur.routeText || '', at); pushed += 'delay,'; }
  }
  const rec = Object.assign({}, cur, f, { id: id, who: cur.who, landed: next === 'landed', pushed: pushed });
  // MERGE only the status fields onto the log record, so a user's edit or soft-delete of this
  // (still-live) flight in the log is never clobbered by the poll.
  await writeFlightDoc('/flights/' + id, rec, at, ['phase', 'landed', 'status', 'live', 'delayMin', 'depEstUtc', 'arrEstUtc']);
  if (next === 'cancelled' || next === 'diverted') { await clearActiveFlight(at); return; }   // stop tracking (and stop polling) a cancelled/diverted flight
  await writeFlightDoc('/flightActive/now', rec, at);
}
async function flightPush(person, title, body, accessToken) {
  try {
    const devices = await getTokens(person, accessToken);
    for (const d of devices) {
      const res = await sendPush(accessToken, d.token, title, body || '', SITE + '/index.html');
      if (res && res.dead) await deleteDoc(d.name, accessToken);
    }
  } catch (e) {}
}
