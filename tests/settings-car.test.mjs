/* The car-relay row in the Settings notification matrix. It is the first cell that is
   permanently OFF rather than permanently on, the first whose _riti key Riti may NOT
   edit, and it carries a switch that used to live under another name. Each of those is
   a way to get it silently wrong, so each is asserted here. */
import fs from 'fs';
import { JSDOM } from 'jsdom';
const R = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const js = fs.readFileSync(R + '/js/settings.js', 'utf8');
const html = fs.readFileSync(R + '/settings.html', 'utf8');
const body = html.match(/<body[^>]*>([\s\S]*)<\/body>/)[1].replace(/<script[\s\S]*?<\/script>/g, '');
let pass = 0, fail = 0;
const check = (n, ok, x) => { ok ? pass++ : fail++; console.log((ok ? '  ✓ ' : '  ✗ FAIL ') + n + (ok || !x ? '' : '  [' + x + ']')); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const SAVE_DEBOUNCE = 260;   // settings.js save() coalesces writes; every wait must clear it

async function panel(person, stored) {
  const stub = `
    window.__writes = []; window.__toasts = [];
    var STORED = ${JSON.stringify(stored)};
    window.firebase = { firestore: function () { return { collection: function () { return {
      doc: function () { return {
        get: function () { return Promise.resolve({ exists: true, data: function () { return STORED; } }); },
        set: function (p) { window.__writes.push(p); return Promise.resolve(); }
      }; } }; } }; } };
    window.__parvritiUser = { person: ${JSON.stringify(person)}, email: 'x@y.z' };
    window.__parvritiAuthed = true;
  `;
  const dom = new JSDOM('<!doctype html><html><body>' + body + '</body></html>',
    { runScripts: 'dangerously', url: 'https://x.test/settings.html', pretendToBeVisual: true });
  const w = dom.window;
  w.eval(stub);
  // settings.js toasts through a helper that may touch nodes we do not have; capture it
  w.eval('window.__origAlert = window.alert; window.alert = function (m) { window.__toasts.push(m); };');
  w.eval(js);
  await sleep(60);
  return w;
}
const cell = (w, k) => w.document.querySelector('[data-key="' + k + '"]');

console.log('\n1. the row exists and is shaped like every other matrix row');
{
  const row = html.match(/data-key="n_car_riti"[^>]*>/);
  check('n_car_riti cell is present', !!row);
  check('n_car_parv cell is present', /data-key="n_car_parv"/.test(html));
  check('Riti\u2019s cell is .na, not .locked (locked would force it ON)', /class="mx-cell na" data-key="n_car_riti"/.test(html));
  check('and carries its own reason as data-why', /data-key="n_car_riti" data-why="[^"]+"/.test(html));
  check('Parv\u2019s cell is a normal editable cell', /class="mx-cell" data-key="n_car_parv"/.test(html));
  check('the row sits inside the notifications matrix', html.indexOf('data-key="n_car_parv"') > html.indexOf('id="notifCard"')
    && html.indexOf('data-key="n_car_parv"') < html.indexOf('id="flightCard"'));
}

console.log('\n2. Parv sees a working switch; Riti\u2019s cell is permanently off');
{
  const w = await panel('parv', { v_settings_riti: true, n_car_parv: true });
  check('Parv\u2019s cell reflects the stored value', cell(w, 'n_car_parv').getAttribute('aria-checked') === 'true');
  check('Riti\u2019s cell is OFF even though nothing stored says so', cell(w, 'n_car_riti').getAttribute('aria-checked') === 'false');
  check('and it is not marked read-only for Parv, it is marked na', !cell(w, 'n_car_riti').classList.contains('ro'));

  cell(w, 'n_car_parv').dispatchEvent(new w.Event('click', { bubbles: true }));
  await sleep(400);
  const wrote = w.__writes.filter(p => 'n_car_parv' in p);
  check('tapping Parv\u2019s cell writes n_car_parv', wrote.length === 1 && wrote[0].n_car_parv === false, JSON.stringify(w.__writes));
  check('and writes NOTHING else (tgEnabled is left alone)', Object.keys(wrote[0]).length === 1, JSON.stringify(wrote[0]));

  const before = w.__writes.length;
  cell(w, 'n_car_riti').dispatchEvent(new w.Event('click', { bubbles: true }));
  await sleep(400);
  check('tapping Riti\u2019s cell writes nothing at all', w.__writes.length === before, JSON.stringify(w.__writes.slice(before)));
  check('and it stays off', cell(w, 'n_car_riti').getAttribute('aria-checked') === 'false');
}

console.log('\n3. Riti cannot flip it either, even though the key ends in _riti');
{
  const w = await panel('riti', { v_settings_riti: true, n_car_parv: true });
  const mine = cell(w, 'n_car_riti');
  check('her own car cell is still not editable', mine.classList.contains('na') && !mine.classList.contains('ro'));
  const before = w.__writes.length;
  mine.dispatchEvent(new w.Event('click', { bubbles: true }));
  await sleep(400);
  check('tapping it writes nothing', w.__writes.length === before, JSON.stringify(w.__writes.slice(before)));
  check('Parv\u2019s car cell shows greyed read-only to her', cell(w, 'n_car_parv').classList.contains('ro'));
  const b2 = w.__writes.length;
  cell(w, 'n_car_parv').dispatchEvent(new w.Event('click', { bubbles: true }));
  await sleep(400);
  check('and she cannot flip Parv\u2019s either', w.__writes.length === b2);
}

console.log('\n4. the old switch still shows through until the new cell is written once');
{
  let w = await panel('parv', { v_settings_riti: true, tgEnabled: true });
  check('tgEnabled:true with no n_car_parv shows ON (matches what the car does)',
    cell(w, 'n_car_parv').getAttribute('aria-checked') === 'true');

  w = await panel('parv', { v_settings_riti: true, tgEnabled: false });
  check('tgEnabled:false shows OFF', cell(w, 'n_car_parv').getAttribute('aria-checked') === 'false');

  w = await panel('parv', { v_settings_riti: true, tgEnabled: true, n_car_parv: false });
  check('once the new cell exists it wins over the old one',
    cell(w, 'n_car_parv').getAttribute('aria-checked') === 'false');

  w = await panel('parv', { v_settings_riti: true });
  check('neither stored: OFF', cell(w, 'n_car_parv').getAttribute('aria-checked') === 'false');
}

console.log('\nPASS ' + pass + '  FAIL ' + fail);
process.exit(fail ? 1 : 0);
