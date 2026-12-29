# Running Afterbell

For whoever installs it, keeps it running and gets the message when it breaks. What the product does is in
the [README](../README.md).

## Install and start

Needs Node 22.12 or newer.

```bash
npm ci
cp .env.example .env && chmod 600 .env     # runs as it is: simulated hedges, no accounts, no keys
npm run build
NODE_ENV=production npm start
```

On Windows PowerShell the last line is two: `$env:NODE_ENV="production"`, then `npm start`.

`npm run dev` runs the same app from source with readable logs. Only one copy can run per port and database: a second
one stops with "the dashboard can't start".

Settings are read from `.env` at startup, so restart after changing it. Limits, pause and the protection mode are kept
in the database and survive a restart. So does the record of which gap alerts and reopening reports went out.

## Is it working?

`GET /healthz` answers 200 when everything works and 503 when something has been broken for 10 minutes:

```json
{ "ok": false, "parts": { "checks": "ok", "protection": "ok", "prices": "broken", "closes": "ok" } }
```

| Part | What it covers |
| --- | --- |
| `checks` | The regular look at every holding |
| `protection` | Proposing, opening and closing hedges |
| `prices` | Live xStock prices from Jupiter |
| `closes` | Stock prices from Yahoo Finance |
| `broker` | Reading brokerage accounts (every `BROKERAGE_SYNC_MINUTES`) |
| `notifications` | Sending notifications to browsers |

`failing` means it failed on the last try and may fix itself. A part appears once it has been used.

The owner gets a message when a part breaks and another when it works again, under Alerts on the dashboard and as a
notification if those are on. **Afterbell can't report its own death**, so have something outside it call `/healthz` every few
minutes. It answers only on the same computer, unless it is [hosted](hosting.md).

Time the computer spends asleep doesn't count as a breakdown. Instead, two minutes after it wakes up for good, the owner gets one
message that says from when until when nothing was watched. Sleeps under 10 minutes aren't mentioned.

A [hosted](hosting.md) copy should never pause, so there it is a fault. The owner, and every user with stocks or an open
hedge, is told as soon as pauses add up to 10 minutes, and at most once an hour while they go on.

`GET /livez` is for a host that restarts the app by itself. It answers 503 only when the database or a check has stopped,
not when an outside service is down, because a restart wouldn't fix that.

## Logs

One line per event on standard output, as JSON when `NODE_ENV=production`. Afterbell doesn't write or rotate log files,
so send the output somewhere that does. `level` 40 is a warning, 50 an error, 60 fatal. `LOG_LEVEL=debug` shows more.

| Look for | Meaning |
| --- | --- |
| `needs attention` | A part has been broken for 10 minutes |
| `nothing ran for a while` | The computer slept or the host froze the app, for over a minute, with the times |
| `stopped working`, `working again` | Start and end of any outage, however short |
| `hedge broke off, not retrying` | A person has to look at the open hedges |
| `short is near liquidation` | `mainnet-live` only: act now |
| `kill switch`, `limits changed`, `protection permission changed` | Someone changed a setting |

Private keys, passwords and the addresses notifications go to are kept out of the log. Transaction signatures are in it, to look up on
a Solana explorer.

## When something breaks

| Symptom | What to do |
| --- | --- |
| Something looks wrong with hedging | Press **Stop hedging** first. Open hedges stay open, and don't close at the reopening until you resume. You can still close them yourself. |
| `prices` broken, "Too many requests" | Create a free key at https://developers.jup.ag/portal and set `JUPITER_API_KEY`. |
| `closes` broken | Yahoo's service is unofficial and has no support. Wait, and check whether other Yahoo Finance requests work from that network. |
| `broker` broken | The last known holdings stay in use, and Auto asks before hedging them. The dashboard gives the reason, usually an expired sign-in. |
| `notifications` broken | A browser maker's push service didn't answer. Messages that matter are tried again, and all are under Alerts. |
| Swaps refused with "a kind of pool this app doesn't know" | Jupiter added one. Run `node scripts/jupiter-format.mjs`, read what changed in `src/hedge/jupiterFormat.json`, run the tests and restart. |
| The app was off at the reopening | Start it. Simulated hedges due to close are closed at the first check, at the price then. |
| It crashed during a live hedge | Start it again. The README's "If it's interrupted" table says what it does. |

## Data and backups

Everything is in the SQLite file at `DATABASE_PATH`. The broker sign-in inside it is encrypted, with the key in
`secret.key` beside it. Treat both as private, and keep them apart when you copy them somewhere.

Afterbell copies the database once a day to `data/backups` and keeps the last 14. To make a copy now, or go back to one:

```bash
npm run admin -- backup
npm run admin -- restore data/backups/<file>    # stop Afterbell first
```

Restoring keeps the replaced database beside it. Don't copy the live file by hand: recent changes are in the `-wal`
file next to it.

## Updating

```bash
git pull
npm ci && npm run build
# restart the app, then check /healthz
```

A new version upgrades the database by itself and first saves the old one as `gapguard.sqlite.before-upgrade-<time>`.
To go back, check out the previous commit, build, and restore that copy.

## Asking for a password

A one-person copy opens without one. To ask for one, which `mainnet-live` needs before it will start:

1. Set `REQUIRE_SIGN_IN=true` in `.env`, and restart. The dashboard now shows a sign-in page.
2. Run `npm run admin -- owner <your email>` (from a build: `node dist/admin.js owner <your email>`). The email is only
   the name you sign in with. Nothing is sent to it.
3. Open the link it prints, within a day, and choose a password of at least 12 characters.
4. Sign in, and turn on two-factor sign-in under **Account**.

Forgot it? Run step 2 again. Lost the phone too? `npm run admin -- reset-2fa <your email>`. Whoever can run commands as
you on this computer can do the same, so the password protects the dashboard, not the computer.

Browsers send the sign-in cookie for `127.0.0.1` to every port on it. While signed in, don't open another local web server
you don't trust in the same browser: it would receive the cookie and could act as you.

The dashboard still answers only this computer.

## Turning on notifications

1. Open Afterbell in the browser you use most, and open **Alerts and notifications** at the bottom.
2. Press **Turn on notifications** and allow them when the browser asks.
3. A test arrives. Press **Yes, I saw it**. If it didn't come, check that your computer allows notifications from this browser.

In `mainnet-live` this isn't optional. No real hedge opens until you've confirmed a test, because a warning that a hedge is near
liquidation has to reach someone. Do it again after clearing the browser's data or signing out. Closing hedges and stopping
work without it.

On an iPhone, open Afterbell in Safari, press Share, then **Add to Home Screen**, and open it from there first.

## Tests

```bash
npm run typecheck
npm test            # everything below, about 15 seconds, no network
npm run test:unit   # the rules and calculations
npm run test:e2e    # the whole app against stand-in services
```

GitHub runs these on every push and pull request (`.github/workflows/test.yml`).

`test/e2e` starts the real app in its own process and works it through its dashboard. `standIn.ts` plays Jupiter,
Yahoo, SnapTrade, moomoo and a browser's push service, `preload.mjs` sets the clock and blocks every other address, and `weekend.ts`
sets the scene. To cover a new failure, make the stand-in misbehave and check what the user sees.

Real transactions are tested separately, on a local copy of mainnet with fake funds: see "Testing without money" in the
README. That needs the network and is run by hand before a release. Run `fork:e2e` and `fork:safety` one after the
other, not together, or Jupiter's free limit stops them.

## Known limits

- The market calendar covers regular NYSE holidays and early closes. It can't know about unplanned closures, such as a
  day of mourning.
- Prices come from free services with no uptime promise.
- Some dependencies of Kamino's and Solana's libraries have published security warnings with no fixed version yet
  (`npm audit`).
