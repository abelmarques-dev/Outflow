// Outflow: the window you open to see and edit your subscriptions. Closing the window keeps the app in the tray, where it
// logs each charge as it comes due and sends a Windows notification before it does. It starts with Windows, hidden.
// The app's working parts are lib/service.mjs (the data, the assistant, the rates, the phone's server); this file is what needs a
// screen: the window, the tray, notifications and the reminder window.
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, powerMonitor, protocol, screen, session, shell, Tray } from 'electron'
import { appendFileSync, copyFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { daysBetween, dueReminders, isActiveReminder, isCounted, LOCALE, money, nowLocal, perMonth, todayStr, upcomingBetween, addDays, convert } from './lib/core.mjs'
import { imageType } from './lib/assistant.mjs'
import { runAutostartTask } from './lib/autostart.mjs'
import { bringOldData } from './lib/migrate.mjs'
import { askHandover, createService, sameFolder, whoRuns } from './lib/service.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const ICON_PNG = join(here, 'build', 'icon.png')
const ICON_TRAY = join(here, 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png')
// The tray icon with a red dot, while a reminder is waiting to be done.
const ICON_TRAY_ALERT = join(here, 'build', process.platform === 'win32' ? 'icon-alert.ico' : 'icon-alert.png')
const TITLE = 'Outflow'
const APP_ID = 'app.outflow'
let startHidden = process.argv.includes('--hidden')
// The phone's way in (lib/remote.mjs): HTTP on 127.0.0.1 only, passed on by Tailscale.
const PORT = Number(process.env.SUBS_PORT) || 47831
const testRun = !!process.env.SUBS_SCREENSHOT
const webTest = testRun ? process.env.SUBS_SCREENSHOT_URL : null

protocol.registerSchemesAsPrivileged([{ scheme: 'subs', privileges: { standard: true, secure: true, supportFetchAPI: true } }])

// A test or demo run with its own data folder is its own app (own lock, own browser storage), so it runs beside the real one.
if (process.env.SUBS_DATA_DIR) app.setPath('userData', join(resolve(process.env.SUBS_DATA_DIR), '.electron'))
// One copy at a time; starting it again just shows the window (not first: the running copy hears of it, and this one stops).
const first = app.requestSingleInstanceLock()
if (!first) app.quit()
if (process.platform === 'win32') app.setAppUserModelId(APP_ID)

let win = null
let tray = null
let core = null
let store = null
let quitting = false

const send = (channel, payload) => win && !win.isDestroyed() && win.webContents.send(channel, payload)
const dayLabel = (d) => {
  const [y, m, dd] = d.split('-').map(Number)
  return new Intl.DateTimeFormat(LOCALE, { weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(y, m - 1, dd))
}

function showWindow(subId, page) {
  if (!win || win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
  if (subId) send('open:sub', subId)
  if (page) send('ui:go', page)
}

// ---------- start with Windows ----------

/** Only for the packaged app: a dev run would register electron.exe. */
function applyLoginItem() {
  if (!app.isPackaged) return
  app.setLoginItemSettings({ openAtLogin: store.get().settings.startWithWindows !== false, path: process.execPath, args: ['--hidden'] })
}

/**
 * Windows puts a window on the same taskbar button as a pinned shortcut only when both carry the same app ID. Each start, every
 * shortcut to this app on the desktop, the taskbar and the Start menu gets it.
 */
function fixShortcuts() {
  if (process.platform !== 'win32' || !app.isPackaged) return
  const exe = process.execPath.toLowerCase()
  const appData = app.getPath('appData')
  const places = [app.getPath('desktop'), join(appData, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar'), join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs')]
  for (const dir of places) {
    let names = []
    try {
      names = readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.lnk'))
    } catch {
      continue
    }
    for (const name of names) {
      try {
        const link = shell.readShortcutLink(join(dir, name))
        if (link.target?.toLowerCase() === exe && link.appUserModelId !== APP_ID) shell.writeShortcutLink(join(dir, name), 'update', { appUserModelId: APP_ID })
      } catch {
        // not a readable shortcut
      }
    }
  }
}

/**
 * The copy without a window (background.mjs: the boot task of Settings › Phone access) may be running with this data, started before
 * anyone signed in. It is asked to stop, so this app has the data to itself. Started with Windows (hidden), this waits for a reply
 * the assistant is writing there to finish; opened by hand, it is stopped at once.
 */
async function takeOver(dataDir) {
  const began = Date.now()
  let hurried = 0
  for (;;) {
    const there = await whoRuns(PORT)
    if (!there || there.mode !== 'background' || !sameFolder(there.dataDir, dataDir)) return
    const now = !startHidden || Date.now() - began > 30 * 60 * 1000
    if (now) hurried ||= Date.now()
    // It should be gone within seconds of being told to stop at once. If not, something is wrong with it: go on without waiting.
    if (hurried && Date.now() - hurried > 2 * 60 * 1000) return console.error('The background copy did not stop.')
    await askHandover(PORT, now)
    await new Promise((r) => setTimeout(r, 400))
  }
}

// ---------- tray ----------

function upcoming(days) {
  const d = store.get()
  const today = todayStr()
  const out = []
  for (const sub of d.subs) for (const date of upcomingBetween(sub, today, addDays(today, days))) out.push({ sub, date, days: daysBetween(today, date) })
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
}

function monthlyTotal() {
  const d = store.get()
  const today = todayStr()
  let total = 0
  for (const sub of d.subs) if (isCounted(sub, today)) total += convert(perMonth(sub), sub.currency, d.settings.mainCurrency, d.rates) ?? 0
  return total
}

function refreshTray() {
  if (!tray) return
  const d = store.get()
  const main = d.settings.mainCurrency
  const soon = upcoming(30)
  const when = (n) => (n === 0 ? 'Today' : n === 1 ? 'Tomorrow' : `In ${n} days`)
  const first = soon[0]
  const waiting = activeReminders()
  const alert = waiting.length > 0
  if (alert !== trayAlert) {
    trayAlert = alert
    tray.setImage(nativeImage.createFromPath(alert ? ICON_TRAY_ALERT : ICON_TRAY))
  }
  // Windows cuts tooltips at 127 characters.
  tray.setToolTip(
    [
      TITLE,
      ...(alert ? [`⚠ ${waiting.length === 1 ? `Reminder: ${waiting[0].title}` : `${waiting.length} reminders waiting`}`] : []),
      `${money(monthlyTotal(), main)} a month`,
      first ? `Next: ${first.sub.name}, ${when(first.days).toLowerCase()} (${money(first.sub.price, first.sub.currency)})` : 'Nothing due in the next 30 days',
    ]
      .join('\n')
      .slice(0, 127),
  )
  const later = (d.reminders ?? []).filter((r) => !r.done && !isActiveReminder(r, nowLocal())).slice(0, 3)
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open Outflow', click: () => showWindow() },
      { type: 'separator' },
      ...(alert
        ? [
            { label: 'Reminders waiting', enabled: false },
            ...waiting.slice(0, 8).map((r) => ({
              label: `⏰ ${r.title}`,
              submenu: [
                { label: 'Done', click: () => reminderAction(() => store.completeReminder(r.id)) },
                { label: 'Snooze 10 minutes', click: () => reminderAction(() => store.snoozeReminder(r.id, 10)) },
                { label: 'Snooze 1 hour', click: () => reminderAction(() => store.snoozeReminder(r.id, 60)) },
                { label: 'Show the reminder', click: () => showNag(true) },
              ],
            })),
            { type: 'separator' },
          ]
        : []),
      ...(later.length ? [{ label: 'Next reminders', enabled: false }, ...later.map((r) => ({ label: `${dayLabel(r.due.slice(0, 10))} ${r.due.slice(11)} · ${r.title}`, click: () => showWindow(null, 'reminders') })), { type: 'separator' }] : []),
      { label: soon.length ? 'Coming up (30 days)' : 'Nothing due in the next 30 days', enabled: false },
      ...soon.slice(0, 6).map((u) => ({ label: `${when(u.days)} · ${u.sub.name} · ${money(u.sub.price, u.sub.currency)}`, click: () => showWindow(u.sub.id) })),
      ...(soon.length > 6 ? [{ label: `…and ${soon.length - 6} more`, click: () => showWindow() }] : []),
      { type: 'separator' },
      {
        label: 'Start with Windows',
        type: 'checkbox',
        checked: d.settings.startWithWindows !== false,
        enabled: app.isPackaged,
        click: (item) => {
          store.saveSettings({ startWithWindows: item.checked })
          applyLoginItem()
          core.changed({ toWindow: true })
        },
      },
      { label: 'Quit (no more reminders until it starts again)', click: () => ((quitting = true), app.quit()) },
    ]),
  )
}

let trayAlert = false

function buildTray() {
  tray = new Tray(nativeImage.createFromPath(ICON_TRAY))
  tray.on('click', () => showWindow())
  refreshTray()
}

// ---------- the regular check (lib/service.mjs) sends the reminders through here ----------

function notify(title, body, subId) {
  if (testRun || process.env.SUBS_QUIET || !Notification.isSupported()) return
  const n = new Notification({ title, body, icon: ICON_PNG })
  n.on('click', () => showWindow(subId))
  n.show()
}

// ---------- reminders that nag ----------
// Every 20 seconds: each reminder that is due (and not snoozed) gets a notification; a heavy one gets one again every `every`
// minutes, and the reminder window (always on top, bottom right) comes back, until it is marked done or snoozed. Nothing at night
// (before the "Not before" hour): it starts again then.

let nagWin = null
let lastNagSig = ''

const activeReminders = () => (store.get().reminders ?? []).filter((r) => isActiveReminder(r, nowLocal()))

function reminderAction(fn) {
  try {
    fn()
  } catch (err) {
    console.error(err)
  }
  core.changed({ toWindow: true })
  if (!activeReminders().length) nagWin?.hide()
}

function showNag(focus = false) {
  if (testRun) return
  if (!nagWin || nagWin.isDestroyed()) {
    nagWin = new BrowserWindow({
      width: 420,
      height: 220,
      show: false,
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: false,
      alwaysOnTop: true,
      title: 'Reminder',
      icon: ICON_PNG,
      backgroundColor: '#1c1e24',
      webPreferences: { preload: join(here, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
    })
    nagWin.setAlwaysOnTop(true, 'screen-saver')
    nagWin.loadURL('subs://app/ui/nag.html')
    nagWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    nagWin.webContents.on('will-navigate', (e) => e.preventDefault())
    // Closing only hides it: it comes back at the next reminder.
    nagWin.on('close', (e) => {
      if (quitting) return
      e.preventDefault()
      nagWin.hide()
    })
  }
  const place = () => {
    const area = screen.getPrimaryDisplay().workArea
    const [w, h] = nagWin.getSize()
    nagWin.setPosition(area.x + area.width - w - 16, area.y + area.height - h - 16)
    if (focus) nagWin.show()
    else nagWin.showInactive()
    nagWin.moveTop()
    nagWin.flashFrame(true)
  }
  if (nagWin.webContents.isLoading()) nagWin.webContents.once('did-finish-load', place)
  else {
    nagWin.webContents.send('data:changed')
    place()
  }
}

function nag() {
  try {
    const active = activeReminders()
    const sig = active.map((r) => r.id).join()
    if (sig !== lastNagSig) {
      lastNagSig = sig
      refreshTray()
    }
    if (!active.length) {
      if (nagWin && !nagWin.isDestroyed() && nagWin.isVisible()) nagWin.hide()
      return
    }
    if (new Date().getHours() < (store.get().settings.quietBefore ?? 8)) return
    const now = Date.now()
    const due = active.filter((r) => !r.lastNotified || (r.heavy && now - r.lastNotified >= r.every * 60000))
    if (!due.length) return
    store.markReminded(
      due.map((r) => r.id),
      now,
    )
    store.save()
    for (const r of due) {
      if (testRun || process.env.SUBS_QUIET || !Notification.isSupported()) continue
      const n = new Notification({
        title: `⏰ ${r.title}`,
        body: [r.note, r.heavy ? `Reminding you every ${r.every} minute${r.every === 1 ? '' : 's'} until it's done.` : null].filter(Boolean).join('\n'),
        icon: ICON_PNG,
        urgency: 'critical',
        timeoutType: r.heavy ? 'never' : 'default',
      })
      n.on('click', () => showNag(true))
      n.show()
    }
    if (due.some((r) => r.heavy)) showNag()
    if (process.env.SUBS_NAG_LOG) appendFileSync(process.env.SUBS_NAG_LOG, `${new Date().toISOString()} reminded: ${due.map((r) => r.title).join(', ')}
`)
    send('data:changed')
    core.broadcast()
  } catch (err) {
    console.error('reminder check failed', err)
  }
}

function remind() {
  const d = store.get()
  const due = dueReminders(d)
  if (!due.length) return
  const line = (r) => `${r.sub.name}: ${money(r.sub.price, r.sub.currency)} ${r.days === 0 ? 'today' : r.days === 1 ? 'tomorrow' : dayLabel(r.date)}${r.trial ? ' (trial ends)' : ''}`
  if (due.length > 3) {
    notify(`${due.length} charges coming up`, due.map(line).join('\n'))
  } else {
    for (const r of due) {
      const what = r.trial ? 'free trial ends' : r.days === 0 ? 'charges' : 'renews'
      const when = r.days === 0 ? 'today' : r.days === 1 ? 'tomorrow' : `in ${r.days} days`
      const body = [`${money(r.sub.price, r.sub.currency)}${r.trial ? ' will be charged' : ''} on ${dayLabel(r.date)}`, r.sub.payment ? `with ${r.sub.payment}` : null].filter(Boolean).join(' ')
      notify(`${r.sub.name} ${what} ${when}`, body, r.sub.id)
    }
  }
  store.markNotified(due.map((r) => r.key))
}

// ---------- the window ----------

/** subs://app/<path> in the window (and the chat's pictures at /api/images/<file>, as on the phone). */
function serve(req) {
  const pathname = new URL(req.url).pathname
  const pic = pathname.match(/^\/api\/images\/([0-9a-f]{40}\.(?:png|jpg|webp|gif))$/)
  if (pic) {
    const file = core.assistant.imagePath(pic[1])
    return file ? new Response(readFileSync(file), { headers: { 'Content-Type': imageType(pic[1]) } }) : new Response('not found', { status: 404 })
  }
  const f = core.staticFile(pathname)
  if (!f) return new Response('not found', { status: 404 })
  return new Response(f.body, { headers: { 'Content-Type': f.type, 'Cache-Control': 'no-store' } })
}

function openWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: testRun ? 320 : 900,
    minHeight: testRun ? 500 : 600,
    show: false,
    title: TITLE,
    icon: ICON_PNG,
    backgroundColor: '#14151a',
    autoHideMenuBar: true,
    // Test switch SUBS_SCREENSHOT_URL: the page as the phone sees it (over HTTP, without the window's door to the app).
    webPreferences: { preload: webTest && !webTest.startsWith('subs://') ? undefined : join(here, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  win.loadURL(webTest || 'subs://app/ui/index.html')
  win.once('ready-to-show', () => (testRun ? win.showInactive() : !startHidden && win.show()))
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  // Signing out of Windows ends the app with the session: the boot task (if it was added) carries on without a window.
  win.on('session-end', () => app.isPackaged && runAutostartTask())
  // Closing hides the window: the app keeps running in the tray for the reminders.
  win.on('close', (e) => {
    if (quitting) return
    e.preventDefault()
    win.hide()
    if (!store.get().settings.trayHintShown) {
      notify('Outflow is still running', 'It stays in the tray to remind you before each charge. Right-click the tray icon to quit.')
      store.saveSettings({ trayHintShown: true })
    }
  })
}

function buildMenu() {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'File',
        submenu: [
          { label: 'Add subscription…', accelerator: 'CmdOrCtrl+N', click: () => send('ui:add') },
          { type: 'separator' },
          { label: 'Close window (keeps running in the tray)', accelerator: 'CmdOrCtrl+W', click: () => win?.close() },
          { label: 'Quit', accelerator: 'CmdOrCtrl+Q', click: () => ((quitting = true), app.quit()) },
        ],
      },
      { role: 'editMenu' },
      { label: 'View', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }] },
    ]),
  )
}

// ---------- calls from the window ----------
// Most calls are lib/service.mjs's (the phone makes the same ones); these need the computer's screen (dialogs, folders, the
// reminder window). ctx.remote: from the phone.

/** What the window should hear; a finished reply also flashes the taskbar button while the window is not in front. */
function toWindow(channel, payload) {
  send(channel, payload)
  if (channel === 'chat:event' && payload?.type === 'done' && win && !win.isDestroyed() && !win.isFocused()) win.flashFrame(true)
}

const screenCalls = {
  // The reminder window's own controls (computer only).
  'nag:fit': (_c, height) => {
    if (nagWin && !nagWin.isDestroyed()) {
      const area = screen.getPrimaryDisplay().workArea
      const h = Math.max(140, Math.min(Math.round(Number(height) || 220), area.height - 40))
      nagWin.setSize(420, h)
      nagWin.setPosition(area.x + area.width - 420 - 16, area.y + area.height - h - 16)
    }
  },
  'nag:hide': () => nagWin?.hide(),
  'nag:open': () => {
    nagWin?.hide()
    showWindow(null, 'reminders')
  },
  'open:url': (_c, url) => /^https?:\/\//i.test(url) && shell.openExternal(url),
  'open:data': () => shell.openPath(store.dir),
  'data:export': async () => {
    const r = await dialog.showSaveDialog(win, { title: 'Export all data', defaultPath: `subscriptions-${todayStr()}.json`, filters: [{ name: 'JSON', extensions: ['json'] }] })
    if (r.canceled || !r.filePath) return false
    const { notified, remote: phone, secrets, ...d } = store.get()
    writeFileSync(r.filePath, JSON.stringify(d, null, 2))
    return r.filePath
  },
  'data:csv': async () => {
    const r = await dialog.showSaveDialog(win, { title: 'Export the payment history', defaultPath: `subscription-payments-${todayStr()}.csv`, filters: [{ name: 'CSV', extensions: ['csv'] }] })
    if (r.canceled || !r.filePath) return false
    writeFileSync(r.filePath, core.paymentsCsv())
    return r.filePath
  },
  'data:purchasesCsv': async () => {
    const r = await dialog.showSaveDialog(win, { title: 'Export the purchases', defaultPath: `purchases-${todayStr()}.csv`, filters: [{ name: 'CSV', extensions: ['csv'] }] })
    if (r.canceled || !r.filePath) return false
    writeFileSync(r.filePath, core.purchasesCsv())
    return r.filePath
  },
  'data:import': async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Import data', properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] })
    if (r.canceled || !r.filePaths[0]) return false
    const incoming = JSON.parse(readFileSync(r.filePaths[0], 'utf8'))
    const ok = await dialog.showMessageBox(win, {
      type: 'warning',
      title: 'Replace all data?',
      message: `Replace everything with the ${incoming?.subs?.length ?? 0} subscriptions and ${incoming?.charges?.length ?? 0} payments in that file?`,
      detail: 'A copy of the current data is kept in the backups folder first.',
      buttons: ['Replace', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
    })
    if (ok.response !== 0) return false
    copyFileSync(store.file, join(store.dir, 'backups', `before-import-${Date.now()}.json`))
    store.replaceAll(incoming)
    return true
  },
}

function registerCalls() {
  for (const name of Object.keys(core.calls)) {
    ipcMain.handle(name, async (_e, ...args) => {
      try {
        const value = await core.calls[name]({ remote: false }, ...args)
        if (name !== 'state:get' && name !== 'remote:status') core.changed()
        return { ok: true, value }
      } catch (err) {
        return { ok: false, error: err.message }
      }
    })
  }
}

// ---------- start ----------

// Starting it again shows the window; "Outflow.exe --quit" quits the running copy (before a rebuild).
app.on('second-instance', (_e, argv) => {
  if (argv.includes('--quit')) return (quitting = true), app.quit()
  startHidden = false // still starting (waiting for the copy without a window): no more waiting, and the window shows
  showWindow()
})
app.on('before-quit', () => (quitting = true))
app.on('window-all-closed', () => {}) // the tray keeps it running

app.whenReady().then(async () => {
  if (!first) return
  // "--quit" with no app running: the copy without a window, if there is one, is what should stop (before a rebuild).
  if (process.argv.includes('--quit')) {
    for (let i = 0; i < 50 && (await whoRuns(PORT))?.mode === 'background'; i++) {
      await askHandover(PORT, true)
      await new Promise((r) => setTimeout(r, 300))
    }
    return app.quit()
  }
  const dataDir = process.env.SUBS_DATA_DIR || join(app.getPath('userData'), 'data')
  if (!process.env.SUBS_DATA_DIR) bringOldData(dataDir)
  if (!testRun) await takeOver(dataDir)
  if (quitting) return
  core = createService({
    mode: 'desktop',
    dataDir,
    port: PORT,
    packaged: app.isPackaged,
    toWindow,
    tray: refreshTray,
    remind,
    nag,
    calls: screenCalls,
    onSettings: (keys) => keys.includes('startWithWindows') && applyLoginItem(),
  })
  store = core.store
  protocol.handle('subs', serve)
  registerCalls()
  core.start()
  // Test switch SUBS_SCREENSHOT_REMOTE: the page's requests look as if they came through Tailscale (sign-in and all).
  if (webTest && process.env.SUBS_SCREENSHOT_REMOTE) session.defaultSession.webRequest.onBeforeSendHeaders((d, cb) => cb({ requestHeaders: { ...d.requestHeaders, 'X-Forwarded-For': '100.64.0.9' } }))
  buildMenu()
  openWindow()
  if (!testRun) {
    buildTray()
    applyLoginItem()
    fixShortcuts()
    // Check every 5 minutes (charges, reminders, the day changing) and the reminders every 20 seconds (lib/service.mjs), and right
    // after the computer wakes or is unlocked.
    core.work()
    powerMonitor.on('resume', () => setTimeout(core.tick, 5000))
    powerMonitor.on('unlock-screen', core.tick)
  }

  // Test switch: SUBS_SCREENSHOT=<file.png> [SUBS_SCREENSHOT_JS=<code>] [SUBS_SCREENSHOT_SIZE=WxH] saves the window, then quits.
  if (testRun) {
    const [w, h] = (process.env.SUBS_SCREENSHOT_SIZE ?? '1280x860').split('x').map(Number)
    win.setSize(w, h)
    const logs = []
    win.webContents.on('console-message', (e) => logs.push(`${e.level}: ${e.message}`))
    app.on('will-quit', () => logs.length && writeFileSync(process.env.SUBS_SCREENSHOT + '.console.txt', logs.join('\n')))
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 800))
      if (process.env.SUBS_SCREENSHOT_JS) await win.webContents.executeJavaScript(process.env.SUBS_SCREENSHOT_JS).catch((err) => writeFileSync(process.env.SUBS_SCREENSHOT + '.err.txt', String(err)))
      await new Promise((r) => setTimeout(r, 900))
      try {
        writeFileSync(process.env.SUBS_SCREENSHOT, (await win.webContents.capturePage()).toPNG())
      } catch (err) {
        writeFileSync(process.env.SUBS_SCREENSHOT + '.err.txt', String(err?.stack ?? err))
      }
      quitting = true
      app.quit()
    })
  }
})
