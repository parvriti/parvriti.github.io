# Push notifications — setup

The site is fully built for push. It stays dormant until two values are filled
in (`FCM_VAPID_KEY` and `PUSH_ENDPOINT` in `js/common.js`). Do the steps below,
send the two values back, and it goes live.

## Step 1 — Web Push key (VAPID)

1. Firebase console → the **parvriti** project → **Project settings** (gear) →
   **Cloud Messaging** tab.
2. Under **Web Push certificates**, click **Generate key pair**.
3. Copy the key string it shows. That is the `FCM_VAPID_KEY`.

## Step 2 — Service account (for the Worker)

1. Firebase console → **Project settings** → **Service accounts** tab.
2. Click **Generate new private key** → confirm. A `.json` file downloads.
3. Keep it safe. You will paste its contents into the Worker as a secret. Do
   **not** commit it to the repo.

## Step 3 — Deploy the Cloudflare Worker

Easiest is the dashboard (no tools to install):

1. Make a free account at <https://dash.cloudflare.com> → **Workers & Pages** →
   **Create** → **Create Worker**. Give it a name (e.g. `parvriti-push`) and
   **Deploy** the starter.
2. **Edit code** → delete the starter → paste the entire contents of
   [`worker.js`](worker.js) → **Deploy**.
3. Worker → **Settings** → **Variables and Secrets**:
   - Add **Secret** named `SERVICE_ACCOUNT`, value = the *entire text* of the
     service-account JSON from Step 2.
   - Add **Variable** named `FIREBASE_API_KEY`, value =
     `AIzaSyBW_EMfKIkIJDNSMPUp6UeHOGtIdv26Wpk` (the public web key).
   - **Deploy** again so they take effect.
4. Copy the Worker URL (looks like
   `https://parvriti-push.<your-subdomain>.workers.dev`). That is the
   `PUSH_ENDPOINT`.

(If you prefer the CLI: `npm i -g wrangler`, `wrangler deploy worker.js`,
`wrangler secret put SERVICE_ACCOUNT`, and set the var in the dashboard.)

## Step 4 — Firestore rules

Add a rule so each phone can save its own push token. Publish this alongside
the existing rules (Firestore → Rules):

```
match /deviceTokens/{doc} {
  // only the worker (service account) reads these; a client just registers ITS OWN token
  function myPerson() { return request.auth.token.email == 'aritika2000@gmail.com' ? 'riti' : 'parv'; }
  allow read:           if false;
  allow create, update: if ok() && request.resource.data.person == myPerson();
  allow delete:         if ok() && resource.data.person == myPerson();
}
```

(where `ok()` is the same allow-list function guarding `notes` / `presence` /
`pings`.)

## Step 5 — send the two values back

Send me the `FCM_VAPID_KEY` (Step 1) and the `PUSH_ENDPOINT` URL (Step 3).
I paste them into `js/common.js`, bump the version, and deploy. Then each of you,
once on the **installed** app, taps **Turn on** on the little prompt, and pushes
start landing on the lock screen even when the app is closed.

Notes:
- iOS only allows web push from the app **added to the Home Screen** (iOS 16.4+).
  Install it first, open it from the icon, then turn on notifications.
- Nothing here can be triggered by strangers: the Worker checks that the caller
  is one of the three signed-in accounts before it sends anything.

## Widget status (GET /widget/status)

The one read a Home Screen widget needs, and the only way to get it without a
Firebase sign-in: a widget host (Scriptable, a Claude widget, a Shortcut) cannot
mint a Firebase token, and `/homeState` is read-gated to the two of us.

```
GET /widget/status
Authorization: Bearer <WIDGET_SECRET_PARV | WIDGET_SECRET_RITI>

{ "ok": true, "state": "home", "line": "Riti is home", "them": "Riti",
  "since": 1758348000000, "at": 1766745600000 }
```

`state` is `home`, `away` or `together`, and `line` is the sentence to draw, so
the widget needs no logic of its own. Riti's key gets the same shape about Parv.

**Its own secret, on purpose.** `HOME_SECRET_*` can write an arrival and fire a
notification at the other person. A widget's token sits in a widget's source on a
phone, so it must never be able to SEND anything. A leaked widget key reveals one
true/false and nothing more: no place, no home label, no arrival history.

Neither secret is set yet, so the endpoint answers 401 to everything. It stays shut
until there is a widget to point at it:

```
npx wrangler secret put WIDGET_SECRET_PARV
```

## The car relay (Telegram to CarPlay)

CarPlay shows a notification's SENDER but never its body. Apple's CarPlay
Developer Guide (2026-10-13, p28): "notifications must only include information
such as the sender and group name in the title and subtitle. The contents of the
message must never be shown in CarPlay." A PWA can never be a CarPlay app, so our
own FCM pushes are unreadable in the car no matter what they say.

So the sentence travels as the SENDER. A Telegram bot NAMED "Riti got home safe"
puts exactly that on the car screen, in the one field Apple permits. Verified on
the real head unit on 2026-12-26: the bot name rendered in full, and the body was
stripped. That is also why there is ONE BOT PER SENTENCE. The body can never
carry content, so a second sentence needs a second bot.

**Parv only.** Riti's path never reaches the relay.

### Secrets

| name | what |
|------|------|
| `TELEGRAM_BOT_HOME` | token of the bot NAMED `Riti got home safe 🏡` |
| `TELEGRAM_BOT_HEART` | token of the bot NAMED `Riti is thinking of you 💗` |
| `TELEGRAM_CHAT_PARV` | Parv's Telegram chat id, the relay's only recipient |

All three are encrypted secrets (`wrangler secret put <NAME>`), never `[vars]`:
`wrangler.toml` is committed to a PUBLIC repo. Locally they live in `.dev.vars`.

A bot cannot open a conversation, so Parv must press **Start** on each bot once
or Telegram refuses every send.

### The switch, and the car gate

The push is the everyday channel and ALWAYS goes out. The bot is the car's channel
and rides alongside it, only while the car is connected. CarPlay will not show a web
push at all, so this is additive, not a replacement.

The Developer panel has a **Car notifications** card. It writes `tgEnabled` to
`settings/app`, which the published rules already gate to Parv alone, so this
feature needed no rules change. The worker reads it in both `getHomeCfg()` and
`getNotif()`:

| `tgEnabled` | car connected | result |
|---|---|---|
| off (default) | any | push only |
| on | no | push only |
| on | yes | push AND a bot message |

Three routes reach the relay: `/automation/home`, `/automation/heartbeat` (the
Shortcut heart) and the site's own push route when `type` is `heart` and the verified
caller is Riti (the heart button in the app). That last one was missing until
2026-12-31, so an in-app heart never showed in the car.

The bot sits AFTER every mute rule, so `muteAll`, `n_home_parv`, the apart/evening
rules and one-per-day all still win: a muted arrival is muted everywhere.

### Telling the Worker you are in the car

```
POST /automation/driving
Authorization: Bearer <HOME_SECRET_PARV>
{ "driving": true, "source": "carplay" }
```

Two iPhone Personal Automations on Parv's phone, both set to **Run Immediately**
with **Notify When Run** off:

| Shortcuts automation | body |
|---|---|
| CarPlay > Connects | `{"driving": true, "source": "carplay"}` |
| CarPlay > Disconnects | `{"driving": false, "source": "carplay"}` |

Use "Get Contents of URL", method POST, Request Body JSON, plus the Authorization
header. It reuses `HOME_SECRET_PARV` because the Shortcut already holds it and this
endpoint can only flip a boolean about Parv; it can send nobody a notification.
Riti's key is refused.

If the car connects over Bluetooth without CarPlay, add the same pair on the
Bluetooth trigger for the car's device.

**It fails toward the push.** `tgDriving` carries a timestamp and expires after six
hours, so a disconnect automation that never ran costs you a quiet bot, never a
missed notification. No car signal at all means no bot, which is why the panel says
"no car signal yet" rather than just "on".

Every outcome is stamped into `workerHealth/telegram` (`at`, `note`), which the
panel reads. `CRON_MAX` in `common.js` is an explicit id allowlist, so this doc is
never mistaken for a late cron.

### It fails safe, never silent

A missing token, an unconfigured chat id, a Telegram outage or any non-200 all
fall straight back to the FCM push, and the fallback is recorded in the note. The
relay can degrade to the old behaviour; it can never swallow a notification.

## Got Home Safe (POST /automation/home)

Called by the iPhone "Arrive" automations (Shortcuts), not the website. Auth is
a per-person secret in the `Authorization: Bearer <secret>` header, and WHO
arrived is decided only by which secret matched (never a body field), so it
cannot be spoofed. Riti's secret notifies Parv; Parv's notifies Riti. The
Shortcut also sends a coarse `{"home":"<label>"}` (never coordinates) used only for
the together-check; it is never in the notification. Labels are PREFIXED with whose
home it is, and each person may only send their own allowed set:

| sender | allowed `home` labels |
|--------|----------------------|
| Riti (`HOME_SECRET_RITI`) | `riti-noida` · `riti-gurugram` · `parv-gurugram` · `parv-rohtak` |
| Parv (`HOME_SECRET_PARV`) | `parv-gurugram` · `parv-rohtak` · `riti-noida` |

> **Use the exact prefixed label.** Anything else (a bare `gurugram`, a typo, an
> empty field) is DROPPED to `''`: the "got home safe" push still goes out, so the
> automation LOOKS fine, but the Worker no longer knows where you are and can never
> say "Together". A bare label cost us an afternoon of debugging once. `wrangler tail`
> prints the verdict for every call, e.g.
> `RX /automation/home: person=parv event=arrive home="gurugram" (DROPPED: not in parv's allowed homes)`.

**Behaviour (default: apart-aware, one per day).** Read live from `settings/app`
so the admin Settings page can retune it with no redeploy:

- `hsRule` — `apart` (default) · `always` · `evening` · `off`
- `hsOnePerDay` (bool, default true) — at most the first arrival per IST day
- `hsAfterHour` (int, default 18) — cutoff hour for the `evening` rule

  (The `apart` rule stays silent when the arrival puts you *together* — that is
  computed from the live arrival records, not a tunable window: same home label
  with the partner still there within a 7-day self-heal, OR both arriving within
  ~6 min of each other. The old `hsTogetherHrs` setting fed nothing and was
  removed.)
- `hsHomeRitiNoida` / `hsHomeRitiGurugram` / `hsHomeParvRohtak` /
  `hsHomeParvGurugram` (bool) — per-home mutes

State lives in `homeArrivals/<person>` = `{ at, home, sentDay, leftAt }`, never any
coordinates. A 10-minute `DEDUP_MS` swallows geofence double-fires, EXCEPT
when a real Leave happened since the last arrival (`leftAt > at`): stepping out and
coming back inside 10 minutes is a genuine arrival, not a bounce, so it re-arms
"home" and recomputes Together. The app reads only `homeState/<person>` =
`{ atHome, since }` and the shared `homeState/together`; both are worker-written
and read-only to the two of you.

Add two secrets and redeploy:

    wrangler secret put HOME_SECRET_RITI
    wrangler secret put HOME_SECRET_PARV

(or Cloudflare dashboard -> Worker -> Settings -> Variables and Secrets -> add as
encrypted Secrets, then Deploy.)

### The iPhone automations (an Arrive AND a Leave per home)

Settings app -> **Shortcuts** -> **Automation** -> **+** -> **Arrive** (or
**Leave**). Pick the address, **When Arriving** / **When I Leave**, **Run
Immediately** (turn OFF "Notify When Run"), Next -> **New Blank Automation** ->
add one action **Get Contents of URL**:

- URL `https://parvriti-push.parvbajaj2000.workers.dev/automation/home`
- (expand ▸) Method **POST**
- Headers: **Authorization** = `Bearer <that person's secret>`
- Request Body **JSON**:
  - `home` (Text) = the exact prefixed label from the table below
  - `event` (Text) = `leave`, **only on the Leave automations**. Arrive
    automations omit it entirely (the Worker defaults to `arrive`).

| Arrive at | secret | `home` | also build a Leave |
|-----------|--------|--------|-----|
| Riti → her Noida home    | `HOME_SECRET_RITI` | `riti-noida`     | yes |
| Riti → her Gurugram home | `HOME_SECRET_RITI` | `riti-gurugram`  | yes |
| Riti → Parv's Gurugram   | `HOME_SECRET_RITI` | `parv-gurugram`  | yes |
| Riti → Parv's Rohtak     | `HOME_SECRET_RITI` | `parv-rohtak`    | yes |
| Parv → his Gurugram home | `HOME_SECRET_PARV` | `parv-gurugram`  | yes |
| Parv → his Rohtak home   | `HOME_SECRET_PARV` | `parv-rohtak`    | yes |
| Parv → Riti's Noida      | `HOME_SECRET_PARV` | `riti-noida`     | yes |

A Leave is silent (no push). It only flips the home/away line, stamps `leftAt`,
and ends "Together". Without the Leave automations the line self-heals only after
7 days, so build both halves for every home.

The exact street addresses live only in each phone's own trigger; the Worker never
receives or stores them.
