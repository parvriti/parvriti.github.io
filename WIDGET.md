# Home Screen widget: the hook is already in the Worker

Read this file first. Everything on the server side is built, tested and deployed.
Building the widget is two commands and one screen of code.

Status: hook SHIPPED 2026-12-26. Widget NOT built yet. Endpoint is shut (401) until
a secret is set, on purpose.

## What the widget shows

One line, three states:

| state | line |
|---|---|
| `together` | You're together |
| `home` | Riti is home |
| `away` | Riti is away |

The Worker decides which, and hands back the finished sentence. The widget draws
`line` and needs no logic of its own.

## The endpoint

```
GET https://parvriti-push.parvbajaj2000.workers.dev/widget/status
Authorization: Bearer <WIDGET_SECRET_PARV>

200 {
  "ok": true,
  "state": "home",             // "home" | "away" | "together"
  "line": "Riti is home",      // the sentence to draw
  "them": "Riti",              // the other person's name
  "since": 1758348000000,      // ms when that state began, or null
  "at": 1766745600000          // server time, for a staleness check
}
401 { "error": "unauthorized" }
```

Riti's key (`WIDGET_SECRET_RITI`) returns the same shape about Parv, so one widget
build serves both phones.

## Turning it on (do this when you build the widget)

```
cd push-worker
openssl rand -base64 24 | tr -d '\n' | npx wrangler secret put WIDGET_SECRET_PARV
```

Keep a copy of that value: it goes in the widget's source. Do the same for
`WIDGET_SECRET_RITI` only if Riti gets a widget too. No deploy is needed, secrets
take effect immediately. To shut it off again: `npx wrangler secret delete WIDGET_SECRET_PARV`.

## Why it has its own secret

`HOME_SECRET_PARV` and `HOME_SECRET_RITI` can WRITE an arrival, which fires a
notification at the other person. A widget's token lives in a widget's source on a
phone and is far easier to leak than a Shortcut's. So the widget key is separate and
read-only: the worst a leaked widget key can do is reveal one true/false.

The reply carries no place, no home label and no arrival history, so a leaked key
cannot map anyone's movements. Keep it that way if you extend the endpoint.

## Where the data actually comes from

`homeState/riti`, `homeState/parv` and `homeState/together` in Firestore. The Worker
is the only writer; the app has a read-only rule on them.

They change when:
- an Arrive or Leave Shortcut hits `/automation/home` (see the README for the 7 automations)
- the dev panel's Home card calls `/home/override` (manual fix for a mislabeled geofence)

So `since` can be hours old, and that is normal, not a bug. If you want the widget to
show age, use `since`; if you want to detect a dead pipeline, compare `at` against
`workerHealth` in the dev panel instead. Never show a countdown off `since`.

If no `homeState` doc exists yet (first run), the endpoint returns `away` rather than
throwing. A widget that says the wrong thing beats a widget that says nothing.

## Which widget host

A Claude widget (the iphone-widget-builder skill) is the fastest route: it is a Home
and Lock Screen widget, it can `fetch()`, and its code holds the secret. Add
`parvriti-push.parvbajaj2000.workers.dev` to `hosts` in widget.json.

Note the skill's own rule: with `claude.ask` or a `feed`, a fetch may carry no token
field. This widget uses neither, and the token goes in a header, not the URL, so it
is fine. Do not switch this widget to `claude.ask` without rethinking the auth.

Scriptable is the alternative if you ever want a native-looking widget or the
CarPlay Dashboard. CarPlay widgets need a real app's widget extension with
`.systemSmall` support (iOS 26+); we do not control whether the Claude app offers
one. Do not promise CarPlay from this endpoint. The car is already solved by the
Telegram relay, see the push-worker README.

## Widget sketch

```js
widget = {
  layout: 2,
  refreshMinutes: 15,
  initialState: { line: '', state: '', at: 0 },
  async load(ctx) {
    const r = await fetch('https://parvriti-push.parvbajaj2000.workers.dev/widget/status',
      { headers: { Authorization: 'Bearer ' + KEY } });
    if (!r.ok) throw new Error('status ' + r.status);   // keeps the last good state
    const d = await r.json();
    ctx.state.line = d.line; ctx.state.state = d.state; ctx.state.at = d.at;
  },
  render(ctx) { /* one line, colour by ctx.state.state */ }
};
```

Let `load()` throw on a bad status. The host keeps the last good state and says so,
which is the right behaviour here: a stale "Riti is home" is better than a blank card.

## Files

- `push-worker/worker.js` - `handleWidgetStatus()` and `getHomeState()`, plus the route in `fetch()`
- `push-worker/README.md` - the "Widget status" section
- `tests/worker.test.mjs` - section 9, 13 assertions covering auth, the three states, both people, a missing doc, and that it never writes

Run `node tests/worker.test.mjs` after any change to it.
