# Outflow

A Windows desktop app (Electron) for keeping track of where your money goes: monthly and yearly **subscriptions** (what they cost, when each one charges next, a notification a few days before), one-off **purchases**, **spending** for both together, **reminders** that keep nagging until you mark them done, and an **assistant** (Claude Sonnet 5.6 by default, or a model you choose in Settings › Assistant) that fills it all in from a message, a screenshot or a CSV and proposes every change for you to apply. Closing the window keeps it running in the tray; it starts with Windows, hidden. Your phone can use it too, privately, through [Tailscale](https://tailscale.com).

Everything stays on your computer: no account, no server of ours, no tracking. (It used to be called Subscriptions; its data, if any, is copied over the first time Outflow starts.)

## Run it
```
npm install            # first time only
npm start              # the app from the source (dev: no "start with Windows")
npm test               # schedules, reminders, the store, the assistant, the copy without a window and the hand-over; offline
npm run dist           # release/Outflow-win32-x64/Outflow.exe
```
Quit the running app before `npm run dist` (its files are in use): its tray icon › Quit, or `"Outflow.exe" --quit` (which also stops the copy without a window, when that is what runs: see the boot task under Phone).

The app's working parts are `lib/service.mjs` (the data, payments logged as they come due, exchange rates, the assistant, the phone's server); `main.mjs` is what needs a screen around it (the window, the tray, notifications, the reminder window); `background.mjs` runs the service alone, without a window (the boot task, below). `lib/core.mjs` is the arithmetic shared with the page.

## What it does
- **Overview:** cost per month (yearly plans spread over 12 months) and per year, the next 30 days, what was paid this month and this year, an optional monthly budget meter, what's coming up, cost per category, and paid / expected spending per month (last 12 months, next 6; hover for numbers, or switch to the table).
- **Subscriptions:** every subscription with its price, cost per month in the main currency, next payment, payment method and status (Active, Free trial, Paused, Cancelled until a day, Ended). Search, filter, sort.
- **Calendar:** each month with paid (solid) and expected (dashed) payments.
- **Payments:** every payment, logged automatically on its day (also for days the app was closed). Edit one when the bank charged something else, remove one that didn't happen, add a one-off. CSV export.
- **Settings:** main currency, budget, reminder lead times (default 3 days, 7 for yearly plans; each subscription can override), a reminder on the day itself, quiet hours, start with Windows, assistant model (Claude on the subscription or a Venice.ai model), exchange rates, export / import.

## How a subscription is described (lib/core.mjs)
- `anchor`: one charge date (the next payment, as entered); charges repeat every `every` `unit`s (day / week / month / year) from it, forwards and backwards. Monthly plans on the 31st charge on the last day of shorter months and come back to the 31st.
- `since`: the first payment. Earlier payments between `since` and today go into Payments when the subscription is added. For a free trial, `since` is the day the trial ends.
- `until`: after "Cancelled it…", the day access ends; nothing is charged on or after it.
- Paused subscriptions charge nothing and send no reminders; resuming doesn't log the months in between.
- Price changes keep the old price in `priceHistory`; logged payments keep the price they had.

## Tray and reminders (main.mjs)
Every 5 minutes, and when the computer wakes or is unlocked, the app logs payments that came due, sends due reminders, and refreshes the tray (tooltip: cost per month and the next payment; menu: the next payments, Start with Windows, Quit). Each payment gets at most two notifications (lead time, and the day itself), never before the quiet hour. Clicking one opens that subscription.

## Purchases (ui/purchases.js)
One-off purchases that aren't subscriptions (games, cards, hardware, deliveries, top-ups…), in their own tab: per month and per category, a list by month, filters (year, category, search), CSV export, and a form to add or change one (amount in the shop's currency, optionally what the bank charged in the main currency; refunds are negative). They never count as subscription payments; the Overview's year tile mentions their total. Stored in `data.json` (`purchases`). The Assistant reads them (`list_purchases`) and proposes them in bulk (`add_purchases`, one change with the whole list, exact duplicates refused), or `update_purchase` / `remove_purchase`; Undo covers them too.

## Reminders (ui/reminders.js, ui/nag.html, main.mjs)
Things to do at a time, added by hand or proposed by the Assistant (`list_reminders`, `add_reminder`, `update_reminder`, `remove_reminder`; Undo covers them). A **heavy** reminder (the default) nags: every `every` minutes (default 5) a Windows notification that stays on screen, and the reminder window (always on top, bottom right) comes back, until it is marked **Done** or snoozed (10 min, 1 hour, tomorrow). A light one notifies once. Repeating ones (daily, weekly, monthly, yearly) move to their next time when done. While one is waiting the tray icon gets a red dot and its menu has Done / Snooze for it; the Overview shows them at the top, and the Reminders tab has a count. Checked every 20 seconds; nothing before the "Not before" hour (Settings › Reminders). They nag only while the app runs on the computer; on the phone they can be seen and marked done, but the phone gets no notifications. Stored in `data.json` (`reminders`, local times `YYYY-MM-DDTHH:MM`). On the phone, Calendar, Payments and Settings are under "More" in the bottom bar.

## Spending (ui/spending.js)
Subscriptions and purchases together, for a year, the last 12 months or all time: the total with each one's share, both totals, the year-end estimate (adds the subscription payments still to come; purchases can't be foreseen) or the average per month, a stacked chart per month (or per year for a long "all time"; table view too), spending by category across both, and the ten biggest items (each subscription's payments together, each purchase on its own; click to open).

## Assistant (lib/assistant.mjs, lib/claude.mjs, lib/venice.mjs, ui/chat.js)
By default, chats with **Claude Sonnet 5.6** (medium effort) through the Claude subscription: each reply runs Claude Code headless (`claude -p`, streaming), found in the VS Code extension folder (or `SUBS_CLAUDE_PATH`), with any `ANTHROPIC_API_KEY` removed so it uses the subscription. Conversations continue a Claude Code session (`--resume`). Model: `SUBS_MODEL` (default `claude-sonnet-5-6`; effort `medium`). Instructions: `lib/assistant-prompt.md` (re-read on every message), plus today's date, the settings and a one-line summary of every subscription.
- **Model (Settings › Assistant):** a Claude model through Claude Code on your Claude subscription (Sonnet 5.6, the default, Opus 5.6 or Haiku 5.5; no extra cost), or any Venice.ai model that can call tools (`lib/venice.mjs`; the list comes from Venice's public model list, with each model's price and whether it sees pictures). Venice models are paid per use from your own Venice account: paste your API key in the same card. It is kept in `data.json` under `secrets`, never sent to the page or the phone, never exported. On a Venice model the app runs the tool loop itself (same instructions, same tools, same proposals), sends the conversation each time, asks for medium reasoning effort where the model supports it, and shows the model and the rough cost under each reply. Claude is never used through Venice.
- **Tools** (served by the app at `/api/tools`, computer only; `lib/mcp-relay.mjs` passes them to Claude Code, and on a Venice model the app calls them itself): `get_overview`, `list_subscriptions`, `list_payments`, `list_purchases`, `list_reminders`, `propose_changes`. The assistant has no file or shell tools.
- **The assistant never changes data itself.** `propose_changes` checks every change (unknown ids, bad dates, duplicates, nothing changed…; the assistant is told what's wrong and tries again) and makes a proposal: a card under the reply listing each change. Tick what you want, **Apply** (or **Discard**). Applying snapshots the subscriptions it touches and their payments first, so **Undo** puts them back. Ops: add / update / delete a subscription, pause / resume / cancel / reactivate, add / update / remove a payment, settings (budget, currency, reminders). New subscriptions can be referred to within the same proposal (`ref`).
- **Pictures:** 📎, paste (Ctrl+V), drop, or on the phone the camera / gallery. Up to 10 per message; big ones are scaled to 2400 px. Kept in `data/images/` and shown with the message (tap for full size); the assistant gets them with the message (statements, receipts, confirmation e-mails).
- **Files (CSV, TSV, TXT):** the same ways (📎 / paste / drop). The assistant gets each file in full after the message (up to 1.5M characters per message; Excel's Windows encoding is read too). Kept in `data/files/` and shown as a chip on the message.
- **Real payment history** (from a CSV or statement): `add_subscription` can carry its `payments`, which are logged instead of the automatic history (marked "from statement" in Payments), and `set_payments` makes an existing subscription's payments for a period exactly the given list. So one proposal brings a whole year in line; the card folds each list of payments ("10 payments ▸"), with Tick all / Untick all.
- Chats, messages and proposals: `data/chats.json`. Replies stream to the window (IPC) and to the phone (server-sent events). Works on the phone too.

## Phone (Tailscale) (lib/remote.mjs, ui/api.js)
The app also answers over HTTP on `127.0.0.1:47831` (only the computer itself), and `tailscale serve --bg --https=10000 http://127.0.0.1:47831` passes **https://<computer>.<tailnet>.ts.net:10000/** on to it, for devices on your own tailnet only. Turn it off with `tailscale serve --https=10000 off`.
- The phone gets the same page (ui/), which then makes the same calls over HTTP (`POST /api/call/<name>`) instead of IPC, and hears about changes through `/api/events` (server-sent events). Phone layout: bottom navigation, one column, a list under the calendar.
- Requests through Tailscale need the **phone password** (Settings › Phone access, scrypt-hashed in data.json) once per device; a year-long cookie keeps it signed in. Devices can be signed out from that card. Requests from the computer itself need nothing.
- Every call needs an `X-Subs: 1` header (another website can't add it), and the phone can't use the computer-only calls (data folder, JSON export/import, phone access itself). CSV export downloads on the phone.
- The phone only works while the app runs on the computer (it starts with Windows, in the tray), or its copy without a window (below). Reminders stay Windows notifications.
- **Before you sign in to Windows (the boot task)**: Settings › Phone access › *start when the computer starts* adds the Windows task "Outflow (background)" (Windows asks for permission; `lib/autostart.mjs`, `lib/autostart.ps1`: at startup, as you without storing your password (S4U), limited rights). It runs `lib/background.cmd`, which runs `background.mjs` with the app's own program in Node mode: the service without a window, as you but before you have signed in (it points home, `APPDATA` and `LOCALAPPDATA` back at your own profile, so it uses your data and Claude Code's login). The phone works fully: subscriptions, payments, purchases, reminders, the assistant. It logs payments as they come due and refreshes the rates. It writes `background.log` in the data folder.
  - **Reminders wait for the app.** The copy without a window has no tray and no notifications, so it never marks a payment reminder as sent or a reminder as reminded, snoozed or done by itself; whatever came due before sign-in is sent by the app when it starts. (From the phone you can still mark one done or snooze it, as always.)
  - One copy at a time uses the data. When the app starts (at sign-in, hidden), it finds the other copy on the phone's port (`GET /api/app/identity`) and asks it to make way (`POST /api/app/handover`, this computer only, with the `X-Subs` header): started with Windows it waits for a reply the assistant is writing there to finish; opened by hand it stops it at once. Then the other copy closes its port and stops, and the app starts on it.
  - Signing out of Windows ends the app with your session; it starts the task on its way out, so the copy without a window carries on. Tray › Quit stops everything until the app is started again or the computer restarts.
  - Turn it off in the same place, or delete the task in Windows' Task Scheduler.
- Test: `SUBS_SCREENSHOT_URL=http://127.0.0.1:<SUBS_PORT>/` shows the page as the phone gets it; add `SUBS_SCREENSHOT_REMOTE=1` to look like a Tailscale request (sign-in). Runs with `SUBS_DATA_DIR` get their own Electron profile, so they work beside the real app.

## Money
Each subscription has its own currency. Totals use the European Central Bank's daily rates via frankfurter.dev (no key; nothing personal is sent), refreshed every 12 hours. A logged payment stores its main-currency amount at that day's rate; it can be overwritten with the bank statement amount.

## Data
`%APPDATA%\Outflow\data\data.json` (written atomically), with a copy per day in `backups\` (the last 30). `SUBS_DATA_DIR` points the app elsewhere.

## Testing the window
`node scripts/demo.mjs <empty folder>` makes made-up data. Then `SUBS_DATA_DIR=<folder> SUBS_SCREENSHOT=<file.png> [SUBS_SCREENSHOT_JS="__go('calendar')"] electron .` saves a screenshot and quits (no tray, no notifications). `SUBS_QUIET=1` runs normally without notifications.
