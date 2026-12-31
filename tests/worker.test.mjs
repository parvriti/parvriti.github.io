import fs from 'fs';
import { generateKeyPairSync } from 'crypto';
const REPO_ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');

const REPO = REPO_ROOT;
const HERE = new URL('.', import.meta.url).pathname;
fs.copyFileSync(REPO + '/push-worker/worker.js', HERE + 'worker-under-test.mjs');   // a copy, so Node parses `export default`

let pass = 0, fail = 0;
const check = (name, ok, extra) => { ok ? pass++ : fail++; console.log((ok ? '  ✓ ' : '  ✗ FAIL ') + name + (ok || !extra ? '' : '  [' + extra + ']')); };

// ── fake service account (real RSA key so the worker's JWT signing path runs for real) ──
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const env = { HOME_SECRET_PARV: 'SECRET-PARV', HOME_SECRET_RITI: 'SECRET-RITI', FIREBASE_API_KEY: 'k', AERODATABOX_KEY: 'x',
  TELEGRAM_BOT_HOME: 'TG-HOME', TELEGRAM_BOT_HEART: 'TG-HEART', TELEGRAM_CHAT_PARV: '974797101',
  WIDGET_SECRET_PARV: 'W-PARV', WIDGET_SECRET_RITI: 'W-RITI',
  SERVICE_ACCOUNT: JSON.stringify({ client_email: 'sa@test', private_key: privateKey }) };

// ── in-memory Firestore + Google endpoints ──
const DOCS = 'https://firestore.googleapis.com/v1/projects/parvriti/databases/(default)/documents';
let store = {}, failGet = {}, pushes = [], patches = [], gets = [], oauth = 0, tokenDocs = [], lastTokenUrl = '';
let tg = [], tgFail = 0;   // the car relay: every Telegram call, and a forced-failure switch
// getMe answers: what each bot is CURRENTLY named, and a way to force a revoked token
const BOT_HOME = 'Riti got home safe \u{1F3E1}', BOT_HEART = 'Riti is thinking of you \u{1F497}';
let tgNames = {}, tgMeFail = {};
const I = n => ({ integerValue: String(n) }), S = s => ({ stringValue: s }), B = b => ({ booleanValue: b });
const val = (path, f) => { const v = store[path] && store[path][f]; if (!v) return undefined; return 'integerValue' in v ? +v.integerValue : 'booleanValue' in v ? v.booleanValue : v.stringValue; };
const resp = (status, obj) => new Response(JSON.stringify(obj == null ? {} : obj), { status, headers: { 'content-type': 'application/json' } });

globalThis.fetch = async (url, opts) => {
  url = String(url); opts = opts || {}; const m = (opts.method || 'GET').toUpperCase();
  if (url.startsWith('https://oauth2.googleapis.com/token')) { oauth++; return resp(200, { access_token: 'AT' }); }
  if (url.startsWith('https://identitytoolkit.googleapis.com')) {
    const t = JSON.parse(opts.body).idToken;
    const email = t === 'TOKEN_PARV' ? 'parvbajaj2000@gmail.com' : t === 'TOKEN_RITI' ? 'aritika2000@gmail.com' : null;
    return email ? resp(200, { users: [{ email, emailVerified: true }] }) : resp(400, { error: { message: 'INVALID_ID_TOKEN' } });
  }
  if (url.startsWith('https://fcm.googleapis.com')) { pushes.push(JSON.parse(opts.body).message); return resp(200, {}); }
  if (url === DOCS + ':runQuery') {
    const person = JSON.parse(opts.body).structuredQuery.where.fieldFilter.value.stringValue;
    return resp(200, [{ document: { name: DOCS + '/deviceTokens/' + person, fields: { token: S('tok-' + person), person: S(person) } } }]);
  }
  if (url.startsWith('https://api.telegram.org/')) {
    const tok = url.split('/bot')[1].split('/')[0];
    if (/\/getMe$/.test(url)) {
      if (tgMeFail[tok]) return resp(tgMeFail[tok], { ok: false, description: 'Unauthorized' });
      const n = tgNames[tok];
      if (n === undefined) return resp(200, { ok: false });
      // a realistic username: a real one never contains the token, which is what the
      // "no bot TOKEN is ever in the reply" assertion below is actually checking
      return resp(200, { ok: true, result: { first_name: n, username: tok === 'TG-HOME' ? 'riti_tele_bot' : 'parvriti_bot' } });
    }
    tg.push({ token: tok, body: JSON.parse(opts.body || '{}') });
    return tgFail ? resp(tgFail, { ok: false, description: 'forced failure' }) : resp(200, { ok: true });
  }
  if (m === 'DELETE') return resp(200, {});
  if (url.startsWith(DOCS + '/')) {
    const rest = url.slice(DOCS.length + 1); const q = rest.indexOf('?'); const path = q < 0 ? rest : rest.slice(0, q);
    if (m === 'GET' && path === 'deviceTokens') {
      lastTokenUrl = url;
      if (failGet.deviceTokens) return resp(failGet.deviceTokens, { error: {} });
      return resp(200, { documents: tokenDocs });
    }
    if (m === 'GET') { gets.push(path); if (failGet[path]) return resp(failGet[path], { error: { code: failGet[path] } }); return store[path] ? resp(200, { name: path, fields: store[path] }) : resp(404, { error: { code: 404 } }); }
    if (m === 'PATCH') { const f = JSON.parse(opts.body).fields; store[path] = Object.assign({}, store[path] || {}, f); patches.push({ path, f }); return resp(200, {}); }
    if (m === 'POST') { const id = new URL(url).searchParams.get('documentId'); const p = path + '/' + id; store[p] = JSON.parse(opts.body).fields; patches.push({ path: p, f: store[p], create: true }); return resp(200, {}); }
  }
  throw new Error('unmocked fetch: ' + m + ' ' + url);
};
let NOW = Date.UTC(2026, 8, 11, 6, 0, 0);          // 2026-09-11 11:30 IST
const realNow = Date.now; Date.now = () => NOW;
const MIN = 60 * 1000, H = 60 * MIN;

const worker = (await import('./worker-under-test.mjs')).default;
const home = (person, body) => worker.fetch(new Request('https://w/automation/home', { method: 'POST', headers: { Authorization: 'Bearer SECRET-' + person.toUpperCase(), 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), env).then(r => r.json());
const override = (token, body) => worker.fetch(new Request('https://w/home/override', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), env).then(async r => ({ status: r.status, j: await r.json() }));
const cron = async (c, when) => { const p = []; await worker.scheduled({ cron: c, scheduledTime: when }, env, { waitUntil: x => p.push(x) }); await Promise.all(p); };
const reset = () => { store = { 'settings/app': { muteAll: B(true) } }; failGet = {}; pushes = []; patches = []; gets = []; tokenDocs = []; lastTokenUrl = ''; tg = []; tgFail = 0; tgNames = { 'TG-HOME': BOT_HOME, 'TG-HEART': BOT_HEART }; tgMeFail = {}; };
const driving = (person, body, method) => worker.fetch(new Request('https://w/automation/driving', { method: method || 'POST', headers: { Authorization: 'Bearer SECRET-' + person.toUpperCase(), 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body) }), env).then(async r => ({ code: r.status, body: await r.json() }));
const widget = (key, e) => worker.fetch(new Request('https://w/widget/status', { headers: key ? { Authorization: 'Bearer ' + key } : {} }), e || env).then(async r => ({ code: r.status, body: await r.json() }));
const heart = (person) => worker.fetch(new Request('https://w/automation/heartbeat', { method: 'POST', headers: { Authorization: 'Bearer SECRET-' + person.toUpperCase(), 'Content-Type': 'application/json' }, body: '{}' }), env).then(r => r.json());
const health = (token) => worker.fetch(new Request('https://w/dev/health', { method: 'POST', headers: { Authorization: 'Bearer ' + token } }), env).then(async r => ({ status: r.status, j: await r.json(), raw: '' }));
const healthRaw = (token) => worker.fetch(new Request('https://w/dev/health', { method: 'POST', headers: { Authorization: 'Bearer ' + token } }), env).then(async r => await r.text());
const tokDoc = (person, iso) => ({ name: 'projects/p/databases/(default)/documents/deviceTokens/SECRET-FCM-TOKEN-' + person, fields: { person: S(person), updatedAt: { timestampValue: iso } } });   // muteAll: no home-safe pushes, keeps the arrival tests about STATE

// ────────────────────────────────────────────────────────────────────────────
console.log('\n1. arrive → leave → re-arrive within 10 min is a real arrival, not a bounce');
{
  reset(); const T0 = NOW;
  let r = await home('parv', { home: 'parv-gurugram' });
  check('first arrival recorded', r.ok && !r.deduped && val('homeState/parv', 'atHome') === true && val('homeArrivals/parv', 'at') === T0);
  NOW = T0 + 4 * MIN; r = await home('parv', { home: 'parv-gurugram', event: 'leave' });
  check('leave flips home to away', r.left && val('homeState/parv', 'atHome') === false && val('homeArrivals/parv', 'leftAt') === T0 + 4 * MIN);
  NOW = T0 + 7 * MIN; r = await home('parv', { home: 'parv-gurugram' });
  check('re-arrival 7 min later is NOT deduped (the bug)', !r.deduped, JSON.stringify(r));
  check('home is back to true', val('homeState/parv', 'atHome') === true);
  check('arrival time refreshed to the re-arrival', val('homeArrivals/parv', 'at') === T0 + 7 * MIN);
  NOW = T0 + 8 * MIN; r = await home('parv', { home: 'parv-gurugram' });
  check('a genuine bounce (no leave in between) IS still deduped', r.deduped === true);
  check('...and a bounce re-asserts home=true', val('homeState/parv', 'atHome') === true);
}

// ────────────────────────────────────────────────────────────────────────────
console.log('\n2. an unreadable partner record must not clear a real Together');
{
  reset(); const T1 = NOW = NOW + 24 * H;
  store['homeArrivals/riti'] = { at: I(T1 - 1 * H), home: S('parv-gurugram'), leftAt: I(0) };
  store['homeState/together'] = { together: B(true), since: I(T1 - 1 * H), via: S('same-place') };
  failGet['homeArrivals/riti'] = 500;
  const before = patches.length;
  await home('parv', { home: 'parv-gurugram' });
  const togWrites = patches.slice(before).filter(p => p.path === 'homeState/together');
  check('partner GET 500: together NOT written at all', togWrites.length === 0, JSON.stringify(togWrites));
  check('together still true with its original since', val('homeState/together', 'together') === true && val('homeState/together', 'since') === T1 - 1 * H);
  check('the arrival itself still recorded (home=true)', val('homeState/parv', 'atHome') === true);
  delete failGet['homeArrivals/riti']; NOW = T1 + 11 * MIN;
  await home('parv', { home: 'parv-gurugram' });
  check('partner readable again: together recomputed true via same-place', val('homeState/together', 'together') === true && val('homeState/together', 'via') === 'same-place');
  delete store['homeArrivals/riti']; NOW = T1 + 22 * MIN;
  await home('parv', { home: 'parv-gurugram' });
  check('partner has NO record (404): that is "not there", together=false written', val('homeState/together', 'together') === false);
}

// ────────────────────────────────────────────────────────────────────────────
console.log('\n3. /home/override is Parv-only');
{
  reset(); store['homeState/together'] = { together: B(true), since: I(NOW) };
  let r = await override('TOKEN_RITI', { action: 'apart' });
  check("Riti's valid token → 403 notallowed", r.status === 403 && r.j.error === 'notallowed', JSON.stringify(r));
  check('nothing written', val('homeState/together', 'together') === true);
  r = await override('TOKEN_PARV', { action: 'apart' });
  check("Parv's token → 200 and together cleared as manual-revert", r.status === 200 && r.j.ok && val('homeState/together', 'together') === false && val('homeState/together', 'via') === 'manual-revert');
  r = await override('garbage', { action: 'apart' });
  check('bad token → 403 verify', r.status === 403 && r.j.error === 'verify');
}

// ────────────────────────────────────────────────────────────────────────────
console.log("\n4. midnight wish: heartbeat every night, same-day catch-up only on a confirmed gap");
{
  reset();
  const MIDNIGHT = Date.UTC(2026, 3, 19, 18, 30);    // 00:00 IST on 20 Apr 2026 = Riti's birthday
  NOW = MIDNIGHT;
  await cron('30 18 * * *', MIDNIGHT);
  check('midnight: wish pushed to both phones', pushes.length === 2 && /Riti Day/.test(pushes[0].webpush.notification.title), pushes.length);
  check('midnight: sent-marker created', !!store['celebrations/riti-2026']);
  check('midnight: workerHealth/celebration heartbeat written', val('workerHealth/celebration', 'at') === MIDNIGHT);
  const hb = val('workerHealth/celebration', 'at');

  // the */15 tick that coincides with midnight must NOT run the catch-up (race)
  reset(); NOW = MIDNIGHT; gets = [];
  await cron('*/15 * * * *', MIDNIGHT);
  check('*/15 at exactly 18:30 UTC: no celebrations read, no push (race guard)', !gets.some(g => g.startsWith('celebrations/')) && pushes.length === 0, JSON.stringify(gets));

  // marker present → catch-up does nothing, and does not touch the heartbeat
  reset(); store['celebrations/riti-2026'] = { at: I(MIDNIGHT) }; store['workerHealth/celebration'] = { at: I(hb) };
  NOW = MIDNIGHT + 15 * MIN; await cron('*/15 * * * *', NOW);
  check('catch-up, marker present: no push', pushes.length === 0);
  check('catch-up never rewrites the celebration heartbeat', val('workerHealth/celebration', 'at') === hb);

  // marker unreadable (500) → catch-up must NOT send (would repeat every 15 min otherwise)
  reset(); failGet['celebrations/riti-2026'] = 500; NOW = MIDNIGHT + 30 * MIN;
  await cron('*/15 * * * *', NOW);
  check('catch-up, marker GET 500: no push', pushes.length === 0);

  // marker confirmed missing (404) → catch-up fills the gap once
  reset(); NOW = MIDNIGHT + 45 * MIN;
  await cron('*/15 * * * *', NOW);
  check('catch-up, marker 404: wish sent (the gap is filled)', pushes.length === 2);
  check('...and marked, so the next tick is silent', !!store['celebrations/riti-2026']);
  pushes = []; NOW = MIDNIGHT + 60 * MIN; await cron('*/15 * * * *', NOW);
  check('next tick after the catch-up: silent', pushes.length === 0);

  // a normal day: catch-up returns before minting a token; midnight still heartbeats
  reset(); NOW = Date.UTC(2026, 3, 21, 18, 45); const o0 = oauth; gets = [];
  await cron('*/15 * * * *', NOW);
  check('normal day catch-up: no celebrations read', !gets.some(g => g.startsWith('celebrations/')));
  NOW = Date.UTC(2026, 3, 21, 18, 30); await cron('30 18 * * *', NOW);
  check('normal day midnight: heartbeat still written, no push', val('workerHealth/celebration', 'at') === NOW && pushes.length === 0);
}

// ────────────────────────────────────────────────────────────────────────────
console.log('\n5. every cron leaves a heartbeat, before any business early-return');
{
  reset();                                          // settings muteAll:true → cycle + capsule exit right after marking
  NOW = Date.UTC(2026, 8, 12, 3, 30); await cron('30 3 * * *', NOW);
  check('cycle heartbeat written despite muteAll early-return', val('workerHealth/cycle', 'at') === NOW);
  check('capsule heartbeat written despite muteAll early-return', val('workerHealth/capsule', 'at') === NOW);
  reset(); NOW = Date.UTC(2026, 8, 12, 4, 0); await cron('*/15 * * * *', NOW);       // :00 tick, no active flight (404)
  check('flight beat at :00 even with no active flight', val('workerHealth/flight', 'at') === NOW);
  reset(); NOW = Date.UTC(2026, 8, 12, 4, 15); await cron('*/15 * * * *', NOW);
  check('flight beat NOT written at :15 (hourly only, keeps writes cheap)', val('workerHealth/flight', 'at') === undefined);
}

// ────────────────────────────────────────────────────────────────────────────
console.log('\n6. /dev/health: admin only, and it must never leak a token string');
{
  reset();
  let r = await worker.fetch(new Request('https://w/dev/health', { method: 'GET' }), env);
  check('GET is rejected', r.status === 405);
  r = await worker.fetch(new Request('https://w/dev/health', { method: 'POST' }), env);
  check('no token -> 401', r.status === 401);
  let h = await health('TOKEN_RITI');
  check("Riti's valid token -> 403 notallowed (admin only)", h.status === 403 && h.j.error === 'notallowed', JSON.stringify(h.j));
  h = await health('garbage');
  check('bad token -> 403 verify', h.status === 403 && h.j.error === 'verify');

  reset();
  tokenDocs = [tokDoc('parv', '2026-09-12T08:00:00Z'), tokDoc('parv', '2026-09-10T08:00:00Z'), tokDoc('riti', '2026-09-11T08:00:00Z')];
  store['homeArrivals/parv'] = { at: I(NOW - 3 * H), home: S('parv-gurugram'), leftAt: I(0) };
  store['homeArrivals/riti'] = { at: I(NOW - 30 * H), home: S('riti-noida'), leftAt: I(0) };
  h = await health('TOKEN_PARV');
  check("Parv's token -> 200", h.status === 200 && h.j.ok === true, JSON.stringify(h.j).slice(0, 120));
  check('counts push targets per person', h.j.tokens.parv.count === 2 && h.j.tokens.riti.count === 1, JSON.stringify(h.j.tokens));
  check('reports newest/oldest token age', h.j.tokens.parv.newest > h.j.tokens.parv.oldest);
  check('reports last arrival per person', h.j.arrivals.parv.home === 'parv-gurugram' && h.j.arrivals.riti.at === NOW - 30 * H, JSON.stringify(h.j.arrivals));
  check('secrets reported as booleans only', h.j.secrets.serviceAccount === true && h.j.secrets.aerodataboxKey === true && Object.values(h.j.secrets).every(v => typeof v === 'boolean'));

  const raw = await healthRaw('TOKEN_PARV');
  check('NO fcm token string anywhere in the response', raw.indexOf('SECRET-FCM-TOKEN') === -1, raw.slice(0, 100));
  check('the token strings are never even requested (field mask)', /mask\.fieldPaths=person/.test(lastTokenUrl) && /mask\.fieldPaths=updatedAt/.test(lastTokenUrl) && !/token/.test(lastTokenUrl), lastTokenUrl.slice(-90));

  // a person at ZERO tokens is the silent-death case this endpoint exists for
  reset(); tokenDocs = [tokDoc('parv', '2026-09-12T08:00:00Z')];
  h = await health('TOKEN_PARV');
  check('a person with no push target reports count 0', h.j.tokens.riti.count === 0, JSON.stringify(h.j.tokens));

  // unreadable must read as UNKNOWN, never as a fault
  reset(); failGet.deviceTokens = 500;
  h = await health('TOKEN_PARV');
  check('unreadable tokens -> null (unknown), endpoint still ok', h.j.tokens === null && h.j.ok === true);
  reset(); failGet['homeArrivals/riti'] = 500; store['homeArrivals/parv'] = { at: I(NOW), home: S('parv-gurugram') };
  h = await health('TOKEN_PARV');
  check('unreadable arrival -> null, NOT reported as a dead shortcut', h.j.arrivals.riti === null && h.j.arrivals.parv.home === 'parv-gurugram');

  // a missing secret is exactly why pushes or flights would have died
  const envNoKey = Object.assign({}, env, { AERODATABOX_KEY: '' });
  const r2 = await worker.fetch(new Request('https://w/dev/health', { method: 'POST', headers: { Authorization: 'Bearer TOKEN_PARV' } }), envNoKey);
  const j2 = await r2.json();
  check('a missing secret shows as false', j2.secrets.aerodataboxKey === false && j2.secrets.serviceAccount === true);
}

// ────────────────────────────────────────────────────────────────────────────
console.log('\n7. hourly token counts, so the dot can see a dead push target without calling the worker');
{
  reset(); tokenDocs = [tokDoc('parv','2026-09-12T08:00:00Z'), tokDoc('parv','2026-09-11T08:00:00Z'), tokDoc('riti','2026-09-12T07:00:00Z')];
  NOW = Date.UTC(2026, 8, 13, 5, 0);           // an on-the-hour tick
  await cron('*/15 * * * *', NOW);
  check('the hourly beat records a count per person', val('workerHealth/tokens','parv') === 2 && val('workerHealth/tokens','riti') === 1, JSON.stringify(store['workerHealth/tokens']));
  check('and stamps when it did', val('workerHealth/tokens','at') === NOW);
  check('no token STRING is stored anywhere in that doc', JSON.stringify(store['workerHealth/tokens']).indexOf('SECRET-FCM-TOKEN') === -1);

  reset(); tokenDocs = [tokDoc('parv','2026-09-12T08:00:00Z')];   // riti has lost her last device
  NOW = Date.UTC(2026, 8, 13, 6, 0); await cron('*/15 * * * *', NOW);
  check('a person with no device left records 0', val('workerHealth/tokens','riti') === 0 && val('workerHealth/tokens','parv') === 1);

  reset(); NOW = Date.UTC(2026, 8, 13, 6, 15); await cron('*/15 * * * *', NOW);
  check('the off-the-hour ticks do NOT write it (keeps writes cheap)', store['workerHealth/tokens'] === undefined);

  reset(); failGet.deviceTokens = 500; store['workerHealth/tokens'] = { at: I(NOW - 3600000), parv: I(4), riti: I(1) };
  NOW = Date.UTC(2026, 8, 13, 7, 0); await cron('*/15 * * * *', NOW);
  check('UNREADABLE tokens leave the old counts alone (never writes a false zero)', val('workerHealth/tokens','riti') === 1 && val('workerHealth/tokens','parv') === 4, JSON.stringify(store['workerHealth/tokens']));
}

console.log('\n8. the car relay: the bot rides ALONGSIDE the push, and only in the car');
{
  const CAR = (ms) => ({ tgEnabled: B(true), tgDriving: B(true), tgDrivingAt: I(ms) });
  const arrive = () => home('riti', { home: 'riti-noida' });   // riti arrives -> parv is the recipient

  // default OFF: nothing changes for anyone
  reset(); store['settings/app'] = {}; tokenDocs = [tokDoc('parv')];
  NOW = Date.UTC(2026, 8, 20, 6, 0); await arrive();
  check('relay off by default: push sent, Telegram untouched', pushes.length === 1 && tg.length === 0);

  // ON and in the car: BOTH. The push is the everyday one, the bot is the readable one.
  reset(); store['settings/app'] = CAR(Date.UTC(2026, 8, 21, 5, 45)); tokenDocs = [tokDoc('parv')];
  NOW = Date.UTC(2026, 8, 21, 6, 0); const r1 = await arrive();
  check('in the car: the push still goes out', pushes.length === 1, JSON.stringify(r1));
  check('in the car: and the bot goes out too', tg.length === 1);
  check('the reply says the car got a copy', r1.car === true && r1.sent === 1, JSON.stringify(r1));
  check('home uses the HOME bot token', tg[0].token === 'TG-HOME');
  check('the body is a clock time, never the sentence (CarPlay drops it anyway)', /^\d{1,2}:\d{2} (AM|PM)$/.test(tg[0].body.text), tg[0].body.text);
  check('it goes to the configured chat', tg[0].body.chat_id === '974797101');
  check('the outcome is stamped for the dev panel', String(val('workerHealth/telegram','note') || '').indexOf('home: sent') === 0, JSON.stringify(store['workerHealth/telegram']));

  // the heartbeat uses the OTHER bot, same rules
  reset(); store['settings/app'] = CAR(Date.UTC(2026, 8, 22, 5, 45)); tokenDocs = [tokDoc('parv')];
  NOW = Date.UTC(2026, 8, 22, 6, 0); await heart('riti');
  check('heartbeat relays on the HEART bot', tg.length === 1 && tg[0].token === 'TG-HEART');
  check('heartbeat still pushes as well', pushes.length === 1);

  // a Telegram failure costs the car copy, never the notification
  reset(); store['settings/app'] = CAR(Date.UTC(2026, 8, 23, 5, 45)); tokenDocs = [tokDoc('parv')]; tgFail = 502;
  NOW = Date.UTC(2026, 8, 23, 6, 0); const r2 = await arrive();
  check('Telegram down: the push still lands, nothing is lost', pushes.length === 1, JSON.stringify(r2));
  check('and the reply does not claim the car got it', r2.car === false);
  check('and the failure is recorded for the panel', String(val('workerHealth/telegram','note') || '').indexOf('FAILED') > -1, String(val('workerHealth/telegram','note')));

  // a missing secret is just a quiet bot
  reset(); store['settings/app'] = CAR(Date.UTC(2026, 8, 24, 5, 45)); tokenDocs = [tokDoc('parv')];
  const noTok = Object.assign({}, env, { TELEGRAM_BOT_HOME: '' });
  NOW = Date.UTC(2026, 8, 24, 6, 0);
  await worker.fetch(new Request('https://w/automation/home', { method: 'POST', headers: { Authorization: 'Bearer SECRET-RITI', 'Content-Type': 'application/json' }, body: JSON.stringify({ home: 'riti-noida' }) }), noTok);
  check('a missing token costs the car copy, not the push', tg.length === 0 && pushes.length === 1);

  // Riti is never relayed: the bots are named for HER, and they are Parv's phone only
  reset(); store['settings/app'] = CAR(Date.UTC(2026, 8, 25, 5, 45)); tokenDocs = [tokDoc('riti')];
  NOW = Date.UTC(2026, 8, 25, 6, 0); await home('parv', { home: 'parv-gurugram' });
  check('Riti is never relayed, her path is untouched', tg.length === 0 && pushes.length === 1);

  // every existing mute still wins: a muted arrival is muted EVERYWHERE, bot included
  reset(); store['settings/app'] = Object.assign(CAR(Date.UTC(2026, 8, 26, 5, 45)), { muteAll: B(true) }); tokenDocs = [tokDoc('parv')];
  NOW = Date.UTC(2026, 8, 26, 6, 0); await arrive();
  check('muteAll still silences everything, bot included', tg.length === 0 && pushes.length === 0);

  reset(); store['settings/app'] = Object.assign(CAR(Date.UTC(2026, 8, 27, 5, 45)), { n_home_parv: B(false) }); tokenDocs = [tokDoc('parv')];
  NOW = Date.UTC(2026, 8, 27, 6, 0); await arrive();
  check("the recipient's own opt-out still silences the bot too", tg.length === 0 && pushes.length === 0);
}

console.log('\n8b. the IN-APP heart button reaches the car too, not just the Shortcut');
{
  /* The gap this section exists for: on 2026-12-31 Riti tapped the heart in the app while
     Parv was driving. That goes through the site's own push route, which had no relay, so
     the car showed nothing. Section 8 only ever exercised the Shortcut route. */
  const T = Date.UTC(2026, 8, 28, 6, 0);
  const CAR = (extra) => Object.assign({ n_car_parv: B(true), tgDriving: B(true), tgDrivingAt: I(T - 15 * MIN) }, extra || {});
  // the exact body common.js sends from parvritiSendLove
  const inApp = (token, over, e) => {
    const me = token === 'TOKEN_RITI' ? 'riti' : 'parv', to = me === 'riti' ? 'parv' : 'riti';
    const body = Object.assign({ to, title: (me === 'riti' ? 'Riti' : 'Parv') + ' is thinking of you \u{1F497}', body: '',
      url: 'https://parvriti.github.io/index.html?moment=heart&who=' + me, type: 'heart' }, over || {});
    return worker.fetch(new Request('https://w/', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), e || env).then(async r => ({ code: r.status, body: await r.json() }));
  };
  const setup = (settings) => { reset(); NOW = T; store['settings/app'] = settings; };

  setup(CAR()); const a = await inApp('TOKEN_RITI');
  check('in the car: the in-app heart fires the bot', tg.length === 1, 'tg=' + tg.length);
  check('...exactly once, on the HEART bot, to the configured chat', tg.length === 1 && tg[0].token === 'TG-HEART' && tg[0].body.chat_id === '974797101');
  check('...and the push still goes out, unchanged', pushes.length === 1 && pushes[0].webpush.notification.title === BOT_HEART && pushes[0].token === 'tok-parv');
  check('...and the reply and the panel stamp both say so', a.code === 200 && a.body.sent === 1 && a.body.car === true && val('workerHealth/telegram', 'note') === 'heart: sent', JSON.stringify(a));

  setup(CAR({ tgDriving: B(false) })); await inApp('TOKEN_RITI');
  check('out of the car: push only', tg.length === 0 && pushes.length === 1);
  setup(CAR({ tgDrivingAt: I(T - 7 * H) })); await inApp('TOKEN_RITI');
  check('a stale car signal: push only', tg.length === 0 && pushes.length === 1);
  setup(CAR({ n_car_parv: B(false), tgEnabled: B(true) })); await inApp('TOKEN_RITI');
  check('the Settings switch off: push only', tg.length === 0 && pushes.length === 1);

  setup(CAR({ muteAll: B(true) })); await inApp('TOKEN_RITI');
  check('muteAll silences both', tg.length === 0 && pushes.length === 0);
  setup(CAR({ n_heart_parv: B(false) })); await inApp('TOKEN_RITI');
  check("Parv's own heart opt-out silences both", tg.length === 0 && pushes.length === 0);

  setup(CAR()); await inApp('TOKEN_PARV');
  check("Parv's heart to Riti never touches the bot", tg.length === 0 && pushes.length === 1);
  setup(CAR()); await inApp('TOKEN_PARV', { to: 'parv' });
  check('a heart Parv sends to himself is not announced as Riti', tg.length === 0 && pushes.length === 1);
  for (const type of ['openwhen', 'doodle', 'board', 'read', '', undefined]) {
    setup(CAR()); await inApp('TOKEN_RITI', { type, title: 'something else' });
    check('type ' + JSON.stringify(type) + ' is not a heart: push only', tg.length === 0 && pushes.length === 1);
  }
  setup(CAR()); const bad = await inApp('NOT_A_TOKEN');
  check('an unverified caller reaches neither', bad.code === 403 && tg.length === 0 && pushes.length === 0);

  setup(CAR()); tgFail = 502; const f = await inApp('TOKEN_RITI');
  check('Telegram down: the push still lands and the reply is honest', pushes.length === 1 && f.body.ok === true && f.body.car === false);
  check('...and the failure is recorded', String(val('workerHealth/telegram', 'note')).indexOf('heart: FAILED') === 0);
  setup(CAR()); const nt = await inApp('TOKEN_RITI', null, Object.assign({}, env, { TELEGRAM_BOT_HEART: '' }));
  check('a missing bot token costs the car copy, not the push', nt.body.car === false && tg.length === 0 && pushes.length === 1);

  // a phone with no live push token is exactly when the bot matters most
  setup(CAR()); const realFetch = globalThis.fetch;
  globalThis.fetch = (u, o) => String(u) === DOCS + ':runQuery' ? Promise.resolve(resp(200, [{}])) : realFetch(u, o);
  const nd = await inApp('TOKEN_RITI'); globalThis.fetch = realFetch;
  check('no push devices: the car still gets it', nd.body.sent === 0 && nd.body.car === true && tg.length === 1 && pushes.length === 0, JSON.stringify(nd));

  // a hung Telegram must not hold the push back
  setup(CAR()); let release; const gateP = new Promise(r => { release = r; });
  globalThis.fetch = (u, o) => String(u).startsWith('https://api.telegram.org/') ? gateP.then(() => realFetch(u, o)) : realFetch(u, o);
  const slow = inApp('TOKEN_RITI');
  for (let i = 0; i < 50 && !pushes.length; i++) await new Promise(r => setTimeout(r, 10));
  check('a slow Telegram does not delay the push', pushes.length === 1 && tg.length === 0);
  release(); const sl = await slow; globalThis.fetch = realFetch;
  check('...and the bot still lands once Telegram answers', sl.body.car === true && tg.length === 1);
}

console.log('\n9. /widget/status: one read-only line for a Home Screen widget, and it can never send');
{
  const HS = (atHome) => ({ atHome: B(atHome), since: I(Date.UTC(2026, 8, 20, 6, 0)) });

  reset(); store['homeState/riti'] = HS(true);
  const r1 = await widget('W-PARV');
  check('Parv is told about Riti', r1.code === 200 && r1.body.them === 'Riti', JSON.stringify(r1));
  check('home reads as a ready-made line', r1.body.state === 'home' && r1.body.line === 'Riti is home', JSON.stringify(r1.body));
  check('it writes NOTHING, it is a read', patches.length === 0 && pushes.length === 0 && tg.length === 0);
  check('no place or label ever leaves the worker', !/noida|gurugram|home-|label/i.test(JSON.stringify(r1.body)), JSON.stringify(r1.body));

  reset(); store['homeState/riti'] = HS(false);
  const r2 = await widget('W-PARV');
  check('away reads as away', r2.body.state === 'away' && r2.body.line === 'Riti is away');

  reset(); store['homeState/riti'] = HS(true); store['homeState/together'] = { together: B(true), since: I(1) };
  const r3 = await widget('W-PARV');
  check('together wins over home', r3.body.state === 'together' && r3.body.line === "You're together", JSON.stringify(r3.body));

  reset(); store['homeState/parv'] = HS(true);
  const r4 = await widget('W-RITI');
  check('the same endpoint answers Riti about Parv', r4.body.them === 'Parv' && r4.body.line === 'Parv is home', JSON.stringify(r4.body));

  reset();
  check('no key is 401', (await widget(null)).code === 401);
  check('a wrong key is 401', (await widget('nope')).code === 401);
  check('a HOME secret is NOT a widget key, so a widget can never send', (await widget('SECRET-PARV')).code === 401);

  reset(); store['homeState/riti'] = HS(true);
  const noSecret = Object.assign({}, env, { WIDGET_SECRET_PARV: '', WIDGET_SECRET_RITI: '' });
  check('with no widget secret set the endpoint stays shut', (await widget('W-PARV', noSecret)).code === 401);
  check('and an empty key cannot walk through an unset secret', (await widget('', noSecret)).code === 401);

  reset();   // no homeState doc at all: a first run, before anyone has arrived anywhere
  const r5 = await widget('W-PARV');
  check('a missing doc degrades to away, it never throws', r5.code === 200 && r5.body.state === 'away', JSON.stringify(r5));
}

console.log('\n10. the car gate: the bot only takes over while Parv is actually in the car');
{
  const arrive = () => home('riti', { home: 'riti-noida' });
  const H = 3600000;

  // never reported: behaves exactly as before the gate existed, so forgetting to
  // wire up the Shortcuts can never silently kill the relay
  reset(); store['settings/app'] = { tgEnabled: B(true) }; tokenDocs = [tokDoc('parv')];
  NOW = Date.UTC(2026, 8, 20, 6, 0); await arrive();
  check('no car signal ever: push only, the bot stays out of it', pushes.length === 1 && tg.length === 0);

  // in the car
  reset(); store['settings/app'] = { tgEnabled: B(true), tgDriving: B(true), tgDrivingAt: I(Date.UTC(2026, 8, 21, 5, 30)) };
  tokenDocs = [tokDoc('parv')]; NOW = Date.UTC(2026, 8, 21, 6, 0); await arrive();
  check('in the car: both, the push to read later and the bot to read now', tg.length === 1 && pushes.length === 1);

  // out of the car: this is the whole point, he gets the real push back
  reset(); store['settings/app'] = { tgEnabled: B(true), tgDriving: B(false), tgDrivingAt: I(Date.UTC(2026, 8, 22, 5, 30)) };
  tokenDocs = [tokDoc('parv')]; NOW = Date.UTC(2026, 8, 22, 6, 0); await arrive();
  check('out of the car: a normal push, and the bot stays quiet', pushes.length === 1 && tg.length === 0);

  // a disconnect that never fired must not pin him to Telegram forever
  reset(); store['settings/app'] = { tgEnabled: B(true), tgDriving: B(true), tgDrivingAt: I(Date.UTC(2026, 8, 23, 6, 0) - 7 * H) };
  tokenDocs = [tokDoc('parv')]; NOW = Date.UTC(2026, 8, 23, 6, 0); await arrive();
  check('a stale "in the car" expires back to a push', pushes.length === 1 && tg.length === 0);

  reset(); store['settings/app'] = { tgEnabled: B(true), tgDriving: B(true), tgDrivingAt: I(Date.UTC(2026, 8, 24, 6, 0) - 5 * H) };
  tokenDocs = [tokDoc('parv')]; NOW = Date.UTC(2026, 8, 24, 6, 0); await arrive();
  check('a long drive inside the window still relays', tg.length === 1 && pushes.length === 1);

  // the heartbeat obeys the same gate
  reset(); store['settings/app'] = { tgEnabled: B(true), tgDriving: B(false), tgDrivingAt: I(Date.UTC(2026, 8, 25, 5, 0)) };
  tokenDocs = [tokDoc('parv')]; NOW = Date.UTC(2026, 8, 25, 6, 0); await heart('riti');
  check('the heartbeat obeys the car gate too', pushes.length === 1 && tg.length === 0);

  // the endpoint
  reset(); NOW = Date.UTC(2026, 8, 26, 6, 0);
  const on = await driving('parv', { driving: true, source: 'carplay' });
  check('CarPlay connect is accepted', on.code === 200 && on.body.driving === true, JSON.stringify(on));
  check('and it records both fields', val('settings/app', 'tgDriving') === true && val('settings/app', 'tgDrivingAt') === NOW, JSON.stringify(store['settings/app']));
  check('it never sends anything, it only flips a flag', pushes.length === 0 && tg.length === 0);

  reset(); NOW = Date.UTC(2026, 8, 27, 6, 0);
  const off = await driving('parv', { driving: false, source: 'carplay' });
  check('disconnect is accepted', off.code === 200 && off.body.driving === false);
  check('and records the "out" with its time', val('settings/app', 'tgDriving') === false && val('settings/app', 'tgDrivingAt') === NOW);

  reset();
  check("Riti's key cannot drive Parv's car", (await driving('riti', { driving: true })).code === 401);
  check('GET is refused', (await driving('parv', null, 'GET')).code === 405);
  check('a missing body is not a crash', [200, 400].indexOf((await driving('parv', {})).code) > -1);
  check('an empty body reads as NOT driving, the safe way round', val('settings/app', 'tgDriving') === false);
}

console.log('\n11. /dev/health knows who the bots currently ARE (the name IS the notification)');
{
  reset(); tokenDocs = [tokDoc('parv')];
  let h = await health('TOKEN_PARV');
  check('both bots report ok when named correctly', h.j.bots.home.state === 'ok' && h.j.bots.heart.state === 'ok', JSON.stringify(h.j.bots));
  check('and it reports the name it actually saw', h.j.bots.home.name === BOT_HOME && h.j.bots.heart.name === BOT_HEART);
  check('the expected name comes from the SAME constant that titles the push', h.j.bots.home.expected === BOT_HOME && h.j.bots.heart.expected === BOT_HEART);
  check('no bot TOKEN is ever in the reply', (await healthRaw('TOKEN_PARV')).indexOf('TG-HOME') === -1);

  // renamed in BotFather: the car would silently show the wrong sentence
  reset(); tokenDocs = [tokDoc('parv')]; tgNames['TG-HEART'] = 'Riti thinks of u';
  h = await health('TOKEN_PARV');
  check('a renamed bot is caught', h.j.bots.heart.state === 'renamed' && h.j.bots.heart.name === 'Riti thinks of u', JSON.stringify(h.j.bots.heart));
  check('and the other bot is unaffected', h.j.bots.home.state === 'ok');

  // revoked token: the car gets nothing, and the push path is untouched
  reset(); tokenDocs = [tokDoc('parv')]; tgMeFail['TG-HOME'] = 401;
  h = await health('TOKEN_PARV');
  check('a revoked token is caught', h.j.bots.home.state === 'revoked', JSON.stringify(h.j.bots.home));

  // Telegram down must read as UNKNOWN, never as "your bot is broken"
  reset(); tokenDocs = [tokDoc('parv')]; tgMeFail['TG-HEART'] = 500;
  h = await health('TOKEN_PARV');
  check('Telegram being down reads as unknown, not as a fault', h.j.bots.heart.state === 'unknown', JSON.stringify(h.j.bots.heart));
  check('and /dev/health itself still succeeds', h.status === 200 && h.j.ok === true);

  // an unset secret
  reset(); tokenDocs = [tokDoc('parv')];
  const envNoBot = Object.assign({}, env, { TELEGRAM_BOT_HOME: '' });
  const r = await worker.fetch(new Request('https://w/dev/health', { method: 'POST', headers: { Authorization: 'Bearer TOKEN_PARV' } }), envNoBot);
  const j = await r.json();
  check('a missing bot token reports nosecret', j.bots.home.state === 'nosecret', JSON.stringify(j.bots.home));
  check('and the secrets block shows it as false', j.secrets.telegramBotHome === false && j.secrets.telegramBotHeart === true);
  check('the three new secrets are all reported', 'telegramBotHome' in j.secrets && 'telegramBotHeart' in j.secrets && 'telegramChatParv' in j.secrets);
}

console.log('\n12. the car switch moved to Settings as n_car_parv, with no window where it is off');
{
  const inCar = { tgDriving: B(true), tgDrivingAt: I(Date.UTC(2026, 8, 21, 5, 30)) };
  const arrive = async (fields) => {
    reset(); store['settings/app'] = Object.assign({}, inCar, fields); tokenDocs = [tokDoc('parv')];
    NOW = Date.UTC(2026, 8, 21, 6, 0);
    await home('riti', { home: 'riti-noida' });
    return { push: pushes.length, car: tg.length };
  };

  let r = await arrive({});
  check('neither field set: no relay, and the push still goes', r.car === 0 && r.push === 1, JSON.stringify(r));

  // THE migration case: deployed worker, cell never tapped, live value is the old one
  r = await arrive({ tgEnabled: B(true) });
  check('old tgEnabled:true alone still relays (no gap at deploy)', r.car === 1 && r.push === 1, JSON.stringify(r));

  r = await arrive({ tgEnabled: B(false) });
  check('old tgEnabled:false alone does not relay', r.car === 0 && r.push === 1, JSON.stringify(r));

  r = await arrive({ n_car_parv: B(true) });
  check('the new key alone relays', r.car === 1 && r.push === 1, JSON.stringify(r));

  // presence beats truthiness: turning the new cell OFF must win over a stale old value
  r = await arrive({ n_car_parv: B(false), tgEnabled: B(true) });
  check('new OFF beats a stale old ON', r.car === 0 && r.push === 1, JSON.stringify(r));

  r = await arrive({ n_car_parv: B(true), tgEnabled: B(false) });
  check('new ON beats a stale old OFF', r.car === 1 && r.push === 1, JSON.stringify(r));

  // and the heartbeat path reads the same way (two separate parsers in the worker)
  reset(); store['settings/app'] = Object.assign({ n_car_parv: B(false), tgEnabled: B(true) }, inCar);
  tokenDocs = [tokDoc('parv')]; NOW = Date.UTC(2026, 8, 21, 6, 0);
  await heart('riti');
  check('the heartbeat path honours the new key too', tg.length === 0 && pushes.length === 1, 'tg=' + tg.length + ' push=' + pushes.length);
}

Date.now = realNow;
console.log('\n───────────────\nPASS ' + pass + '  FAIL ' + fail);
process.exit(fail ? 1 : 0);
