// The app without its window: the data, the payments logged as they come due, the exchange rates, the assistant, and the phone's
// server (which also serves the assistant's tools). main.mjs runs it inside the Electron app (window, tray, notifications, the
// reminder window); background.mjs runs it alone, before anyone has signed in to Windows (the boot task of Settings › Phone access),
// until the app itself starts and takes over. One of them at a time ever uses the data: see handover().
// (lib/core.mjs is the arithmetic the window shares; this is the part that needs Node.)
//
// Reminders are only ever sent by the app with a screen (main.mjs: remind() and nag()). The copy without a window never marks a
// reminder as sent, snoozed or done on its own, so whatever comes due before sign-in is still waiting for the app afterwards. The
// phone can still mark one done or snooze it, as it can while the app runs: that is the user asking.
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAssistant, currentModel } from './assistant.mjs'
import { CLAUDE_MODELS } from './claude.mjs'
import { veniceModels } from './venice.mjs'
import { autostartInstalled, setAutostart } from './autostart.mjs'
import { chargeInMain, todayStr } from './core.mjs'
import { fetchRates, ratesStale } from './rates.mjs'
import { createRemote, tailscaleServe, tailscaleStatus } from './remote.mjs'
import { createStore } from './store.mjs'

export const APP = 'outflow'
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Who answers on the phone's port of this computer: { app, mode: 'desktop' | 'background', pid, dataDir }, or null. */
export async function whoRuns(port) {
  try {
    const id = await (await fetch(`http://127.0.0.1:${port}/api/app/identity`, { signal: AbortSignal.timeout(1500) })).json()
    return id?.app === APP ? id : null
  } catch {
    return null
  }
}
/** Asks the copy that runs there to stop and let this one have the data. now: it stops the assistant's reply instead of waiting for it. */
export const askHandover = (port, now) =>
  fetch(`http://127.0.0.1:${port}/api/app/handover`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Subs': '1' }, body: JSON.stringify({ now }), signal: AbortSignal.timeout(3000) }).catch(() => null)
export const sameFolder = (a, b) => resolve(String(a)).toLowerCase() === resolve(String(b)).toLowerCase()

/**
 * mode: 'desktop' (inside the app) or 'background' (alone). dataDir, port (the phone's, also the assistant's tools). packaged: built,
 * not from the source. The rest is what only the app with a screen does; all of it may be left out:
 *   toWindow(channel, payload)   what the window should hear
 *   tray()                       something changed: the tray catches up
 *   remind()                     the notifications before a payment (main.mjs)
 *   nag()                        the reminders that nag (main.mjs)
 *   calls                        calls only the computer's own window makes: dialogs, folders, the reminder window
 *   onSettings(changedKeys)      after settings were saved (start with Windows)
 *   exit()                       after a hand-over: stop the process
 *   run, rates                   stand-ins for the assistant's model runner and the exchange-rate service (tests)
 */
export function createService({ mode, dataDir, port, packaged = false, toWindow = () => {}, tray = () => {}, remind = () => {}, nag = () => {}, calls: hostCalls = {}, onSettings = () => {}, exit = () => {}, run, rates: getRates = fetchRates }) {
  // Reminders are sent only where there is a screen: in the copy without a window these do nothing, whatever was passed.
  if (mode !== 'desktop') remind = nag = () => {}
  const store = createStore(dataDir)
  const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version ?? ''
  let remote = null
  let listening = false
  let timers = []
  let leaving = null // the hand-over in progress

  const apiBase = () => `http://127.0.0.1:${remote?.server.address()?.port ?? port}`
  const assistant = createAssistant({ store, dir: store.dir, apiBase, emit: chatEvent, ...(run ? { run } : {}) })

  /** After a change: the tray, the window (when asked) and every open phone page catch up. */
  function changed({ toWindow: alsoWindow = false } = {}) {
    tray()
    if (alsoWindow) toWindow('data:changed')
    remote?.broadcast()
  }

  /** A chat event (a reply being written, a proposal…) to the window and every open phone page. */
  function chatEvent(ev) {
    toWindow('chat:event', ev)
    remote?.broadcast(ev)
  }

  // ---------- exchange rates, payments that came due ----------

  let fetching = false
  async function updateRates(force = false) {
    if (fetching || (!force && !ratesStale(store.get().rates))) return
    fetching = true
    try {
      store.setRates(await getRates())
      changed({ toWindow: true })
    } catch (err) {
      if (force) throw err
    } finally {
      fetching = false
    }
  }

  /** The regular check: payments that came due are logged, reminders sent (by the app only), the tray and the rates refreshed. */
  function tick() {
    try {
      if (store.catchUp()) changed({ toWindow: true })
      remind()
      tray()
    } catch (err) {
      console.error('check failed', err)
    }
    updateRates()
  }

  // ---------- the page's files, CSV ----------

  /** The page's files (for the window and the phone): the ui folder, the shared lib/core.mjs and the icons. */
  function staticFile(urlPath) {
    let path
    try {
      path = decodeURIComponent(urlPath).replace(/^\/+/, '')
    } catch {
      return null
    }
    const file = resolve(ROOT, path)
    const icon = dirname(file) === join(ROOT, 'build') && /^icon(-\d+)?\.png$/.test(basename(file))
    const ok = icon || file === join(ROOT, 'lib', 'core.mjs') || file.startsWith(join(ROOT, 'ui') + sep)
    const type = TYPES[extname(file)]
    if (!ok || !type || !existsSync(file)) return null
    return { type, body: readFileSync(file) }
  }

  /** The payment history as CSV (the BOM makes Excel read € and accents right). */
  function paymentsCsv() {
    const d = store.get()
    const main = d.settings.mainCurrency
    const q = (v) => `"${String(v ?? '').replaceAll('"', '""')}"`
    const rows = [['date', 'subscription', 'amount', 'currency', `amount_${main}`, 'note', 'logged'].join(',')]
    for (const c of d.charges) {
      const inMain = chargeInMain(c, main, d.rates)
      rows.push([c.date, q(c.name), c.amount.toFixed(2), c.currency, inMain === null ? '' : inMain.toFixed(2), q(c.note), c.auto ? 'automatic' : c.source === 'statement' ? 'statement' : 'by hand'].join(','))
    }
    return '﻿' + rows.join('\r\n')
  }

  /** The one-off purchases as CSV. */
  function purchasesCsv() {
    const d = store.get()
    const main = d.settings.mainCurrency
    const q = (v) => `"${String(v ?? '').replaceAll('"', '""')}"`
    const rows = [['date', 'what', 'paid_to', 'amount', 'currency', `amount_${main}`, 'category', 'paid_with', 'note'].join(',')]
    for (const x of d.purchases) {
      const inMain = chargeInMain(x, main, d.rates)
      rows.push([x.date, q(x.name), q(x.merchant), x.amount.toFixed(2), x.currency, inMain === null ? '' : inMain.toFixed(2), q(x.category), q(x.payment), q(x.note)].join(','))
    }
    return '﻿' + rows.join('\r\n')
  }

  // ---------- calls ----------

  /** Everything the page can ask for, from the window (IPC) or the phone (HTTP, see lib/remote.mjs). ctx.remote: from the phone. */
  const calls = {}
  const define = (name, fn) => (calls[name] = fn)
  const onlyWithScreen = () => {
    throw new Error('This can only be done in the app on the computer.')
  }

  define('state:get', (ctx) => {
    store.catchUp()
    const { notified, remote: phone, secrets, ...d } = store.get()
    return { ...d, today: todayStr(), packaged, version, remote: ctx.remote, veniceKeySet: !!secrets?.veniceKey }
  })
  define('sub:save', (_c, sub) => store.saveSub(sub))
  define('sub:delete', (_c, id, opts) => store.deleteSub(id, opts))
  define('sub:status', (_c, id, action, until) => store.setStatus(id, action, until))
  define('charge:update', (_c, id, fields) => store.updateCharge(id, fields))
  define('charge:delete', (_c, id) => store.deleteCharge(id))
  define('charge:add', (_c, subId, c) => store.addCharge(subId, c))
  define('purchase:save', (_c, x) => store.savePurchase(x))
  define('purchase:delete', (_c, id) => store.deletePurchase(id))
  define('reminder:save', (_c, r) => {
    const id = store.saveReminder(r)
    setTimeout(nag, 500)
    return id
  })
  define('reminder:delete', (_c, id) => store.deleteReminder(id))
  define('reminder:done', (_c, id) => {
    const r = store.completeReminder(id)
    setTimeout(nag, 200)
    return r
  })
  define('reminder:snooze', (_c, id, minutes, until) => {
    const r = store.snoozeReminder(id, minutes, until)
    setTimeout(nag, 200)
    return r
  })
  define('reminder:reopen', (_c, id) => {
    store.reopenReminder(id)
    setTimeout(nag, 200)
  })
  define('settings:set', (ctx, s) => {
    if (ctx.remote) delete s.startWithWindows // the computer's own setting
    const r = store.saveSettings(s)
    onSettings(Object.keys(s))
    remind()
    return r
  })
  define('rates:refresh', () => updateRates(true))
  // The assistant's model (Settings › Assistant): Claude models on the subscription, or Venice models (paid per use, own key).
  define('ai:models', async () => {
    let venice = []
    let error = null
    try {
      venice = await veniceModels()
    } catch (err) {
      error = err.message
    }
    return { current: currentModel(store), claude: Object.entries(CLAUDE_MODELS).map(([id, name]) => ({ id, name })), venice, error, keySet: !!store.secret('veniceKey') }
  })
  define('ai:key', (_c, key) => {
    const k = String(key ?? '').trim()
    if (k && !/^[\w.\-]{16,300}$/.test(k)) throw new Error('That does not look like a Venice API key.')
    store.setSecret('veniceKey', k)
    return !!k
  })
  // What needs the computer's screen (the app's window gives these; lib/remote.mjs refuses them from the phone).
  for (const name of ['nag:fit', 'nag:hide', 'nag:open', 'open:url', 'open:data', 'data:export', 'data:csv', 'data:purchasesCsv', 'data:import']) define(name, onlyWithScreen)
  // Settings › Phone access (on the computer only).
  define('remote:status', async () => ({
    passwordSet: remote.passwordSet(),
    devices: remote.devices(),
    listening,
    port,
    tailscale: await tailscaleStatus(port),
    autostart: await autostartInstalled(),
    canAutostart: packaged && process.platform === 'win32',
  }))
  define('remote:password', (_c, password) => remote.setPassword(password))
  define('remote:forget', (_c, id) => remote.forget(id))
  define('remote:serve', () => tailscaleServe(port))
  define('remote:autostart', async (_c, on) => {
    if (on && !remote.passwordSet()) throw new Error('Set the phone password first.')
    if (!packaged) throw new Error('Starting at boot is for the built app (npm run dist), not a run from the source.')
    await setAutostart(!!on)
    return { autostart: await autostartInstalled() }
  })
  // The assistant (lib/assistant.mjs): chats with the chosen model, which proposes changes that the user applies here.
  define('chat:list', () => assistant.listChats())
  define('chat:new', () => assistant.newChat())
  define('chat:get', (_c, id) => assistant.getChat(id))
  define('chat:rename', (_c, id, title) => assistant.renameChat(id, title))
  define('chat:delete', (_c, id) => assistant.deleteChat(id))
  define('chat:send', (_c, id, text, images, files) => {
    if (leaving) throw new Error('Outflow is starting on the computer: send it again in a moment.')
    return assistant.send(id, text, images, files)
  })
  define('chat:stop', (_c, id) => assistant.stop(id))
  define('proposal:apply', (_c, id, indexes) => assistant.applyProposal(id, indexes))
  define('proposal:discard', (_c, id) => assistant.discardProposal(id))
  define('proposal:undo', (_c, id) => assistant.undoProposal(id))
  Object.assign(calls, hostCalls)

  remote = createRemote({
    store,
    calls,
    staticFile,
    csv: paymentsCsv,
    purchasesCsv,
    onChange: () => changed({ toWindow: true }),
    assistant,
    identity: () => ({ app: APP, mode, pid: process.pid, dataDir: store.dir }),
    handover: mode === 'background' ? handover : null,
  })

  // ---------- start, and making way for another copy ----------

  const busy = () => assistant.busy() > 0 || fetching

  /**
   * Another copy of the app wants the data (the app itself, taking over from the background one): the regular check stops, no new
   * reply is started, the assistant's reply in progress is finished (or, with now, stopped), then the server is closed and exit() is called.
   */
  function handover({ now = false } = {}) {
    for (const t of timers) clearTimeout(t) // clears the intervals too
    timers = []
    if (now) for (const c of assistant.listChats()) if (c.running) assistant.stop(c.id)
    leaving ??= (async () => {
      while (busy()) await sleep(250)
      await sleep(150) // what the last reply wrote down
      await close()
      exit()
    })()
    return { ok: true, waiting: busy() }
  }

  async function close() {
    for (const t of timers) clearTimeout(t)
    timers = []
    remote.server.closeAllConnections()
    if (remote.server.listening) await new Promise((r) => remote.server.close(r))
    listening = false
  }

  /** Starts the phone's server. Resolves to whether it got its port. */
  function start() {
    return new Promise((done) => {
      remote.server.on('error', (err) => {
        console.error(`Phone access could not start on port ${port}: ${err.message}`)
        done(false)
      })
      remote.server.listen(port, '127.0.0.1', () => done((listening = true)))
    })
  }

  /** The regular check every 5 minutes (payments, the day changing, rates), and the reminders every 20 seconds (the app only). */
  function work() {
    tick()
    timers.push(setInterval(tick, 5 * 60 * 1000))
    if (mode === 'desktop') {
      // Reminders are checked more often: a heavy one nags every few minutes.
      timers.push(setTimeout(nag, 3000))
      timers.push(setInterval(nag, 20 * 1000))
    }
  }

  return {
    store,
    assistant,
    calls,
    changed,
    broadcast: (ev) => remote.broadcast(ev),
    staticFile,
    paymentsCsv,
    purchasesCsv,
    tick,
    busy,
    start,
    work,
    handover,
    close,
    phoneAddress: () => remote.server.address() ?? null,
  }
}
